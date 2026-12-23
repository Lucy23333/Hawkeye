package rules

import (
	"testing"
	"time"
)

func TestSchedule(t *testing.T) {
	for _, tc := range []struct {
		spec, at string
		armed    bool
	}{
		{"always", "00:00", true}, {"off", "12:00", false}, {"09:00-10:00", "08:59", false}, {"09:00-10:00", "09:00", true}, {"09:00-10:00", "10:00", false},
		{"22:00-06:00", "22:00", true}, {"22:00-06:00", "05:59", true}, {"22:00-06:00", "06:00", false}, {"22:00-06:00", "12:00", false},
	} {
		s, err := ParseSchedule(tc.spec)
		tm, _ := time.Parse("15:04", tc.at)
		if err != nil || s.Armed(tm) != tc.armed {
			t.Errorf("%+v: %v", tc, err)
		}
	}
	for _, bad := range []string{"00:00-00:00", "25:30-07:00", "1:00-03:00", "nope"} {
		if _, err := ParseSchedule(bad); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}
func TestSources(t *testing.T) {
	s, _ := ParseSchedule("")
	for _, tc := range []struct{ source, count, meta, status string }{
		{"manual", "1", "", "review"}, {"", "", "", "review"}, {"detector", "0", "", "clear"}, {"detector", "3", "", "alert"},
		{"detector", "-1", "", ""}, {"detector", "", "", ""}, {"detector", "abc", "", ""}, {"replay", "", "", ""},
		{"", "", `{"boxes":[[0,0,100,100]]}`, "alert"}, {"", "", `{"boxes":[]}`, "clear"}, {"", "", `{"boxes":[[0,0,0,0]]}`, ""},
	} {
		d, e := s.Decide(time.Now(), tc.source, tc.count, tc.meta)
		if (tc.status == "") != (e != nil) || e == nil && d.Status != tc.status {
			t.Errorf("%+v => %+v %v", tc, d, e)
		}
	}
	off, _ := ParseSchedule("off")
	d, _ := off.Decide(time.Now(), "detector", "2", "")
	if d.Status != "unarmed" {
		t.Fatal(d)
	}
}
