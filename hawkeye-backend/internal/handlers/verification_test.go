package handlers

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestSimulationBoundary(t *testing.T) {
	old := verificationEnabled
	defer func() { verificationEnabled = old }()
	verificationEnabled = false
	sessionMu.Lock()
	sessions["simulation-test"] = sessionInfo{Role: "admin", CSRF: "test", Expires: time.Now().Add(time.Minute)}
	sessionMu.Unlock()
	defer func() { sessionMu.Lock(); delete(sessions, "simulation-test"); sessionMu.Unlock() }()
	mux := http.NewServeMux()
	RegisterVerification(mux)
	run := func(method, path, body, csrf string, status int) {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.AddCookie(&http.Cookie{Name: sessionCookieName, Value: "simulation-test"})
		req.Header.Set("X-CSRF-Token", csrf)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		if w.Code != status || !strings.Contains(w.Header().Get("Cache-Control"), "no-store") {
			t.Fatalf("got %d wanted %d", w.Code, status)
		}
	}
	const api = "/api/verification"
	for _, path := range []string{api, "/verification"} {
		run("GET", path, "", "", 404)
		for _, role := range []string{"operator", "viewer"} {
			if (sessionInfo{Role: role}).permits(path) {
				t.Fatal(role)
			}
		}
	}
	verificationEnabled = true
	const valid = `{"action":"search","sample":"a"}`
	run("GET", api, "", "", 200)
	run("POST", api, valid, "", 403)
	run("POST", api, valid, "test", 200)
	run("PUT", api, valid, "test", 405)
	for _, raw := range []string{valid + valid, valid + " junk", valid + strings.Repeat(" ", 1024), `{"action":"search","sample":null}`,
		`{"action":"verify","id":"a"}`, `{"action":"search","sample":"unknown"}`, `{"action":"search","sample":"a","image":"x"}`,
		`{"action":"search","sample":"a","sample":"b"}`, `{"action":"search","sample":["a"]}`, `{"action":"list"}`,
		`{"action":"register","subject":"A","consent":false,"consent":true,"zone":"lobby","window":"day","mode":"compare","search":false,"ttl_seconds":60}`,
	} {
		run("POST", api, raw, "test", 400)
	}
}
