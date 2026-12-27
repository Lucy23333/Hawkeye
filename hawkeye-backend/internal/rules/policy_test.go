package rules

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestUnknownPeople(t *testing.T) {
	s, _ := ParseSchedule("always")
	for _, tc := range []struct{ src, n, want string }{{"manual", "", "null"}, {"manual", "7", "null"}, {"", "", "null"}, {"detector", "0", "0"}} {
		d, e := s.Decide(time.Now(), tc.src, tc.n, "")
		raw, _ := json.Marshal(d)
		var fields map[string]json.RawMessage
		if e != nil || json.Unmarshal(raw, &fields) != nil || string(fields["people"]) != tc.want {
			t.Errorf("%s: %s", tc.src, raw)
		}
	}
}

const profile = `[{"device_id":"CAM-1","calibration":"front-v1","base_level":"record","merge_seconds":60,"rules":[
 {"id":"crowd","min_people":2,"level":"attention"},
 {"id":"door","min_people":1,"zone":[0.5,0,1,1],"level":"warning"},
 {"id":"exit","min_people":1,"line":[0.5,0.2,0.5,0.8],"direction":"negative","level":"emergency"}]}]`

func TestPolicyReplay(t *testing.T) {
	p, err := ParsePolicies(profile)
	if err != nil {
		t.Fatal(err)
	}
	s, _ := ParseSchedule("always")
	now := time.Unix(1700000000, 0)
	run := func(obs string) Decision {
		d, _ := s.Decide(now, "detector", "2", "")
		if err := d.Evaluate(p["CAM-1"], obs); err != nil {
			t.Fatal(err)
		}
		return d
	}
	obs := `{"model":"fixture","points":[{"x":0.75,"y":0.5,"from":[0.25,0.5]},{"x":0.2,"y":0.3}]}`
	d := run(obs)
	if len(d.Hits) != 4 || d.Risk != "emergency" || !strings.Contains(d.Reason, "door") {
		t.Fatal(d)
	}
	raw, _ := json.Marshal(d)
	var saved Decision
	if err := json.Unmarshal(raw, &saved); err != nil {
		t.Fatal(err)
	}
	if err := saved.Evaluate(saved.Policy, obs); err != nil {
		t.Fatal(err)
	}
	again, _ := json.Marshal(saved)
	if string(again) != string(raw) {
		t.Fatalf("not reproducible: %s vs %s", raw, again)
	}
	for _, other := range []string{
		`{"points":[{"x":0.25,"y":0.5,"from":[0.75,0.5]},{"x":0.1,"y":0.2}]}`,
		`{"points":[{"x":0.75,"y":0.1,"from":[0.25,0.1]},{"x":0.2,"y":0.3}]}`,
		`{"points":[{"x":0.5,"y":0.5,"from":[0.25,0.5]},{"x":0.2,"y":0.3}]}`,
	} {
		if run(other).Risk == "emergency" {
			t.Fatal(other)
		}
	}
	if run("").Risk != "attention" {
		t.Fatal("inferred spatial evidence from count")
	}
	p2, _ := ParsePolicies(strings.Replace(profile, "front-v1", "front-v2", 1))
	if err := saved.Evaluate(p2["CAM-1"], obs); err != nil || d.Version == saved.Version {
		t.Fatal("version did not change")
	}
	for _, bad := range []string{`{}`, `{"points":[{"x":0}]}`, `{"risk":"emergency"}`, `{"points":[{"x":2,"y":0},{"x":0,"y":0}]}`, `{"points":[{"x":0,"y":0},{}]}`} {
		if d.Evaluate(nil, bad) == nil {
			t.Fatal(bad)
		}
	}
}

func TestInvalidPolicies(t *testing.T) {
	for _, bad := range []string{profile + " true", strings.Replace(profile, "0.5,0.8", "null,0.8", 1), strings.Replace(profile, "door", "crowd", 1), strings.Replace(profile, "0.5,0,1,1", "0.5,0,0.1,1", 1), strings.Replace(profile, "0.5,0.8", "0.5,0.2", 1), strings.Replace(profile, "negative", "unknown", 1), strings.Replace(profile, "warning", "alert", 1)} {
		if _, err := ParsePolicies(bad); err == nil {
			t.Fatal(bad)
		}
	}
}

func TestGroupSeparatesEvidenceAndNotifications(t *testing.T) {
	p, _ := ParsePolicies(profile)
	base := Decision{Status: "alert", Version: "1", Policy: p["CAM-1"], Observation: &Observation{Episode: "first"}, ReceivedMS: 1000}
	var previous *Decision
	for i, tc := range []struct{ risk, action string }{{"attention", "initial"}, {"attention", "merged"}, {"warning", "escalated"}, {"attention", "merged"}, {"warning", "merged"}, {"emergency", "escalated"}} {
		d := base
		d.Risk = tc.risk
		d.Group(int64(i+1), previous)
		if d.Incident != 1 || d.Notification.Action != tc.action || d.Notify() != (tc.action != "merged") {
			t.Fatal(d)
		}
		previous = &d
	}
	for _, mode := range []string{"new", "expired", "version", "missing"} {
		d := base
		d.Risk = "attention"
		switch mode {
		case "new":
			d.Observation = &Observation{Episode: "other"}
		case "expired":
			d.ReceivedMS += 60001
		case "version":
			d.Version = "2"
		case "missing":
			d.Observation = nil
		}
		d.Group(99, previous)
		if d.Incident != 99 || !d.Notify() {
			t.Fatal(mode, d)
		}
	}
}
