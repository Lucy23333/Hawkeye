package main

import (
	"fmt"
	"image/jpeg"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

type transport func(*http.Request) (*http.Response, error)

func (f transport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestPreviewDemo(t *testing.T) {
	original := client.Transport
	defer func() { client.Transport = original }()
	frames := 0
	var elapsed time.Duration
	client.Transport = transport(func(req *http.Request) (*http.Response, error) {
		if req.Method != "POST" || req.URL.String() != "http://127.0.0.1:18080/api/preview" || req.FormValue("device_id") != "FEED-DEMO" || req.Header.Get("X-Device-Key") != "local-replay-only" {
			t.Fatal("unexpected preview destination")
		}
		image, _, err := req.FormFile("image")
		if err != nil {
			t.Fatal(err)
		}
		defer image.Close()
		scene, err := jpeg.Decode(image)
		if err != nil {
			t.Fatal(err)
		}
		_, g, b, _ := scene.At(0, 0).RGBA()
		if frames < 12 && b <= g || frames >= 12 && g <= b {
			t.Fatal("wrong scene")
		}
		if frames == 12 && elapsed != 30*time.Second {
			t.Fatal("wrong outage interval")
		}
		frames++
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(""))}, nil
	})
	if !demo(func(d time.Duration) { elapsed += d }) || frames != 24 || elapsed != 42*time.Second {
		t.Fatal(frames, elapsed)
	}
	client.Transport = transport(func(*http.Request) (*http.Response, error) { return nil, fmt.Errorf("offline") })
	if demo(func(d time.Duration) { t.Fatal("unexpected retry") }) {
		t.Fatal("accepted failed upload")
	}
}
