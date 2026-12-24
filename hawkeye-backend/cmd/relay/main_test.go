package main

import (
	"bytes"
	"context"
	"image"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestConfig(t *testing.T) {
	for _, bad := range []string{"http://localhost:8000", "http://10.0.0.1:80", "http://127.0.0.1", "http://x@127.0.0.1:80", "http://127.0.0.1:80/?secret", "file:///tmp/x"} {
		if localURL(bad, false) {
			t.Error(bad)
		}
	}
	if !localURL("http://[::1]:8080/video", false) || localURL("http://127.0.0.1:8080/video", true) {
		t.Fatal("endpoint role")
	}
	for i, want := range []int{1, 2, 4, 8, 16, 30, 30} {
		if retryDelay(i) != time.Duration(want)*time.Second {
			t.Fatal(i)
		}
	}
}
func TestStall(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "multipart/x-mixed-replace; boundary=x")
		w.Write([]byte("--x\r\nContent-Type: image/jpeg\r\n\r\npartial"))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer server.Close()
	r, err := newRelay(server.URL, server.URL, "FEED-LAB", "temporary")
	if err != nil {
		t.Fatal(err)
	}
	r.idle = 100 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if r.session(ctx, func() { t.Error("invalid frame accepted") }) != errStream || ctx.Err() != nil {
		t.Fatal("deadline")
	}
}
func TestFrameAndDelivery(t *testing.T) {
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 64, 64)), nil); err != nil {
		t.Fatal(err)
	}
	if !validJPEG(buf.Bytes()) || validJPEG(buf.Bytes()[:512]) || validJPEG(make([]byte, maxFrame+1)) {
		t.Fatal("frame checks")
	}
	for status, want := range map[int]error{401: errDenied, 403: errDenied, 429: errLimited, 307: errStream, 503: errStream, 200: nil} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			if req.URL.Path != "/api/preview" || req.Header.Get("X-Device-Key") != "temporary" || req.FormValue("device_id") != "FEED-LAB" {
				t.Error("request mismatch")
			}
			w.Header().Set("Location", "/other")
			w.WriteHeader(status)
		}))
		r, err := newRelay(server.URL, server.URL, "FEED-LAB", "temporary")
		if err != nil {
			t.Fatal(err)
		}
		got := r.send(context.Background(), buf.Bytes())
		server.Close()
		if got != want {
			t.Fatal(status, got)
		}
	}
}
