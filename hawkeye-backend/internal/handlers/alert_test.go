package handlers

import (
	"hawkeye/internal/config"
	"hawkeye/internal/models"
	"hawkeye/internal/rules"
	"hawkeye/internal/stream"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestCloudGuard(t *testing.T) {
	t.Setenv("HAWKEYE_ARMED_HOURS", "always")
	old, enabled, original := config.AppConfig, cloudEnabled, schedule
	defer func() {
		config.AppConfig = old
		cloudEnabled = enabled
		schedule = original
		pause.service = provider{}
		pause.until = time.Time{}
		pause.reason = ""
	}()
	t.Setenv("HAWKEYE_AI_MODE", "cloud")
	config.AppConfig = models.Config{AIEndpoint: "https://example.invalid", AIModel: "fixture", AIKey: config.DefaultKey}
	if err := ConfigureAlerts(true); err != nil {
		t.Fatal(err)
	}
	if _, r := currentProvider(); r != "disabled" {
		t.Fatal("dev could send images")
	}
	if err := ConfigureAlerts(false); err != nil {
		t.Fatal(err)
	}
	if _, r := currentProvider(); r != "not_configured" {
		t.Fatal("placeholder key")
	}
	config.AppConfig.AIKey = "test-only"
	p, r := currentProvider()
	if r != "" {
		t.Fatal(r)
	}
	coolDown(p, "auth")
	if _, r := currentProvider(); r != "auth" {
		t.Fatal("auth cooldown")
	}
	config.AppConfig.AIKey = "changed"
	p, r = currentProvider()
	if r != "" {
		t.Fatal("credential change ignored")
	}
	coolDown(p, "rate_limit")
	if _, r := currentProvider(); r != "rate_limit" {
		t.Fatal("missing backoff")
	}
	pause.until = time.Now().Add(-time.Second)
	if _, r := currentProvider(); r != "" {
		t.Fatal("expired cooldown")
	}
	config.AppConfig.AIEndpoint = "http://example.invalid"
	if _, r := currentProvider(); r != "invalid_endpoint" {
		t.Fatal("plaintext transport")
	}
	t.Setenv("HAWKEYE_AI_MODE", "")
	if err := ConfigureAlerts(false); err != nil || cloudEnabled {
		t.Fatal("default cloud mode must be off")
	}
}
func TestRuleBroadcast(t *testing.T) {
	ch := make(chan string, 4)
	old := stream.AlertBroker
	stream.AlertBroker = &stream.SSEBroker{Clients: map[chan string]bool{ch: true}}
	defer func() { stream.AlertBroker = old }()
	for _, status := range []string{"clear", "review", "unarmed", "alert"} {
		publishAlert(1, "camera", "photo.jpg", time.Now(), rules.Decision{Status: status}, true)
	}
	if len(ch) != 1 {
		t.Fatalf("expected one alert, got %d", len(ch))
	}
}
func TestProviderWithLocalTLS(t *testing.T) {
	calls := 0
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.Header.Get("Authorization") != "Bearer fixture" {
			t.Error("wrong token")
		}
		if r.URL.Path == "/denied" {
			w.WriteHeader(401)
			return
		}
		w.Write([]byte(`{"choices":[{"message":{"content":"未发现烟火"}}]}`))
	}))
	defer srv.Close()
	prev := http.DefaultTransport
	http.DefaultTransport = srv.Client().Transport
	defer func() { http.DefaultTransport = prev }()
	p := provider{srv.URL, "fixture", "mock"}
	if r := p.describe([]byte("sample")); r.Text != "未发现烟火" || r.Failure != "" {
		t.Fatal(r)
	}
	p.endpoint += "/denied"
	if r := p.describe(nil); r.Failure != "auth" || calls != 2 {
		t.Fatal(r)
	}
}
