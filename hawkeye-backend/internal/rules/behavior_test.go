package rules

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
)

func TestFiniteCrossing(t *testing.T) {
	line := []float64{.5, .25, .5, .75}
	for _, tc := range []struct {
		name, want string
		pts        []position
	}{
		{"forward", "negative", []position{{.4, .5, 0}, {.5, .5, 200}, {.6, .5, 400}}},
		{"return", "positive", []position{{.6, .5, 0}, {.49, .5, 100}, {.4, .5, 400}}},
		{"along", "", []position{{.4, .4, 0}, {.5, .45, 200}, {.5, .55, 300}, {.6, .6, 400}}},
		{"extension", "", []position{{.4, .1, 0}, {.6, .1, 300}}},
		{"end", "", []position{{.4, .25, 0}, {.6, .25, 300}}},
		{"around", "", []position{{.4, .4, 0}, {.49, .2, 100}, {.51, .2, 200}, {.6, .4, 300}}},
		{"chatter", "", []position{{.49, .5, 0}, {.51, .5, 100}}},
		{"slow", "", []position{{.4, .5, 0}, {.5, .5, 1100}, {.6, .5, 2200}}},
	} {
		if got := crossing(line, tc.pts); got != tc.want {
			t.Errorf("%s got %q", tc.name, got)
		}
	}
}

func TestBehaviorEvidence(t *testing.T) {
	raw, err := os.ReadFile("../../tests/rules.json")
	if err != nil {
		t.Fatal(err)
	}
	policies, err := ParsePolicies(string(raw))
	if err != nil {
		t.Fatal(err)
	}
	p := policies["BEHAVIOR-CI"]
	s, _ := ParseSchedule("always")
	version := p.Version(s.Window())
	episode := strings.Repeat("a", 32)
	evaluate := func(o Observation, invalid bool) Decision {
		t.Helper()
		d, _ := s.Decide(time.Now(), "detector", "2", "")
		data, err := json.Marshal(o)
		if err != nil {
			t.Fatal(err)
		}
		if err = d.Evaluate(p, string(data)); (err != nil) != invalid {
			t.Fatalf("unexpected result %v: %s", err, data)
		}
		return d
	}
	track := func(xs ...float64) Observation {
		zero, index, y, other := int64(0), 0, .5, .9
		tr := &TrackEvidence{ID: 7, Session: episode, Index: &index, Width: 1280, Height: 720, Required: 2, Dwell: &zero}
		for i, x := range xs {
			ms := int64(i * 500)
			tr.Samples = append(tr.Samples, TrackSample{Seq: int64(i + 1), MS: &ms, Box: []float64{x - .05, .1, x + .05, .5}, Score: .8})
		}
		return Observation{Episode: episode, Model: "fixture", Track: tr, Points: []Point{{X: &xs[len(xs)-1], Y: &y}, {X: &other, Y: &y}},
			Behavior: &Candidate{Version: version, IDs: []string{"enter", "gate", "wrong-way", "patrol"}}}
	}
	for _, tc := range []struct {
		o      Observation
		risk   string
		hits   int
		reason string
	}{
		{track(.4, .5, .6), "warning", 3, "正侧 → 负侧"},
		{track(.6, .4), "attention", 2, "负侧 → 正侧"},
		{track(.6, .6, .6), "attention", 2, "停留 1000 ms"},
		{track(.51, .51, .51), "record", 1, ""},
		{track(.2, .2, .2), "record", 1, ""},
		{track(.2, .32, .45, .32, .2, .32, .45, .32, .2), "attention", 2, "疑似徘徊"},
		{track(.2, .21, .2, .21, .2, .21, .2, .21, .2), "record", 1, ""},
		{track(.2, .22, .24, .26, .28, .3, .32, .34, .36), "record", 1, ""},
	} {
		d := evaluate(tc.o, false)
		if d.Risk != tc.risk || len(d.Hits) != tc.hits || !strings.Contains(d.Reason, tc.reason) {
			t.Errorf("%s: %+v", tc.reason, d)
		}
	}
	o := track(.4, .6)
	o.Track.Width, o.Track.Height = 720, 1280
	if d := evaluate(o, false); d.Notify() || !strings.Contains(d.Reason, "画幅与标定不符") {
		t.Error(d)
	}
	o.Behavior.Frame = []int{1280, 720}
	evaluate(o, true)
	o = track(.4, .6)
	o.Behavior.Version = strings.Repeat("0", 64)
	if d := evaluate(o, false); d.Notify() || !strings.Contains(d.Reason, "配置已变更") {
		t.Error(d)
	}
	o.Behavior.IDs = []string{"gate", "gate"}
	evaluate(o, true)
	o = track(.4, .6)
	*o.Track.Samples[1].MS = 1600
	if d := evaluate(o, false); d.Notify() {
		t.Error("bridged an interruption")
	}
	o = track(.4, .6)
	o.Track = nil
	a, b := int64(0), int64(1000)
	o.Behavior = &Candidate{Version: version, IDs: []string{"gather"}, Crowd: []Scene{
		{MS: &a, Feet: [][]float64{{.3, .6}, {.8, .6}}}, {MS: &b, Feet: [][]float64{{.6, .5}, {.9, .5}}}}}
	for _, frame := range [][]int{nil, {720, 1280}, {640, 360}} {
		o.Behavior.Frame = frame
		if d := evaluate(o, false); d.Notify() || !strings.Contains(d.Reason, "画幅与标定不符") {
			t.Error(d)
		}
	}
	o.Behavior.Frame = []int{1280}
	evaluate(o, true)
	o.Behavior.Frame = []int{1280, 720}
	if d := evaluate(o, false); d.Risk != "warning" || !strings.Contains(d.Reason, "可见至少 2 人") {
		t.Error(d)
	}
	b = 999
	if d := evaluate(o, false); d.Notify() {
		t.Error("brief pass")
	}
	b = 1000
	o.Behavior.Crowd[0].Feet[0][0] = 0
	if d := evaluate(o, false); d.Notify() {
		t.Error("outside zone")
	}
	o.Behavior.Crowd[1].Feet[0][0] = .7
	evaluate(o, true)
	o.Behavior.Crowd[1].Feet[0][0] = .9
	evaluate(o, true)

	// Unrestricted devices still accept older crowd captures without dimensions.
	p.BehaviorFrame = nil
	o.Behavior.Crowd[1].Feet[0][0] = .6
	o.Behavior.Crowd[0].Feet[0][0] = .3
	o.Behavior.Frame = nil
	o.Behavior.Version = p.Version(s.Window())
	if o.Behavior.Version == version || !evaluate(o, false).Notify() {
		t.Fatal("optional frame compatibility or version check failed")
	}
}

func TestBehaviorConfiguration(t *testing.T) {
	for _, size := range []string{"[]", "[0,1]", "[1]", "[2,3,4]", "[32769,10]", "[1.5,2]"} {
		raw := `[{"device_id":"TEST","calibration":"v1","behavior_frame":` + size + `,"rules":[{"id":"d","behavior":"dwell","zone":[0,0,1,1],"min_people":1,"level":"warning"}]}]`
		if _, err := ParsePolicies(raw); err == nil {
			t.Fatal("invalid frame accepted", size)
		}
	}
	for _, bad := range []Rule{
		{Behavior: "unknown"}, {Hold: 1}, {Behavior: "cross", Min: 1}, {Behavior: "dwell", Min: 1, Zone: []float64{0, 0, .02, 1}},
		{Behavior: "loiter", Min: 1, Zone: []float64{0, 0, 1, 1}, Hold: 3999},
		{Behavior: "crowd", Min: 9, Zone: []float64{0, 0, 1, 1}, Hold: 1000},
	} {
		bad.ID = "rule"
		bad.Level = "warning"
		raw, _ := json.Marshal([]Policy{{Device: "TEST", Calibration: "v1", Rules: []Rule{bad}}})
		if _, err := ParsePolicies(string(raw)); err == nil {
			t.Error(string(raw))
		}
	}
}
