package handlers

import (
	"bytes"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestRoleMatrix(t *testing.T) {
	for _, tc := range []struct {
		path             string
		operator, viewer bool
	}{
		{"/app", true, true}, {"/api/session", true, true}, {"/api/events", true, true}, {"/api/devices", true, true}, {"/api/queue", true, true},
		{"/api/events/update", true, false}, {"/api/events/history", true, false}, {"/uploads/example.jpg", true, false}, {"/api/events/subscribe", true, false}, {"/api/stream", true, false},
		{"/manage", false, false}, {"/settings", false, false}, {"/delete", false, false}, {"/camera", false, false}, {"/upload", false, false}, {"/pairing", false, false}, {"/api/access/devices", false, false}, {"/unknown", false, false},
	} {
		for _, role := range []string{"operator", "viewer", "admin"} {
			s := sessionInfo{Role: role}
			want := role == "admin" || role == "operator" && tc.operator || role == "viewer" && tc.viewer
			if s.permits(tc.path) != want {
				t.Errorf("unexpected access %s %s", role, tc.path)
			}
		}
	}
}

func TestDeviceSecretsDoNotGrantReads(t *testing.T) {
	for _, handler := range []http.HandlerFunc{StreamHandler, AlertSubscribeHandler} {
		r := httptest.NewRequest("GET", "/api/stream", nil)
		r.Header.Set("X-Device-Key", "fixture")
		w := httptest.NewRecorder()
		handler(w, r)
		if w.Code != 401 && w.Code != 403 {
			t.Fatal(w.Code)
		}
	}
}

func TestAuditRedaction(t *testing.T) {
	old := log.Writer()
	defer log.SetOutput(old)
	var buf bytes.Buffer
	log.SetOutput(&buf)
	h := AuditHTTP(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Error(w, "response-secret", 409) }))
	r := httptest.NewRequest("POST", "/delete?filename=photo-secret&id=88", strings.NewReader("body-secret"))
	r.Header.Set("X-Device-Key", "api-secret")
	r.AddCookie(&http.Cookie{Name: sessionCookieName, Value: "sess-secret"})
	h.ServeHTTP(httptest.NewRecorder(), r)
	if line := buf.String(); strings.Contains(line, "secret") || !strings.Contains(line, "409") || !strings.Contains(line, "delete") {
		t.Fatal("missing or unredacted audit")
	}
}

func TestLogoutRequiresCSRF(t *testing.T) {
	sessionMu.Lock()
	sessions["logout-test"] = sessionInfo{CSRF: "fixed-test", Expires: time.Now().Add(time.Minute)}
	sessionMu.Unlock()
	defer func() { sessionMu.Lock(); delete(sessions, "logout-test"); sessionMu.Unlock() }()
	for _, tc := range []struct {
		method, csrf string
		code         int
	}{{"GET", "", 405}, {"POST", "", 403}, {"POST", "wrong", 403}, {"POST", "fixed-test", 204}, {"POST", "fixed-test", 401}} {
		r := httptest.NewRequest(tc.method, "/logout", nil)
		r.AddCookie(&http.Cookie{Name: sessionCookieName, Value: "logout-test"})
		r.Header.Set("X-CSRF-Token", tc.csrf)
		w := httptest.NewRecorder()
		LogoutHandler(w, r)
		if w.Code != tc.code {
			t.Errorf("%s got %d want %d", tc.method, w.Code, tc.code)
		}
	}
}

func TestExpiredSession(t *testing.T) {
	sessionMu.Lock()
	sessions["expired-test"] = sessionInfo{Expires: time.Now().Add(-time.Second)}
	sessionMu.Unlock()
	defer func() { sessionMu.Lock(); delete(sessions, "expired-test"); sessionMu.Unlock() }()
	for _, handler := range []http.HandlerFunc{SessionHandler, AlertSubscribeHandler} {
		r := httptest.NewRequest("GET", "/api/session", nil)
		r.AddCookie(&http.Cookie{Name: sessionCookieName, Value: "expired-test"})
		w := httptest.NewRecorder()
		handler(w, r)
		if w.Code != 401 {
			t.Fatal(w.Code)
		}
	}
}
