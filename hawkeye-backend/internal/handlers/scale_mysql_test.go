package handlers

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-sql-driver/mysql"
	"hawkeye/internal/database"
	"hawkeye/internal/models"
	"hawkeye/internal/rules"
	"hawkeye/internal/storage"
)

// Only the single-threaded plan pass uses this connector. Capture the real
// handler SELECTs and their bound arguments, without copying SQL into the test.
type scaleQuery struct {
	sql  string
	args []any
}
type planConnector struct {
	driver.Connector
	queries []scaleQuery
}
type planConn struct {
	driver.Conn
	driver.ConnBeginTx
	recorder *planConnector
}

func (c *planConnector) Connect(ctx context.Context) (driver.Conn, error) {
	conn, err := c.Connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	return &planConn{conn, conn.(driver.ConnBeginTx), c}, nil
}
func (c *planConn) QueryContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	if strings.HasPrefix(q, "SELECT ") {
		stmt := scaleQuery{sql: q}
		for _, a := range args {
			stmt.args = append(stmt.args, a.Value)
		}
		c.recorder.queries = append(c.recorder.queries, stmt)
	}
	return c.Conn.(driver.QueryerContext).QueryContext(ctx, q, args)
}

// Every 20 rows include three five-photo incidents (open, reviewing, closed)
// and five clear captures. Spread blocks across ten devices and eight dates.
const scaleSeed = `INSERT INTO events(id,filename,capture_time,device_id,status,analysis_status,rule_detail)
 WITH RECURSIVE nums(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM nums WHERE n<99)
 SELECT i+1, CONCAT('fixture-',i,'.jpg'), DATE_SUB(?, INTERVAL MOD(i DIV 20,8) DAY),
 CONCAT('SCALE-',MOD(i DIV 20,10)),
 CASE WHEN MOD(i,20)<5 THEN 'open' WHEN MOD(i,20)<10 THEN 'reviewing' ELSE 'closed' END,
 IF(MOD(i,20)<15,'done','failed'),
 IF(MOD(i,20)>=15,JSON_OBJECT('status','clear'),
 JSON_OBJECT('status','alert','schema_version',1,'incident_id',i+1-MOD(i,5),
 'policy',JSON_OBJECT('merge_seconds',60),'rule_version','scale','received_ms',10000,
 'notification',JSON_OBJECT('action',IF(MOD(i,5)=0,'initial','merged'),'peak','warning'),
 'observation',JSON_OBJECT('episode_id',LPAD(LOWER(HEX(i+1-MOD(i,5))),32,'0'))))
 FROM (SELECT ?+a.n*100+b.n AS i FROM nums a CROSS JOIN nums b) fixture ORDER BY i`

func seedScale(t *testing.T, db *sql.DB, n int, day time.Time) {
	t.Helper()
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.Exec(q, args...); err != nil {
			t.Fatal(err)
		}
	}
	schema, err := os.ReadFile("../../migrations/001_init.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range strings.Split(string(schema), ";") {
		if strings.TrimSpace(q) != "" {
			exec(q)
		}
	}
	if err = database.EnsureTaskSchema(db); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 10; i++ {
		exec("INSERT INTO devices(id) VALUES (?)", fmt.Sprintf("SCALE-%d", i))
	}
	for base := 0; base < n; base += 10000 {
		exec(scaleSeed, day, base)
		exec(`INSERT INTO event_history(event_id,at_sec,kind,state)
   SELECT id,UNIX_TIMESTAMP(capture_time),'rule',IF(MOD(id-1,20)<15,'alert','clear')
   FROM events WHERE id BETWEEN ? AND ?`, base+1, base+10000)
		exec(`INSERT INTO event_tasks(event_id,kind,state,destination)
   SELECT id,'notice',IF(MOD(id-1,20)=10,'failed','done'),UNHEX(REPEAT('00',32))
   FROM events WHERE id BETWEEN ? AND ? AND MOD(id-1,20) IN (0,5,10)`, base+1, base+10000)
	}
	exec("ANALYZE TABLE events,event_history,event_tasks")
}

type scaleSample struct {
	Mode  string `json:"mode"`
	Name  string `json:"name"`
	Round int    `json:"round"`
	NS    int64  `json:"ns"`
}

func scaleRead(name string, n int, day time.Time) (time.Duration, error) {
	path, h := "/api/events", EventsAPIHandler
	switch name {
	case "latest":
	case "pending":
		path += "?alerts=open"
	case "history":
		path += fmt.Sprintf("/history?id=%d", n-10)
		h = HistoryHandler
	case "stats":
		path = "/api/queue"
		h = QueueStatusHandler
	case "merge_hit", "merge_miss":
		return scaleMerge(n, name == "merge_hit")
	default:
		return 0, fmt.Errorf("unknown workload %s", name)
	}
	req := httptest.NewRequest("GET", path, nil)
	req.AddCookie(&http.Cookie{Name: sessionCookieName, Value: "scale-fixture"})
	rec := httptest.NewRecorder()
	start := time.Now()
	h(rec, req)
	took := time.Since(start)
	if rec.Code != http.StatusOK {
		return took, fmt.Errorf("%s HTTP %d", name, rec.Code)
	}
	switch name {
	case "latest", "pending":
		var list models.APIResponse
		if json.Unmarshal(rec.Body.Bytes(), &list) != nil || list.Count != 100 || len(list.Events) != 100 {
			return took, fmt.Errorf("%s list length", name)
		}
		for i, e := range list.Events {
			want := n - i
			if name == "pending" {
				want = n - 10 - i/2*20 - i%2*5
				var d rules.Decision
				if json.Unmarshal(e.Rule, &d) != nil || d.Incident != int64(want-4) || d.Status != "alert" || e.Status != []string{"reviewing", "open"}[i%2] {
					return took, fmt.Errorf("incorrect pending incident at %d", i)
				}
			}
			if e.ID != want {
				return took, fmt.Errorf("%s row %d got %d want %d", name, i, e.ID, want)
			}
		}
	case "history":
		var row struct {
			Members  []int
			Revision string
			Steps    []step
		}
		if json.Unmarshal(rec.Body.Bytes(), &row) != nil || row.Revision == "" ||
			!slices.Equal(row.Members, []int{n - 14, n - 13, n - 12, n - 11, n - 10}) ||
			len(row.Steps) != 2 || row.Steps[1].State != "alert" {
			return took, fmt.Errorf("history mismatch")
		}
	case "stats":
		var s struct {
			Total, Alerts, Pending, Processed, Failed, Sent, Undelivered, Length, Running int
			Dates                                                                         []string
			Counts                                                                        []int
		}
		if json.Unmarshal(rec.Body.Bytes(), &s) != nil || s.Total != n || s.Alerts != 3*n/20 || s.Pending != n/10 ||
			s.Processed != 3*n/4 || s.Failed != n/4 || s.Sent != n/10 || s.Undelivered != n/20 ||
			s.Length != 0 || s.Running != 0 || len(s.Dates) != 7 || len(s.Counts) != 7 {
			return took, fmt.Errorf("incorrect totals %+v", s)
		}
		last, err := time.ParseInLocation("2006-01-02", s.Dates[6], models.CstZone)
		if err != nil || (last.Format("2006-01-02") != day.Format("2006-01-02") && last.Format("2006-01-02") != day.AddDate(0, 0, 1).Format("2006-01-02")) {
			return took, fmt.Errorf("unexpected stats end date %s", s.Dates[6])
		}
		for i, date := range s.Dates {
			if date != last.AddDate(0, 0, i-6).Format("2006-01-02") {
				return took, fmt.Errorf("invalid date sequence")
			}
			want := 0
			for offset := 0; offset < 8; offset++ {
				if day.AddDate(0, 0, -offset).Format("2006-01-02") == date {
					want = 3 * ((n/20 + 7 - offset) / 8)
				}
			}
			if s.Counts[i] != want {
				return took, fmt.Errorf("daily count %s got %d want %d", date, s.Counts[i], want)
			}
		}
	}
	return took, nil
}

// Exercise the serialized admission lookup and grouping logic; roll back
// so subsequent reads see the same cardinality and order.
func scaleMerge(n int, hit bool) (time.Duration, error) {
	episode := fmt.Sprintf("%032x", n-14)
	if !hit {
		episode = strings.Repeat("f", 32)
	}
	d := rules.Decision{Status: "alert", Version: "scale", ReceivedMS: 11000, Risk: "warning",
		Policy: &rules.Policy{MergeSeconds: 60}, Observation: &rules.Observation{Episode: episode}}
	start := time.Now()
	tx, err := database.DB.Begin()
	if err != nil {
		return 0, err
	}
	prev, state, err := previousAlert(tx, "SCALE-9", d)
	d.Group(int64(n+1), prev)
	rollback := tx.Rollback()
	took := time.Since(start)
	if err != nil {
		return took, err
	}
	if rollback != nil {
		return took, rollback
	}
	if hit && (d.Incident != int64(n-14) || state != "reviewing" || d.Notification.Action != "merged") ||
		!hit && (d.Incident != int64(n+1) || d.Notification.Action != "initial") {
		return took, fmt.Errorf("unexpected merge result: hit=%v id=%d action=%s", hit, d.Incident, d.Notification.Action)
	}
	return took, nil
}

func runScale(t *testing.T, n int, day time.Time, db *sql.DB, dsn, work string) {
	names := []string{"latest", "pending", "history", "stats", "merge_hit", "merge_miss"}
	plans := map[string][]string{}
	// Run the exact SELECTs in an isolated warm-up, never on a measured request.
	explain := func(pool *sql.DB, connection, mode string, cases []string) {
		t.Helper()
		connector, err := mysql.MySQLDriver{}.OpenConnector(connection)
		if err != nil {
			t.Fatal(err)
		}
		trace := &planConnector{Connector: connector}
		traced := sql.OpenDB(trace)
		defer traced.Close()
		database.DB = traced
		for _, name := range cases {
			trace.queries = nil
			if _, err := scaleRead(name, n, day); err != nil {
				t.Fatal(err)
			}
			if len(trace.queries) == 0 {
				t.Fatal("missing statements", name)
			}
			key := mode + "." + name
			for _, stmt := range trace.queries {
				var tree string
				if err := pool.QueryRow("EXPLAIN ANALYZE "+stmt.sql, stmt.args...).Scan(&tree); err != nil {
					t.Fatal(key, err)
				}
				plans[key] = append(plans[key], tree)
			}
		}
		database.DB = pool
	}
	save := func(file string, data any) {
		raw, err := json.MarshalIndent(data, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(filepath.Join(work, file), raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
	var samples []scaleSample
	const rounds = 20
	serial := func(mode string, cases []string) {
		t.Helper()
		for _, name := range cases {
			start := time.Now()
			for i := 1; i <= rounds; i++ {
				took, err := scaleRead(name, n, day)
				if err != nil {
					t.Fatal(err)
				}
				samples = append(samples, scaleSample{mode, name, i, took.Nanoseconds()})
			}
			t.Log(n, mode, name, rounds, "checked in", time.Since(start))
		}
	}
	explain(db, dsn, "serial", names)
	serial("serial", names)
	for i := 1; i <= rounds; i++ {
		var wg sync.WaitGroup
		var batch [4]scaleSample
		var errs [4]error
		gate := make(chan struct{})
		for j, name := range names[:4] {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-gate
				took, err := scaleRead(name, n, day)
				errs[j] = err
				batch[j] = scaleSample{"parallel", name, i, took.Nanoseconds()}
			}()
		}
		start := time.Now()
		close(gate)
		wg.Wait()
		elapsed := time.Since(start)
		for _, err := range errs {
			if err != nil {
				t.Fatal(err)
			}
		}
		samples = append(samples, batch[:]...)
		samples = append(samples, scaleSample{"parallel", "refresh", i, elapsed.Nanoseconds()})
	}
	// The stats derived table repeats JSON expressions when merged. Compare
	// materialization on private test connections, then close them before DDL.
	materialized := dsn + "&optimizer_switch=%27derived_merge%3Doff%27"
	alt, err := sql.Open("mysql", materialized)
	if err != nil {
		t.Fatal(err)
	}
	defer alt.Close()
	var switches string
	if err = alt.QueryRow("SELECT @@optimizer_switch").Scan(&switches); err != nil || !strings.Contains(switches, "derived_merge=off") {
		t.Fatal("materialization fixture unavailable", err)
	}
	explain(alt, materialized, "materialize", []string{"stats"})
	serial("materialize", []string{"stats"})
	database.DB = db
	if err = alt.Close(); err != nil {
		t.Fatal(err)
	}

	// Add the candidate index only after every unmodified-schema measurement.
	start := time.Now()
	if _, err = db.Exec("CREATE INDEX scale_device_latest ON events(device_id,id)"); err != nil {
		t.Fatal(err)
	}
	buildNS := time.Since(start).Nanoseconds()
	if _, err = db.Exec("ANALYZE TABLE events"); err != nil {
		t.Fatal(err)
	}
	indexed := []string{"merge_hit", "merge_miss"}
	explain(db, dsn, "indexed", indexed)
	serial("indexed", indexed)
	save("plans.json", plans)
	save("samples.json", samples)
	save("index-build.json", buildNS)
}

// Opt-in only. Never accept a caller-supplied DSN or reuse an application schema.
func TestScale(t *testing.T) {
	value := os.Getenv("HAWKEYE_SCALE_ROWS")
	if value == "" {
		t.Skip("use tests/mac-acceptance.sh --scale")
	}
	work := os.Getenv("TMPDIR")
	if filepath.Dir(work) != "/private/tmp" || !strings.HasPrefix(filepath.Base(work), "hk-suite.") ||
		(value != "10000" && value != "100000" && value != "1000000") {
		t.Fatal("expected isolated scale fixture")
	}
	n, _ := strconv.Atoi(value)
	dsn := "root@unix(" + filepath.Join(work, "sql.sock") + ")/hk_test_scale_" + value + "?parseTime=true&loc=UTC"
	db, err := sql.Open("mysql", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(25)
	db.SetMaxIdleConns(10)
	var count int
	if err = db.QueryRow("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()").Scan(&count); err != nil || count != 0 {
		t.Fatal("requires empty test schema", err)
	}
	now := time.Now().In(models.CstZone)
	day := time.Date(now.Year(), now.Month(), now.Day(), 12, 0, 0, 0, models.CstZone)
	seedScale(t, db, n, day)
	t.Log("seeded", n, "captures")
	t.Chdir(t.TempDir())
	if err = storage.EnsureUploadDirs(); err != nil {
		t.Fatal(err)
	}
	old := database.DB
	defer func() { database.DB = old }()
	sessionMu.Lock()
	sessions["scale-fixture"] = sessionInfo{Expires: time.Now().Add(time.Hour)}
	sessionMu.Unlock()
	defer func() { sessionMu.Lock(); delete(sessions, "scale-fixture"); sessionMu.Unlock() }()
	runScale(t, n, day, db, dsn, work)
}
