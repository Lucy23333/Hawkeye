package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestBrowserBoundary(t *testing.T) {
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Device-Key") != "" {
			t.Error("device key forwarded")
		}
		http.SetCookie(w, &http.Cookie{Name: "session", Value: "fixture", Path: "/"})
		fmt.Fprint(w, "OK")
	}))
	defer target.Close()
	base, _ := url.Parse(target.URL)
	handler := gateway("monitor.test", base)
	for _, tc := range []struct {
		method, path, scheme, origin string
		session                      bool
		code                         int
	}{
		{"GET", "/app", "https", "", false, 302},
		{"GET", "/uploads/example.jpg", "https", "", false, 401},
		{"GET", "/api/events", "https", "", false, 401},
		{"GET", "/api/events", "https", "", true, 200},
		{"GET", "/api/session", "https", "", true, 200},
		{"GET", "/api/session", "https", "", false, 401},
		{"POST", "/api/heartbeat", "https", "https://monitor.test", true, 200},
		{"POST", "/logout", "https", "https://monitor.test", true, 200},
		{"POST", "/api/access/users", "https", "https://monitor.test", true, 404},
		{"GET", "/health", "https", "", true, 404},
		{"GET", "/login", "http", "", false, 308},
		{"GET", "/login", "https", "", false, 200},
		{"POST", "/login", "https", "https://monitor.test", false, 200},
		{"POST", "/settings", "https", "https://monitor.test", true, 404},
		{"POST", "/upload", "https", "https://monitor.test", true, 200},
		{"POST", "/delete", "https", "https://other.test", true, 403},
		{"POST", "/delete", "https", "https://monitor.test", false, 401},
	} {
		r := httptest.NewRequest(tc.method, "http://monitor.test"+tc.path, nil)
		r.Header.Set("X-Forwarded-Proto", tc.scheme)
		r.Header.Set("X-Device-Key", "must-not-forward")
		r.Header.Set("Origin", tc.origin)
		if tc.session {
			r.AddCookie(&http.Cookie{Name: "session", Value: "test"})
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != tc.code {
			t.Errorf("%s: %d", tc.path, w.Code)
		}
		if w.Code == 200 {
			c := w.Result().Cookies()
			if len(c) != 1 || !c[0].Secure || !c[0].HttpOnly || w.Header().Get("CDN-Cache-Control") != "no-store" {
				t.Fatal("unsafe headers")
			}
		}
	}
}
