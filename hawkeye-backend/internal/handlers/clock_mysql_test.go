package handlers

import (
	"database/sql"
	"encoding/json"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"hawkeye/internal/models"
	"hawkeye/internal/rules"
	"hawkeye/internal/stream"
)

// Runs inside TestCaptureDelivery's disposable schema, without delivery workers.
// Only the upload handler's two wall-clock readings are simulated.
func checkCaptureClock(t *testing.T, db *sql.DB, post func(string, int64, func() time.Time) *httptest.ResponseRecorder) {
	old, broker := schedule, stream.AlertBroker
	defer func() { schedule, stream.AlertBroker = old, broker }()
	ch := make(chan string, 16)
	stream.AlertBroker = &stream.SSEBroker{Clients: map[chan string]bool{ch: true}}
	setWindow := func(value string) {
		var err error
		schedule, err = rules.ParseSchedule(value)
		if err != nil {
			t.Fatal(err)
		}
	}
	setWindow("22:00-06:00")
	type ack struct {
		ID        int64
		Request   string `json:"request_id"`
		Duplicate bool
		Rule      rules.Decision
	}
	send := func(key string, captured int64, now time.Time, code int) ack {
		t.Helper()
		next := now
		w := post(key, captured, func() time.Time {
			at := next
			next = next.Add(7 * time.Millisecond)
			return at
		})
		var a ack
		if w.Code != code || (code == 200 && (json.Unmarshal(w.Body.Bytes(), &a) != nil || a.ID <= 0 || a.Request != strings.Repeat(key, 32))) {
			t.Fatalf("expected %d, got %d %s", code, w.Code, w.Body)
		}
		return a
	}
	day := time.Date(2026, 12, 30, 0, 0, 0, 0, models.CstZone)
	start, end := day.Add(22*time.Hour), day.Add(30*time.Hour)
	cases := []struct {
		key                   string
		now                   time.Time
		age                   int64
		status, clock, change string
	}{
		{"1", start.Add(-time.Millisecond), 0, "unarmed", "unverified", ""},
		{"2", start, 120000, "alert", "late_or_slow", "received_armed"},
		{"3", start, 1, "alert", "unverified", "received_armed"},
		{"4", day.Add(24 * time.Hour), 60000, "alert", "unverified", ""},
		{"5", day.Add(24 * time.Hour), 60001, "alert", "late_or_slow", ""},
		{"6", end.Add(-time.Millisecond), -1, "alert", "ahead", "received_armed"},
		{"7", end, 120000, "unarmed", "late_or_slow", "received_unarmed"},
		{"8", end, -300000, "unarmed", "ahead", ""},
	}
	first := make(map[string]ack)
	alerts := 0
	for _, tc := range cases {
		captured := tc.now.UnixMilli() - tc.age
		a := send(tc.key, captured, tc.now, 200)
		first[tc.key] = a
		d := a.Rule
		if a.Duplicate || d.Status != tc.status || d.ClockStatus != tc.clock || d.WindowMismatch != tc.change ||
			d.Delayed != (tc.age > 60000) || d.ClockSkew != (tc.age < 0) || d.TimeBasis != "received_ms" ||
			d.Window != "22:00-06:00" || d.CapturedMS != captured || d.ReceivedMS != tc.now.UnixMilli() ||
			d.DecidedMS != d.ReceivedMS+7 || strings.Contains(d.Reason, "按接收时刻") != (tc.change != "") ||
			strings.Contains(d.Reason, "迟到补传") != d.Delayed || strings.Contains(d.Reason, "核对时钟") != d.ClockSkew {
			t.Fatalf("%+v: %+v", tc, d)
		}
		if tc.status == "alert" {
			alerts++
			var message struct {
				ID      int64 `json:"event_id"`
				Content string
				Rule    rules.Decision
			}
			select {
			case raw := <-ch:
				if json.Unmarshal([]byte(raw), &message) != nil || message.ID != a.ID || message.Content != d.Reason || !reflect.DeepEqual(message.Rule, d) {
					t.Fatal("incorrect SSE", raw)
				}
			default:
				t.Fatal("missing alert", a.ID)
			}
		}
	}
	send("9", end.UnixMilli()+300001, end, 400)
	// Retry after the opposite schedule takes effect. A changed timestamp is
	// still a payload conflict and must not overwrite the original event.
	for _, key := range []string{"2", "7"} {
		want := first[key]
		if key == "2" {
			setWindow("off")
		} else {
			setWindow("always")
		}
		retry := send(key, want.Rule.CapturedMS, end.Add(17*time.Hour), 200)
		want.Duplicate = true
		if !reflect.DeepEqual(retry, want) {
			t.Fatal("decision changed", retry, want)
		}
		send(key, want.Rule.CapturedMS+1, end.Add(17*time.Hour), 409)
	}
	for _, a := range first {
		var raw []byte
		var captured, received int64
		var stored rules.Decision
		err := db.QueryRow(`SELECT e.rule_detail,c.captured_ms,c.received_ms FROM events e JOIN capture_receipts c
		 ON e.id=c.event_id AND e.device_id=c.device_id WHERE e.id=? AND e.device_id='TEST-CLOCK' AND c.request_id=UNHEX(?)`, a.ID, a.Request).Scan(&raw, &captured, &received)
		if err != nil || json.Unmarshal(raw, &stored) != nil || !reflect.DeepEqual(stored, a.Rule) || captured != stored.CapturedMS || received != stored.ReceivedMS {
			t.Fatal("receipt or stored decision mismatch", a.ID, err)
		}
	}
	for q, want := range map[string]int{
		"SELECT COUNT(*) FROM events WHERE device_id='TEST-CLOCK'":                                                               len(cases),
		"SELECT COUNT(*) FROM capture_receipts WHERE device_id='TEST-CLOCK'":                                                     len(cases),
		"SELECT COUNT(*) FROM events e JOIN event_history h ON h.event_id=e.id WHERE e.device_id='TEST-CLOCK' AND h.kind='rule'": len(cases),
		"SELECT COUNT(*) FROM events e JOIN event_tasks t ON t.event_id=e.id WHERE e.device_id='TEST-CLOCK' AND t.kind='notice'": alerts,
	} {
		var n int
		if err := db.QueryRow(q).Scan(&n); err != nil || n != want {
			t.Fatal(q, n, want, err)
		}
	}
	if len(ch) != 0 {
		t.Fatal("unexpected SSE", len(ch))
	}
	t.Logf("%d captures, %d alerts, 2 original decisions replayed, 2 conflicts and 1 invalid clock rejected", len(first), alerts)
}
