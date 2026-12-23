package analysis

import (
	"errors"
	"strings"
	"testing"
)

func TestSimulations(t *testing.T) {
	for name, want := range map[string]string{"success": "", "401": "auth", "403": "auth", "429": "rate_limit", "503": "upstream", "timeout": "timeout", "empty": "invalid_response", "invalid": "invalid_response"} {
		r, ok := Simulate(name)
		if !ok || r.Failure != want || (r.Text != "") != (want == "") {
			t.Errorf("%s: %+v", name, r)
		}
	}
	if _, ok := Simulate("other"); ok {
		t.Fatal("arbitrary simulation accepted")
	}
	if Classify(0, nil, errors.New("sensitive details")).Failure != "network" {
		t.Fatal("network")
	}
	if Classify(404, nil, nil).Failure != "model_or_endpoint" {
		t.Fatal("404")
	}
	for _, s := range []string{"   ", strings.Repeat("x", 16001)} {
		if Classify(200, []byte(`{"choices":[{"message":{"content":"`+s+`"}}]}`), nil).Failure != "invalid_response" {
			t.Fatal("invalid content accepted")
		}
	}
}
