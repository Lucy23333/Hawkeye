package handlers

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestBoundedRetries(t *testing.T) {
	for _, tc := range []struct {
		kind, reason string
		n            int
		state        string
		delay        int
	}{
		{"notice", "upstream", 1, "queued", 5}, {"notice", "network", 2, "queued", 30},
		{"notice", "rate_limit", 3, "failed", 0}, {"analysis", "timeout", 2, "queued", 120},
		{"analysis", "auth", 1, "failed", 0}, {"analysis", "", 3, "done", 0},
		{"notice", "request_rejected", 1, "failed", 0}, {"notice", "destination_changed", 1, "failed", 0},
	} {
		s, d := outcome(tc.kind, tc.reason, tc.n)
		if s != tc.state || d != tc.delay {
			t.Errorf("%+v: got %s %d", tc, s, d)
		}
	}
}

func TestNoticeRequiresReceipt(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ok":
			w.Write([]byte(`{"errcode":0}`))
		case "/reject":
			w.Write([]byte(`{"errcode":123}`))
		case "/busy":
			w.WriteHeader(503)
		case "/redirect":
			http.Redirect(w, r, "/ok", 307)
		default:
			w.Write([]byte(`{}`))
		}
	}))
	defer srv.Close()
	old := http.DefaultTransport
	http.DefaultTransport = srv.Client().Transport
	defer func() { http.DefaultTransport = old }()
	for path, want := range map[string]string{"/ok": "", "/reject": "request_rejected", "/busy": "upstream", "/redirect": "request_rejected", "/missing": "invalid_response"} {
		if got := sendRuleNotice(srv.URL+path, 1, "mock", time.Now(), "test"); got != want {
			t.Errorf("%s: %s", path, got)
		}
	}
}
