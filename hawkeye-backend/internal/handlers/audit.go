package handlers

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"strings"
)

type auditKey struct{}
type auditEntry struct{ actor, resource string }

// Use a stable pseudonym. Never interpolate URLs, account names, credential
// values, payloads, raw file paths or response bodies into the audit stream.
func auditName(kind, value string) string { return fmt.Sprintf("%s:%x", kind, digest(value)[:12]) }

func actor(r *http.Request, kind, value string) {
	if a, ok := r.Context().Value(auditKey{}).(*auditEntry); ok {
		a.actor = auditName(kind, value)
	}
}
func resource(r *http.Request, kind, value string) { resourceContext(r.Context(), kind, value) }
func resourceContext(ctx context.Context, kind, value string) {
	if ctx == nil {
		return
	}
	if a, ok := ctx.Value(auditKey{}).(*auditEntry); ok {
		a.resource = auditName(kind, value)
	}
}

type auditResponse struct {
	http.ResponseWriter
	status int
}

func (w *auditResponse) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w *auditResponse) WriteHeader(status int) {
	if w.status == 0 {
		w.status = status
	}
	w.ResponseWriter.WriteHeader(status)
}
func (w *auditResponse) Write(data []byte) (int, error) {
	if w.status == 0 {
		w.status = 200
	}
	return w.ResponseWriter.Write(data)
}

// AuditHTTP uses the existing server log sink, which is independent of event
// deletion and stays available when the business database is offline.
func AuditHTTP(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		p := r.URL.Path
		entry := &auditEntry{"anonymous", "-"}
		switch {
		case strings.HasPrefix(p, "/uploads/"):
			entry.resource = auditName("file", p)
			p = "/uploads"
		case strings.HasPrefix(p, "/vision/") || p == "/health" || p == "/":
			next.ServeHTTP(w, r)
			return
		default:
			switch p {
			case "/rules", "/api/rules", "/clips", "/api/clips", "/verification", "/api/verification", "/login", "/logout", "/app", "/camera", "/manage", "/upload", "/api/preview", "/api/heartbeat", "/api/stream", "/api/events/subscribe", "/api/events", "/api/events/history", "/api/events/update", "/api/queue", "/api/devices", "/api/session", "/api/access/devices", "/api/access/users", "/delete", "/delete_device", "/analyze", "/settings", "/api/upload_avatar", "/api/update_profile", "/pairing", "/beat", "/pair", "/identity":
			default:
				p = "other"
			}
			if id := r.URL.Query().Get("id"); id != "" {
				entry.resource = auditName("record", id)
			}
			if id := r.URL.Query().Get("device_id"); id != "" {
				entry.resource = auditName("device", id)
			}
		}
		rw := &auditResponse{ResponseWriter: w}
		next.ServeHTTP(rw, r.WithContext(context.WithValue(r.Context(), auditKey{}, entry)))
		if rw.status == 0 {
			rw.status = http.StatusOK
		}
		// High-frequency background polling is logged only on failure.
		if rw.status < 300 {
			switch p {
			case "/api/preview", "/api/heartbeat", "/api/session", "/api/events", "/api/queue", "/api/devices", "/beat":
				return
			}
		}
		method := r.Method
		if method != "GET" && method != "POST" && method != "HEAD" {
			method = "other"
		}
		log.Printf("audit actor=%s resource=%s action=%s:%s status=%d", entry.actor, entry.resource, method, p, rw.status)
	})
}
