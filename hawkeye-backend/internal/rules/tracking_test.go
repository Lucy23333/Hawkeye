package rules

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestTrackEvidence(t *testing.T) {
	const raw = `{"episode_id":"11111111111111111111111111111111","model":"test","points":[{"x":0.75,"y":0.8}],
 "track":{"session_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","track_id":1,"point_index":0,"width":1280,"height":720,
 "required":2,"dwell_ms":500,"samples":[{"seq":1,"ms":0,"box":[0.5,0.2,0.8,0.8],"score":0.8},
 {"seq":5,"ms":501,"box":[0.6,0.2,0.9,0.8],"score":0.7}]}}`
	s, _ := ParseSchedule("always")
	d, _ := s.Decide(time.Now(), "detector", "1", "")
	policies, _ := ParsePolicies(profile)
	if err := d.Evaluate(policies["CAM-1"], raw); err != nil {
		t.Fatal(err)
	}
	d.Group(1, nil)
	if d.Risk != "warning" || d.Observation.Track.ID != 1 {
		t.Fatal(d)
	}
	data, _ := json.Marshal(d)
	var saved Decision
	if json.Unmarshal(data, &saved) != nil || *saved.Observation.Track.Samples[1].MS != 501 {
		t.Fatal("missing trace")
	}
	next := d
	next.Group(2, &saved)
	if next.Incident != 2 || !next.Notify() {
		t.Fatal("track suppressed by episode")
	}
	for _, tc := range [][2]string{
		{"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "short"}, {`"track_id":1`, `"track_id":0`}, {`"point_index":0`, `"point_index":1`},
		{`"width":1280`, `"width":0`}, {`"dwell_ms":500`, `"dwell_ms":600`}, {`"required":2`, `"required":3`},
		{`"ms":501`, `"ms":0`}, {`"ms":501`, `"ms":3001`}, {`"ms":501`, `"ms":null`}, {`"seq":5`, `"seq":1`},
		{"0.75", "0.76"}, {"0.7}", "0.49}"}, {"0.6,0.2", "1.1,0.2"}, {"0.5,0.2", "0.85,0.2"},
		{`"box":[0.5`, `"box":[null`}, {`"point_index":0,`, ""}, {`"ms":0,`, ""},
	} {
		input := strings.Replace(raw, tc[0], tc[1], 1)
		if input == raw || d.Evaluate(nil, input) == nil {
			t.Errorf("accepted mutation %q", tc)
		}
	}
}
