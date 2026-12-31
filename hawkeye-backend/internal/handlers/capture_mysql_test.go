package handlers

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
	"image"
	"image/jpeg"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-sql-driver/mysql"
	"hawkeye/internal/config"
	"hawkeye/internal/database"
	"hawkeye/internal/models"
	"hawkeye/internal/rules"
	"hawkeye/internal/storage"
	"hawkeye/internal/stream"
)

// Opt-in: a fresh, empty hk_test_* schema. Never use the application's DSN.
func TestCaptureDelivery(t *testing.T) {
	dsn := os.Getenv("HAWKEYE_TEST_DSN")
	if dsn == "" {
		t.Skip("requires an empty disposable MySQL schema")
	}
	opt, e := mysql.ParseDSN(dsn)
	if e != nil || !strings.HasPrefix(opt.DBName, "hk_test_") {
		t.Fatal("refusing non-test DSN")
	}
	db, e := sql.Open("mysql", dsn)
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	count := func(q string) int {
		var n int
		if err := db.QueryRow(q).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if count("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()") != 0 {
		t.Fatal("requires empty schema")
	}
	must := func(e error) {
		t.Helper()
		if e != nil {
			t.Fatal(e)
		}
	}
	sqlText, e := os.ReadFile("../../migrations/001_init.sql")
	must(e)
	for _, q := range strings.Split(string(sqlText), ";") {
		if strings.TrimSpace(q) != "" {
			_, e = db.Exec(q)
			must(e)
		}
	}
	must(database.EnsureRuleSchema(db))
	must(database.EnsureTaskSchema(db))
	must(enableMobile(db))
	dir, e := os.Getwd()
	must(e)
	must(os.Chdir(t.TempDir()))
	defer os.Chdir(dir)
	must(storage.EnsureUploadDirs())
	t.Setenv("HAWKEYE_CAPTURE_MODE", "on")
	must(PrepareCaptures(db))
	must(PrepareCaptures(db))
	old, app, broker, arm, cloud, lim := database.DB, config.AppConfig, stream.AlertBroker, schedule, cloudEnabled, uploadLimiter
	defer func() {
		database.DB, config.AppConfig, stream.AlertBroker, schedule, cloudEnabled, uploadLimiter = old, app, broker, arm, cloud, lim
	}()
	database.DB = db
	config.AppConfig = models.Config{DeviceKey: "fixture-key", DingWebhook: "https://fixture.invalid/notice", AIEndpoint: "https://fixture.invalid", AIKey: "fixture", AIModel: "fixture"}
	t.Setenv("HAWKEYE_AI_MODE", "cloud")
	t.Setenv("HAWKEYE_ARMED_HOURS", "always")
	oldPolicies := policies
	defer func() { policies = oldPolicies }()
	t.Setenv("HAWKEYE_RULES_JSON", `[{"device_id":"TEST-C","calibration":"v1","merge_seconds":60,"rules":[{"id":"crowd","min_people":2,"level":"emergency"}]}]`)
	must(ConfigureAlerts(false))
	// No workers. Inspect queued work and broker writes before any external delivery.
	ch := make(chan string, 32)
	stream.AlertBroker = &stream.SSEBroker{Clients: map[chan string]bool{ch: true}}
	uploadLimiter = newRateLimiter(120, time.Minute)
	var img bytes.Buffer
	must(jpeg.Encode(&img, image.NewRGBA(image.Rect(0, 0, 160, 90)), nil))
	at := time.Now().Add(-2 * time.Minute).UnixMilli()
	post := func(handler http.HandlerFunc, at int64, device, key, people string, obs ...string) *httptest.ResponseRecorder {
		var b bytes.Buffer
		m := multipart.NewWriter(&b)
		part, _ := m.CreateFormFile("image", "test.jpg")
		part.Write(img.Bytes())
		m.WriteField("device_id", device)
		m.WriteField("capture_source", "detector")
		m.WriteField("person_count", people)
		if len(obs) > 0 {
			m.WriteField("observation", obs[0])
		}
		if key != "" {
			m.WriteField("request_id", strings.Repeat(key, 32))
			m.WriteField("captured_ms", fmt.Sprint(at))
		}
		m.Close()
		r := httptest.NewRequest("POST", "/upload", &b)
		r.Header.Set("Content-Type", m.FormDataContentType())
		r.Header.Set("X-Device-Key", config.AppConfig.DeviceKey)
		r.Header.Set("Accept", "application/json")
		w := httptest.NewRecorder()
		handler(w, r)
		return w
	}
	send := func(device, key, people string, obs ...string) *httptest.ResponseRecorder {
		return post(UploadHandler, at, device, key, people, obs...)
	}
	type ack struct {
		ID        int64
		Filename  string
		Duplicate bool
		Request   string `json:"request_id"`
		Rule      struct{ Delayed bool }
	}
	read := func(w *httptest.ResponseRecorder) ack {
		t.Helper()
		var a ack
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &a) != nil || a.ID <= 0 {
			t.Fatalf("bad response %d %s", w.Code, w.Body.String())
		}
		return a
	}
	check := func(label string, n int) {
		t.Helper()
		files, e := os.ReadDir(storage.UploadDir)
		must(e)
		var pics int
		for _, f := range files {
			if !f.IsDir() {
				pics++
			}
		}
		got := []int{count("SELECT COUNT(*) FROM events"), pics, count("SELECT COUNT(*) FROM event_tasks"), count("SELECT COUNT(*) FROM event_history"), len(ch)}
		t.Log(label, "events/files/tasks/history/SSE", got)
		if fmt.Sprint(got) != fmt.Sprint([]int{n, n, 2 * n, 3 * n, n}) {
			t.Errorf("expected %d complete events", n)
		}
	}
	check("no arrival", 0)
	read(send("TEST-A", "", "1"))
	check("legacy normal", 1)
	// Discard the first response, as if the connection broke after COMMIT.
	send("TEST-A", "a", "1")
	check("reply lost", 2)
	retry := read(send("TEST-A", "a", "1"))
	check("replayed", 2)
	if !retry.Duplicate || retry.Request != strings.Repeat("a", 32) || !retry.Rule.Delayed {
		t.Fatalf("lost acknowledgment %+v", retry)
	}
	var wg sync.WaitGroup
	var responses [10]*httptest.ResponseRecorder
	for i := range responses {
		wg.Add(1)
		go func(i int) { defer wg.Done(); responses[i] = send("TEST-A", "b", "1") }(i)
	}
	wg.Wait()
	first := read(responses[0])
	fresh := 0
	for _, w := range responses {
		a := read(w)
		if a.ID != first.ID {
			t.Fatal("different event")
		}
		if !a.Duplicate {
			fresh++
		}
	}
	if fresh != 1 {
		t.Fatalf("%d fresh", fresh)
	}
	check("ten concurrent", 3)
	if w := send("TEST-A", "b", "2"); w.Code != 409 {
		t.Fatal("conflict", w.Code)
	}
	size := img.Len()
	img.WriteByte(0) // Same metadata and decodable JPEG, different original bytes.
	if w := send("TEST-A", "b", "1"); w.Code != 409 {
		t.Fatal("changed image", w.Code)
	}
	img.Truncate(size)
	if a := read(send("TEST-B", "b", "1")); a.ID == first.ID {
		t.Fatal("wrong scope")
	}
	check("separate devices", 4)
	_, e = deleteCapture(db, first.ID, first.Filename)
	must(e)
	if w := send("TEST-A", "b", "1"); w.Code != 410 {
		t.Fatal("resurrected", w.Code)
	}
	if count("SELECT COUNT(*) FROM events") != 3 || len(ch) != 4 {
		t.Fatal("deletion")
	}
	// A failure after the image was written must roll back all rows and the file.
	_, e = db.Exec("RENAME TABLE event_history TO offline_history")
	must(e)
	if w := send("TEST-A", "c", "1"); w.Code < 500 {
		t.Fatal("false success")
	}
	_, e = db.Exec("RENAME TABLE offline_history TO event_history")
	must(e)
	files, e := filepath.Glob("uploads/*_evidence.jpg")
	must(e)
	if len(files) != 3 || count("SELECT COUNT(*) FROM events") != 3 || len(ch) != 4 {
		t.Fatal("rollback")
	}
	read(send("TEST-A", "c", "1"))
	if count("SELECT COUNT(*) FROM events") != 4 || len(ch) != 5 {
		t.Fatal("recovery")
	}

	must(os.Rename("uploads", "saved"))
	must(os.WriteFile("uploads", []byte("unavailable"), 0600))
	if w := send("TEST-A", "d", "1"); w.Code < 500 {
		t.Fatal("storage failure returned", w.Code)
	}
	must(os.Remove("uploads"))
	must(os.Rename("saved", "uploads"))
	t.Setenv("HAWKEYE_CAPTURE_MODE", "off")
	if w := send("TEST-A", "d", "1"); w.Code != 503 {
		t.Fatal("disabled receipt returned", w.Code)
	}
	if count("SELECT COUNT(*) FROM events") != 4 || len(ch) != 5 {
		t.Fatal("unexpected event while unavailable")
	}
	read(send("TEST-A", "", "1"))
	if count("SELECT COUNT(*) FROM events") != 5 || len(ch) != 6 {
		t.Fatal("legacy upload unavailable")
	}

	// Distinct captures arriving together should retain every receipt and image,
	// but should not cause a burst of alerts or swallow a later escalation.
	t.Setenv("HAWKEYE_CAPTURE_MODE", "on")
	obs := `{"episode_id":"11111111111111111111111111111111","model":"test"}`
	const keys = "0123456789"
	for i := range responses {
		wg.Add(1)
		go func(i int) { defer wg.Done(); responses[i] = send("TEST-C", keys[i:i+1], "1", obs) }(i)
	}
	wg.Wait()
	var incident int64
	decisions := map[string]int{}
	for _, w := range responses {
		a := read(w)
		var body struct{ Rule rules.Decision }
		must(json.Unmarshal(w.Body.Bytes(), &body))
		if incident == 0 {
			incident = body.Rule.Incident
		}
		if a.Duplicate || incident != body.Rule.Incident {
			t.Fatal("incorrect grouping", body.Rule)
		}
		decisions[body.Rule.Notification.Action]++
	}
	if decisions["initial"] != 1 || decisions["merged"] != 9 || len(ch) != 7 {
		t.Fatal(decisions, len(ch))
	}
	if w := send("TEST-C", "0", "1", strings.Replace(obs, "test", "changed", 1)); w.Code != 409 {
		t.Fatal("observation not bound to receipt", w.Code)
	}
	up := read(send("TEST-C", "a", "2", obs))
	if !read(send("TEST-C", "a", "2", obs)).Duplicate {
		t.Fatal("escalation retry")
	}
	read(send("TEST-C", "b", "1", obs))
	if len(ch) != 8 || count("SELECT COUNT(*) FROM event_tasks t JOIN events e ON e.id=t.event_id WHERE e.device_id='TEST-C' AND t.kind='notice'") != 2 {
		t.Fatal("expected initial and escalated notices only", len(ch))
	}
	if count(fmt.Sprintf("SELECT COUNT(*) FROM events WHERE "+incidentSQL+"=%d", incident)) != 12 || count(fmt.Sprintf("SELECT COUNT(*) FROM event_history WHERE event_id=%d AND state='escalated'", up.ID)) != 1 {
		t.Fatal("missing evidence or escalation history")
	}
	t.Log("12 captures in one incident, 2 SSE alerts and 2 notice tasks")
	t.Run("clock", func(t *testing.T) {
		checkCaptureClock(t, db, func(key string, at int64, clock func() time.Time) *httptest.ResponseRecorder {
			return post(func(w http.ResponseWriter, r *http.Request) {
				uploadWithClock(w, r, false, "", clock)
			}, at, "TEST-CLOCK", key, "1")
		})
	})
	t.Run("large incident list", func(t *testing.T) { checkIncidentList(t, db) })
}

// Metadata only. Use the same disposable schema as the delivery tests, and
// compare deltas so existing single captures and merged incidents count too.
func checkIncidentList(t *testing.T, db *sql.DB) {
	sessionMu.Lock()
	sessions["bulk-test"] = sessionInfo{Expires: time.Now().Add(time.Minute)}
	sessionMu.Unlock()
	defer func() { sessionMu.Lock(); delete(sessions, "bulk-test"); sessionMu.Unlock() }()
	get := func(path string, h http.HandlerFunc, dest any) {
		t.Helper()
		req := httptest.NewRequest("GET", path, nil)
		req.AddCookie(&http.Cookie{Name: sessionCookieName, Value: "bulk-test"})
		rec := httptest.NewRecorder()
		h(rec, req)
		if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), dest) != nil {
			t.Fatalf("%s: %d", path, rec.Code)
		}
	}
	type totals struct{ Total, Alerts, Pending int }
	var before, after totals
	get("/api/queue", QueueStatusHandler, &before)
	// Five captures per incident, alternating open, reviewing and closed.
	_, err := db.Exec(`INSERT INTO events(id,filename,capture_time,device_id,status,rule_detail)
 WITH RECURSIVE nums(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM nums WHERE n<99)
 SELECT 100001+i,CONCAT('bulk-',i,'.jpg'),UTC_TIMESTAMP(),'BULK-CI',
 CASE WHEN i%20<5 THEN 'open' WHEN i%20<10 THEN 'reviewing' ELSE 'closed' END,
 JSON_OBJECT('status','alert','incident_id',100001+i-i%5,'schema_version',1,
 'policy',JSON_OBJECT('merge_seconds',60),'observation',JSON_OBJECT('episode_id',LPAD(HEX(i-i%5),32,'0')))
 FROM (SELECT a.n*100+b.n AS i FROM nums a CROSS JOIN nums b) fixture`)
	if err != nil {
		t.Fatal(err)
	}
	get("/api/queue", QueueStatusHandler, &after)
	if after.Total-before.Total != 10000 || after.Alerts-before.Alerts != 2000 || after.Pending-before.Pending != 1000 {
		t.Fatal("wrong incident totals", before, after)
	}
	var list models.APIResponse
	get("/api/events?alerts=open&device_id=BULK-CI", EventsAPIHandler, &list)
	if list.Count != 100 || len(list.Events) != 100 {
		t.Fatal("expected latest 100 pending incidents")
	}
	for i, e := range list.Events {
		want := 109990 - (i/2)*20 - (i%2)*5
		if e.ID != want || e.Status != []string{"reviewing", "open"}[i%2] || e.QuickRevision != "" {
			t.Fatalf("row %d: got %d %s, want latest member %d", i, e.ID, e.Status, want)
		}
	}
	var row struct {
		Members  []int64
		Revision string
	}
	get("/api/events/history?id=109990", HistoryHandler, &row)
	if fmt.Sprint(row.Members) != "[109986 109987 109988 109989 109990]" || row.Revision == "" {
		t.Fatal(row)
	}
	t.Log("10000 captures, 2000 incidents, 1000 pending, latest 100 groups and five-member timeline verified")
}
