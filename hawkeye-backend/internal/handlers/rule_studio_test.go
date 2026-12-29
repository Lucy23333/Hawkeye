package handlers

import (
	"encoding/json"
	"hawkeye/internal/rules"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestRuleStudioDraft(t *testing.T) {
	for _, test := range [][2]string{
		{"null", ""}, {"{}", ""}, {studioExample, "unknown"}, {studioExample, "entry,entry"},
		{strings.Replace(studioExample, "3000", "9000", 1), "entry"},
		{strings.Replace(studioExample, "gate", "entry", 1), ""},
		{strings.Replace(studioExample, "negative", "west", 1), ""},
		{strings.Replace(studioExample, "0.23", "null", 1), ""},
		{strings.Replace(studioExample, "0.89", "0.52", 1), ""},
		{strings.Replace(studioExample, "0.82", "0.23", 1), ""},
		{strings.Replace(studioExample, "dwell", "other", 1), ""},
		{`[{"id":"raw","level":"record","min_people":1}]`, ""},
		{studioExample + `,"device_id":"other"`, ""},
	} {
		if _, ok := studioDraft(test[0], test[1]); ok {
			t.Fatalf("accepted %v", test)
		}
	}
	for _, off := range []string{"", "entry", "entry,gate,group"} {
		rev, ok := studioDraft(studioExample, off)
		if !ok {
			t.Fatal(off)
		}
		cfg := rev.policy()
		data, err := json.Marshal([]rules.Policy{cfg})
		if err != nil {
			t.Fatal(err)
		}
		parsed, err := rules.ParsePolicies(string(data))
		if err != nil || len(parsed["SIM-ENTRY"].Rules) != 3-len(rev.Disabled) {
			t.Fatal(string(data), err)
		}
		for _, r := range cfg.Rules {
			if strings.Contains(off, r.ID) {
				t.Fatal("disabled rule exported")
			}
		}
	}
}

func TestRuleStudioVersions(t *testing.T) {
	old := ruleStudioEnabled
	defer func() { ruleStudioEnabled = old }()
	sessionMu.Lock()
	sessions["studio-test"] = sessionInfo{Role: "admin", CSRF: "test", Expires: time.Now().Add(time.Minute)}
	sessionMu.Unlock()
	defer func() { sessionMu.Lock(); delete(sessions, "studio-test"); sessionMu.Unlock() }()
	mux := http.NewServeMux()
	RegisterRuleStudio(mux)
	run := func(method, path, body, csrf string, status int) []studioRevision {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.AddCookie(&http.Cookie{Name: sessionCookieName, Value: "studio-test"})
		r.Header.Set("X-CSRF-Token", csrf)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != status || !strings.Contains(w.Header().Get("Cache-Control"), "no-store") {
			t.Fatalf("status %d, want %d", w.Code, status)
		}
		var result struct{ History []studioRevision }
		if status == 200 {
			if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
		}
		return result.History
	}
	const api = "/api/rules"
	ruleStudioEnabled = false
	for _, path := range []string{"/rules", api} {
		run("GET", path, "", "", 404)
		for _, role := range []string{"operator", "viewer"} {
			if (sessionInfo{Role: role}).permits(path) {
				t.Fatal(role)
			}
		}
	}
	ruleStudioEnabled = true
	rev := run("GET", api, "", "", 200)[0]
	initial := rev.Key
	run("POST", api, "", "", 403)
	run("POST", api, strings.Repeat(" ", 16385), "test", 400)
	run("POST", api, `{"action":"save","base":"x","disabled":"","rules":"[]","device_id":"other"}`, "test", 400)
	post := func(req map[string]any, status int) []studioRevision {
		t.Helper()
		req["base"] = rev.Key
		raw, _ := json.Marshal(req)
		return run("POST", api, string(raw), "test", status)
	}
	save := map[string]any{"action": "save", "rules": studioExample, "disabled": "entry"}
	history := post(save, 200)
	post(save, 409)
	rev = history[0]
	if rev.Number != 2 || len(rev.Disabled) != 1 || len(history[1].Disabled) != 0 {
		t.Fatal("bad snapshot")
	}
	restore := map[string]any{"action": "restore", "target": 1}
	rev = post(restore, 200)[0]
	if rev.From != 1 || rev.Key == initial || rev.Number != 3 || len(rev.Disabled) != 0 {
		t.Fatal("bad restore")
	}
	for i := 4; i <= 23; i++ {
		history = post(save, 200)
		rev = history[0]
		if rev.Number != i || len(history) != min(i, 20) {
			t.Fatal("bad revision sequence")
		}
	}
	post(restore, 400)
	if history[19].Number != 4 {
		t.Fatal("bad history limit")
	}
}
