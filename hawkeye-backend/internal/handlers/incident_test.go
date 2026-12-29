package handlers

import (
	"encoding/json"
	"testing"
)

func TestLegacyManualRule(t *testing.T) {
	for _, source := range []string{"manual", "legacy", "detector", "replay"} {
		raw := []byte(`{"source":"` + source + `","people":0,"extra":"kept"}`)
		var fields map[string]json.RawMessage
		if json.Unmarshal(readRule(raw), &fields) != nil || string(fields["extra"]) != `"kept"` {
			t.Fatal(source)
		}
		if (string(fields["people"]) == "null") != (source == "manual" || source == "legacy") {
			t.Fatal(source)
		}
	}
	if readRule(nil) != nil {
		t.Fatal("missing old rule changed")
	}
}

func TestReviewContract(t *testing.T) {
	for _, u := range []eventUpdate{{Status: "reviewing"}, {Status: "closed"}, {Status: "open"}, {Status: "closed", Verdict: "confirmed"}, {Status: "closed", Verdict: "false_positive"}, {Status: "closed", Verdict: "uncertain"}} {
		if !u.valid() {
			t.Fatal(u)
		}
	}
	for _, u := range []eventUpdate{{Status: "reviewing", Verdict: "confirmed"}, {Status: "closed", Verdict: "unrecognized"}, {Status: "unknown"}} {
		if u.valid() {
			t.Fatal(u)
		}
	}
}
