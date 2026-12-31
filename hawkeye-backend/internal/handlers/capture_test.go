package handlers

import (
	"hawkeye/internal/rules"
	"strings"
	"testing"
	"time"
)

func TestReceiveTimeRules(t *testing.T) {
	s, err := rules.ParseSchedule("22:00-06:00")
	if err != nil {
		t.Fatal(err)
	}
	zone := time.FixedZone("CST", 8*3600)
	midnight := time.Date(2026, 12, 26, 0, 0, 0, 0, zone)
	for _, tc := range []struct {
		capture, recv time.Duration
		status        string
		late, skew    bool
	}{
		{-time.Minute * 3, 0, "alert", true, false},
		{time.Hour * 5, time.Hour * 6, "unarmed", true, false},
		{-3 * time.Hour, -2 * time.Hour, "alert", true, false},
		{time.Minute * 2, 0, "alert", false, true},
	} {
		now := midnight.Add(tc.recv)
		d, e := s.Decide(now, "detector", "1", "")
		if e != nil {
			t.Fatal(e)
		}
		captureTimes(&d, midnight.Add(tc.capture).UnixMilli(), now, s)
		if strings.Contains(d.Reason, "迟到补传") != tc.late {
			t.Fatal(d.Reason)
		}
		if d.Status != tc.status || d.Delayed != tc.late || d.ClockSkew != tc.skew || d.ReceivedMS != now.UnixMilli() {
			t.Fatalf("%+v: %+v", tc, d)
		}
	}
}

func TestMissingTimeDoesNotImplyDelay(t *testing.T) {
	window, err := rules.ParseSchedule("off")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1800000000, 0)
	d, err := window.Decide(now, "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	captureTimes(&d, 0, now, window)
	if d.ClockStatus != "missing" || d.Delayed || d.ClockSkew || d.WindowMismatch != "" || d.Status != "review" || d.ReceivedMS != now.UnixMilli() {
		t.Fatalf("legacy capture %+v", d)
	}
}
