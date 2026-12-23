package handlers

import (
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestMobileBind(t *testing.T) {
	for _, tc := range []struct {
		admin, mobile string
		valid         bool
	}{
		{"127.0.0.1:8080", "192.168.0.55:8443", true},
		{"[::1]:8080", "[fd00::1]:8443", true},
		{":8080", "192.168.0.55:8443", false},
		{"127.0.0.1:8080", "0.0.0.0:8443", false},
		{"127.0.0.1:8080", "192.168.1.1:0", false},
		{"127.0.0.1:8080", "203.0.113.4:8443", false},
	} {
		if (checkBind(tc.admin, tc.mobile) == nil) != tc.valid {
			t.Fatal(tc)
		}
	}
}

func TestMobileIsolation(t *testing.T) {
	m := mobileService{"127.0.0.1:18443", newRateLimiter(1, time.Minute)}
	for _, tc := range []struct {
		method, target, origin string
		status                 int
	}{
		{"GET", "http://127.0.0.1:18443/camera", "", 403},
		{"GET", "https://other.invalid/camera", "", 403},
		{"GET", "https://127.0.0.1:18443/camera", "", 401},
		{"POST", "https://127.0.0.1:18443/pair", "https://other.invalid", 403},
		{"POST", "https://127.0.0.1:18443/pair", "https://127.0.0.1:18443", 400},
		{"POST", "https://127.0.0.1:18443/pair", "https://127.0.0.1:18443", 429},
	} {
		r := httptest.NewRequest(tc.method, tc.target, strings.NewReader("{}"))
		r.Header.Set("Origin", tc.origin)
		r.Header.Set("X-Hawkeye-Mobile", "1")
		w := httptest.NewRecorder()
		m.ServeHTTP(w, r)
		if w.Code != tc.status {
			t.Errorf("got %d for %v", w.Code, tc)
		}
	}
}

func TestReceipt(t *testing.T) {
	now := time.Now()
	for _, tc := range []struct {
		key, ms string
		valid   bool
	}{
		{strings.Repeat("3", 32), strconv.FormatInt(now.UnixMilli(), 10), true},
		{strings.Repeat("3", 32), strconv.FormatInt(now.Add(time.Hour).UnixMilli(), 10), false},
		{"bad", "1", false}, {strings.Repeat("3", 32), "1abc", false},
	} {
		r := httptest.NewRequest("POST", "/upload", nil)
		r.Form = url.Values{"request_id": {tc.key}, "captured_ms": {tc.ms}}
		if _, err := receipt(r, now); (err == nil) != tc.valid {
			t.Fatal(tc)
		}
	}
}
