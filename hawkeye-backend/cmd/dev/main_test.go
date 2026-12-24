package main

import (
	"bytes"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestBuiltInScenario(t *testing.T) {
	s, err := loadScenario("")
	if err != nil || len(s.Frames) != 5 || s.Frames[4].MS != 3000 {
		t.Fatalf("invalid fixture: %v", err)
	}
	a, err := render("", s.Frames[2])
	if err != nil {
		t.Fatal(err)
	}
	b, err := render("", s.Frames[2])
	if err != nil || !bytes.Equal(a, b) {
		t.Fatal("non-deterministic frame")
	}
	im, err := jpeg.Decode(bytes.NewReader(a))
	if err != nil || im.Bounds().Dx() != 640 {
		t.Fatal("invalid JPEG")
	}
}

func TestRejectMalformedScenarios(t *testing.T) {
	dir := t.TempDir()
	for _, frames := range []string{
		"[]", `[{"ms":-1}]`, `[{"ms":2},{"ms":1}]`, `[{"ms":1},{"ms":1}]`,
		`[{"ms":0,"boxes":[[0,0,800,400]]}]`, `[{"boxes":[[70,30,20,90]]}]`,
		`[{"image":"../outside.jpg"}]`, `[{"image":"missing.jpg"}]`, `[{"unknown":0}]`,
	} {
		path := filepath.Join(dir, "scenario.json")
		if err := os.WriteFile(path, []byte(`{"device":"T01","frames":`+frames+`}`), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := loadScenario(path); err == nil {
			t.Errorf("accepted %s", frames)
		}
	}
}

func TestDevelopmentBoundaries(t *testing.T) {
	h := routes(nil)
	for _, tc := range []struct {
		host, origin, path string
		want               int
	}{
		{address, "", "/", 200}, {"example.org", "", "/", 403}, {address, "https://example.org", "/upload", 403},
		{address, "", "/camera", 302}, {address, "", "/vision/camera.mjs", 200},
		{address, "", "/settings", 404}, {address, "", "/analyze", 404}, {address, "", "/delete", 302}, {address, "", "/manage", 302},
		{address, "", "/uploads/test.jpg", 302}, {address, "", "/api/events", 302}, {address, "", "/api/devices", 302},
	} {
		req := httptest.NewRequest(http.MethodGet, "http://"+tc.host+tc.path, nil)
		req.Header.Set("Origin", tc.origin)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != tc.want {
			t.Errorf("%s: got %d, want %d", tc.path, rec.Code, tc.want)
		}
	}
}
