// Command relay samples one local MJPEG feed for the Hawkeye preview channel.
// Neither the source nor the destination can be selected by a web request.
package main

import (
	"bytes"
	"context"
	"errors"
	"image/jpeg"
	"io"
	"log"
	"mime"
	"mime/multipart"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"syscall"
	"time"
)

const maxFrame = 900 << 10

var errDenied = errors.New("access denied")
var errStream = errors.New("stream interrupted")
var errLimited = errors.New("preview rate limit")
var devicePattern = regexp.MustCompile("^FEED-[A-Z0-9_-]{1,45}$")

type relay struct {
	source, target, id, key string
	client                  *http.Client
	idle                    time.Duration
}

func localURL(raw string, target bool) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || !net.ParseIP(u.Hostname()).IsLoopback() {
		return false
	}
	port, err := strconv.Atoi(u.Port())
	return err == nil && port > 0 && port <= 65535 && (!target || u.Path == "")
}

func newRelay(source, target, id, key string) (*relay, error) {
	if !localURL(source, false) || !localURL(target, true) || !devicePattern.MatchString(id) || key == "" {
		return nil, errors.New("invalid relay configuration")
	}
	return &relay{source: source, target: target + "/api/preview", id: id, key: key, idle: 5 * time.Second,
		client: &http.Client{Transport: &http.Transport{
			DialContext:           (&net.Dialer{Timeout: 3 * time.Second}).DialContext,
			ResponseHeaderTimeout: 4 * time.Second, MaxResponseHeaderBytes: 16 << 10, DisableCompression: true,
		}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}, nil
}

func (r *relay) send(ctx context.Context, frame []byte) error {
	var b bytes.Buffer
	form := multipart.NewWriter(&b)
	if err := form.WriteField("device_id", r.id); err != nil {
		return err
	}
	f, err := form.CreateFormFile("image", "preview.jpg")
	if err != nil {
		return err
	}
	if _, err = f.Write(frame); err != nil {
		return err
	}
	if err = form.Close(); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "POST", r.target, &b)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", form.FormDataContentType())
	req.Header.Set("X-Device-Key", r.key)
	res, err := r.client.Do(req)
	if err != nil {
		return errStream
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case 200:
		return nil
	case 401, 403:
		return errDenied
	case 429:
		return errLimited
	default:
		return errStream
	}
}

func validJPEG(data []byte) bool {
	if len(data) < 512 || len(data) > maxFrame {
		return false
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width > 4096 || cfg.Height > 4096 || cfg.Width*cfg.Height > 4096*2160 {
		return false
	}
	_, err = jpeg.Decode(bytes.NewReader(data))
	return err == nil
}

// A deadline covers the complete next part, including a stalled boundary or
// a peer trickling bytes. Nothing is queued for upload after a disconnect.
func (r *relay) session(parent context.Context, accepted func()) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", r.source, nil)
	if err != nil {
		return errStream
	}
	res, err := r.client.Do(req)
	if err != nil {
		return errStream
	}
	defer res.Body.Close()
	if res.StatusCode == 401 || res.StatusCode == 403 {
		return errDenied
	}
	kind, p, err := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if res.StatusCode != 200 || err != nil || kind != "multipart/x-mixed-replace" || p["boundary"] == "" || len(p["boundary"]) > 70 {
		return errStream
	}
	reader := multipart.NewReader(res.Body, p["boundary"])
	var next time.Time
	for {
		deadline := time.AfterFunc(r.idle, cancel)
		part, err := reader.NextRawPart()
		if err != nil {
			deadline.Stop()
			return errStream
		}
		data, err := io.ReadAll(io.LimitReader(part, maxFrame+1))
		if !deadline.Stop() || err != nil || len(data) > maxFrame || ctx.Err() != nil {
			return errStream
		}
		if time.Now().Before(next) {
			continue
		}
		if !validJPEG(data) {
			return errStream
		}
		next = time.Now().Add(time.Second)
		if err = r.send(ctx, data); err != nil {
			return err
		}
		accepted()
	}
}

func retryDelay(failures int) time.Duration {
	if failures >= 5 {
		return 30 * time.Second
	}
	return time.Second << failures
}

func (r *relay) run(ctx context.Context) error {
	defer r.client.CloseIdleConnections()
	for failures := 0; ctx.Err() == nil; {
		count := 0
		err := r.session(ctx, func() {
			count++
			if count == 1 {
				log.Print("preview accepted")
			}
			if count >= 3 {
				failures = 0
			}
		})
		if ctx.Err() != nil {
			break
		}
		if err == errDenied {
			return err
		}
		delay := retryDelay(failures)
		if err == errLimited {
			delay = time.Minute
		}
		log.Printf("preview interrupted, retry in %s", delay)
		failures++
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil
		case <-timer.C:
		}
	}
	return nil
}

func main() {
	r, err := newRelay(os.Getenv("HAWKEYE_MJPEG_URL"), os.Getenv("HAWKEYE_RELAY_TARGET"), os.Getenv("HAWKEYE_RELAY_ID"), os.Getenv("HAWKEYE_RELAY_KEY"))
	if err != nil {
		log.Fatal("check HAWKEYE_MJPEG_URL, HAWKEYE_RELAY_TARGET, HAWKEYE_RELAY_ID and HAWKEYE_RELAY_KEY")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if r.run(ctx) != nil {
		log.Fatal("access denied; check source, device key and device status")
	}
}
