package handlers

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestSimulationBoundary(t *testing.T) {
	old, oldClips := verificationEnabled, clipsEnabled
	defer func() { verificationEnabled, clipsEnabled = old, oldClips }()
	verificationEnabled, clipsEnabled = false, false
	sessionMu.Lock()
	sessions["simulation-test"] = sessionInfo{Role: "admin", CSRF: "test", Expires: time.Now().Add(time.Minute)}
	sessionMu.Unlock()
	defer func() { sessionMu.Lock(); delete(sessions, "simulation-test"); sessionMu.Unlock() }()
	mux := http.NewServeMux()
	RegisterVerification(mux)
	RegisterClips(mux)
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
	for _, path := range []string{api, "/verification", "/clips", "/api/clips"} {
		run("GET", path, "", "", 404)
		for _, role := range []string{"operator", "viewer"} {
			if (sessionInfo{Role: role}).permits(path) {
				t.Fatal(role)
			}
		}
	}
	const clipsAPI = "/api/clips"
	clipsEnabled = true
	run("GET", api, "", "", 404)
	run("GET", clipsAPI, "", "", 200)
	run("POST", clipsAPI, `{"action":"create","sample":"fall","ttl_seconds":30}`, "", 403)
	for _, raw := range []string{
		`{"action":"create","sample":"fall","ttl_seconds":30,"image":"raw"}`,
		`{"action":"create","sample":"fall","ttl_seconds":30,"sample":"bend"}`,
		`{"action":"create","sample":"fall","ttl_seconds":null}`,
		`{"action":"summarize","id":"a","revision":1,"rule":true,"hold":false,"confirm":false,"confirm":true,"scenario":"ok"}`,
		`{"action":"summarize","id":"a","revision":1,"rule":true,"hold":false,"confirm":true,"scenario":"ok","endpoint":"test"}`,
		`{"action":"review","id":"a","revision":1,"review":"check","rule":true}`,
		`{"action":"delete","id":"a"}`,
		`{"action":"list"}`,
	} {
		run("POST", clipsAPI, raw, "test", 400)
	}
	clipsEnabled = false
	verificationEnabled = true
	run("GET", clipsAPI, "", "", 404)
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
