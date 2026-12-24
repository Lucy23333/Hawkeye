package handlers

import (
	"hawkeye/web"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestDeskAndDeleteBoundaries(t *testing.T) {
	SetTemplates(web.Content)
	for _, h := range []http.HandlerFunc{AppHandler, ManageHandler(true), ManageHandler(false)} {
		rec := httptest.NewRecorder()
		h(rec, httptest.NewRequest("GET", "/app", nil))
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), "</html>") || strings.Contains(rec.Body.String(), "hawkeye-local") {
			t.Fatalf("template failed: %d", rec.Code)
		}
	}
	sessionMu.Lock()
	sessions["delete-test"] = sessionInfo{CSRF: "csrf-test", Expires: time.Now().Add(time.Minute)}
	sessionMu.Unlock()
	defer func() { sessionMu.Lock(); delete(sessions, "delete-test"); sessionMu.Unlock() }()
	for _, tc := range []struct {
		method, token, file string
		want                int
	}{
		{"GET", "", "a.jpg", 405}, {"POST", "", "a.jpg", 403}, {"POST", "csrf-test", "../a.jpg", 400}, {"POST", "csrf-test", "avatars/x.jpg", 400}, {"POST", "csrf-test", "bad.pending", 400},
	} {
		req := httptest.NewRequest(tc.method, "/delete?id=1&filename="+tc.file, nil)
		req.AddCookie(&http.Cookie{Name: sessionCookieName, Value: "delete-test"})
		req.Header.Set("X-CSRF-Token", tc.token)
		rec := httptest.NewRecorder()
		DeleteHandler(rec, req)
		if rec.Code != tc.want {
			t.Fatalf("%s: %d", tc.file, rec.Code)
		}
	}
}
