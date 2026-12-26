// Command gateway is a browser-only origin for the dedicated tunnel container.
// Bind only its loopback. Never publish its port or attach it to MySQL.
package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path"
	"strings"
	"sync"
	"syscall"
	"time"
)

func main() {
	host := os.Getenv("HAWKEYE_PUBLIC_HOST")
	if host == "" || strings.ContainsAny(host, "/: \t\n") {
		log.Fatal("set the public hostname")
	}
	endpoint, _ := url.Parse("http://app:8080")
	srv := http.Server{Addr: "127.0.0.1:8080", Handler: gateway(host, endpoint), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 25 * time.Second, IdleTimeout: 65 * time.Second, MaxHeaderBytes: 32768}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	exits := make(chan error, 2)
	go func() { exits <- srv.ListenAndServe() }()
	// Run the connector and origin together so they share only the container loopback.
	connector := exec.CommandContext(ctx, "/opt/cloudflared", "tunnel", "--no-autoupdate", "--protocol", "http2", "run", "--token-file", "/run/connector")
	connector.Stderr = os.Stderr
	go func() { exits <- connector.Run() }()
	select {
	case err := <-exits:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("origin or tunnel stopped: %v", err)
		}
	case <-ctx.Done():
	}
	stop()
	srv.Close()
}

func gateway(host string, upstream *url.URL) http.Handler {
	proxy := &httputil.ReverseProxy{
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(upstream)
			p.Out.Header.Del("X-Device-Key")
			p.Out.Header.Del("Authorization")
			p.Out.Header.Del("CF-Connecting-IP")
		},
		ModifyResponse: func(r *http.Response) error {
			r.Header.Set("Cache-Control", "private, no-store")
			r.Header.Set("CDN-Cache-Control", "no-store")
			r.Header.Set("Referrer-Policy", "no-referrer")
			r.Header.Set("X-Content-Type-Options", "nosniff")
			r.Header.Set("X-Frame-Options", "SAMEORIGIN")
			r.Header.Set("Permissions-Policy", "camera=(self), microphone=(), geolocation=()")
			if r.Header.Get("Content-Security-Policy") == "" {
				r.Header.Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'self'; object-src 'none'")
			}
			cookies := r.Cookies()
			r.Header.Del("Set-Cookie")
			for _, c := range cookies {
				c.Secure = true
				if c.Name == "session" {
					c.HttpOnly = true
				}
				r.Header.Add("Set-Cookie", c.String())
			}
			return nil
		},
	}
	var mu sync.Mutex
	// A modest global budget for this single-operator instance, independent of client headers.
	var attempts int
	var reset time.Time
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if !strings.EqualFold(r.Host, host) {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("X-Forwarded-Proto") != "https" {
			if r.Method == "GET" || r.Method == "HEAD" {
				http.Redirect(w, r, "https://"+host+"/login", 308)
			} else {
				http.Error(w, "HTTPS required", 403)
			}
			return
		}
		p := r.URL.Path
		if path.Clean(p) != p || r.URL.RawPath != "" || r.Header.Get("Upgrade") != "" {
			http.NotFound(w, r)
			return
		}
		switch r.Method {
		case "GET", "HEAD":
			switch p {
			case "/":
				http.Redirect(w, r, "/app", 302)
				return
			case "/app", "/login", "/api/session", "/manage", "/camera", "/api/queue", "/api/devices", "/api/events", "/api/events/subscribe", "/api/events/history", "/api/stream":
			default:
				if !strings.HasPrefix(p, "/vision/") && !strings.HasPrefix(p, "/uploads/") {
					http.NotFound(w, r)
					return
				}
			}
		case "POST":
			if r.Header.Get("Origin") != "https://"+host {
				http.Error(w, "origin", 403)
				return
			}
			var limit int64 = 8192
			switch p {
			case "/login":
				mu.Lock()
				if time.Now().After(reset) {
					reset = time.Now().Add(time.Minute)
					attempts = 0
				}
				attempts++
				blocked := attempts > 12
				mu.Unlock()
				if blocked {
					w.Header().Set("Retry-After", "60")
					http.Error(w, "slow down", 429)
					return
				}
			case "/api/events/update", "/delete", "/api/heartbeat", "/logout":
			case "/upload", "/api/preview":
				limit = 12 << 20
			default:
				http.NotFound(w, r)
				return
			}
			r.Body = http.MaxBytesReader(w, r.Body, limit)
		default:
			http.Error(w, "method", 405)
			return
		}
		if p != "/login" {
			if c, err := r.Cookie("session"); err != nil || c.Value == "" {
				if p == "/app" || p == "/manage" || p == "/camera" {
					http.Redirect(w, r, "/login", 302)
				} else {
					http.Error(w, "login required", 401)
				}
				return
			}
		}
		proxy.ServeHTTP(w, r)
	})
}
