package handlers

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestCameraAuthorization(t *testing.T) {
	sessionMu.Lock()
	sessions["camera-test"] = sessionInfo{CSRF: "camera-test-token", Expires: time.Now().Add(time.Minute)}
	sessionMu.Unlock()
	defer func() { sessionMu.Lock(); delete(sessions, "camera-test"); sessionMu.Unlock() }()
	for _, path := range []string{"/api/preview", "/upload"} {
		for _, tc := range []struct {
			session bool
			csrf    string
			want    int
		}{
			{false, "", 401}, {true, "", 403}, {true, "invalid", 403}, {true, "camera-test-token", 413},
		} {
			req := httptest.NewRequest("POST", path, nil)
			if tc.session {
				req.AddCookie(&http.Cookie{Name: sessionCookieName, Value: "camera-test"})
			}
			req.Header.Set("X-CSRF-Token", tc.csrf)
			w := httptest.NewRecorder()
			// Authorized empty bodies reach multipart parsing before the database.
			UploadHandler(w, req)
			if w.Code != tc.want {
				t.Errorf("%s got %d want %d", path, w.Code, tc.want)
			}
		}
	}
}

func TestEvidenceRequiresLogin(t *testing.T) {
	for _, path := range []string{"/uploads/photo.jpg", "/uploads/avatars/a.png"} {
		w := httptest.NewRecorder()
		AuthMiddleware(EvidenceHandler)(w, httptest.NewRequest("GET", path, nil))
		if w.Code != http.StatusFound || w.Header().Get("Location") != "/login" {
			t.Fatal(w.Code)
		}
	}
}

func TestPreviewBudgetIndependent(t *testing.T) {
	oldPreview, oldUpload := previewLimiter, uploadLimiter
	defer func() { previewLimiter, uploadLimiter = oldPreview, oldUpload }()
	previewLimiter, uploadLimiter = newRateLimiter(360, time.Minute), newRateLimiter(60, time.Minute)
	const addr = "192.0.2.15:4501"
	for i := 0; i < 361; i++ {
		req := httptest.NewRequest("POST", "/api/preview", nil)
		req.Header.Set("X-Forwarded-For", "untrusted")
		req.RemoteAddr = addr
		if getClientIP(req) != "192.0.2.15" {
			t.Fatal("unexpected rate-limit identity")
		}
		if previewLimiter.Allow(getClientIP(req)) != (i < 360) {
			t.Fatal(i)
		}
	}
	if !uploadLimiter.Allow("192.0.2.15") {
		t.Fatal("preview consumed capture budget")
	}
}
