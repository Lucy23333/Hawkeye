package handlers

import (
	"net/http/httptest"
	"testing"
)

func TestTimingFixture(t *testing.T) {
	r := httptest.NewRequest("POST", "/upload", nil)
	r.RemoteAddr = "127.0.0.1:2000"
	t.Setenv("HAWKEYE_ADDR", "127.0.0.1:18081")
	t.Setenv("HAWKEYE_MAC_FIXTURE", "1")
	if timingFixture(r) {
		t.Fatal("ordinary upload received fixture diagnostics")
	}
	r.Header.Set("X-Hawkeye-Timing", "1")
	if !timingFixture(r) {
		t.Fatal("missing fixture diagnostics")
	}
	r.RemoteAddr = "192.0.2.1:2000"
	r.Header.Set("X-Forwarded-For", "127.0.0.1")
	if timingFixture(r) {
		t.Fatal("trusted forwarded address")
	}
	r.RemoteAddr = "127.0.0.1:2000"
	t.Setenv("HAWKEYE_MAC_FIXTURE", "")
	if timingFixture(r) {
		t.Fatal("diagnostics outside fixture")
	}
}
