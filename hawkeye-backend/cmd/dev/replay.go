package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"hawkeye/internal/analysis"
	"hawkeye/internal/models"
	"hawkeye/internal/rules"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"io"
	"math"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

type frame struct {
	MS    int     `json:"ms"`
	Image string  `json:"image,omitempty"`
	Boxes [][]int `json:"boxes"`
}
type scenario struct {
	Device string  `json:"device"`
	Frames []frame `json:"frames"`
}

func loadScenario(path string) (scenario, error) {
	var s scenario
	var data []byte
	var err error
	if path == "" {
		data, err = assets.ReadFile("example.json")
	} else {
		data, err = os.ReadFile(path)
	}
	if err != nil {
		return s, err
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if err = d.Decode(&s); err != nil {
		return s, err
	}
	if d.Decode(new(any)) != io.EOF || !regexp.MustCompile("^[A-Za-z0-9_-]{1,50}$").MatchString(s.Device) || len(s.Frames) == 0 || len(s.Frames) > 50 {
		return s, fmt.Errorf("expected a device name and 1..50 frames")
	}
	prev := -1
	for i, f := range s.Frames {
		if f.MS <= prev || f.MS > 600000 || len(f.Boxes) > 4 {
			return s, fmt.Errorf("frame %d: require increasing ms (0..600000), at most four boxes", i)
		}
		prev = f.MS
		if _, err := render(filepath.Dir(path), f); err != nil {
			return s, fmt.Errorf("frame %d: %w", i, err)
		}
	}
	return s, nil
}

// Each sample is a known input, never a prediction from a live detector.
func render(dir string, f frame) ([]byte, error) {
	var src image.Image
	if f.Image != "" {
		if filepath.Base(f.Image) != f.Image || filepath.VolumeName(f.Image) != "" {
			return nil, fmt.Errorf("use a sibling JPEG filename")
		}
		p := filepath.Join(dir, f.Image)
		info, err := os.Lstat(p)
		if err != nil {
			return nil, err
		}
		if !info.Mode().IsRegular() || info.Size() > 8<<20 {
			return nil, fmt.Errorf("expected a regular JPEG up to 8 MiB")
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return nil, err
		}
		c, err := jpeg.DecodeConfig(bytes.NewReader(raw))
		if err != nil || c.Width > 4096 || c.Height > 4096 {
			return nil, fmt.Errorf("expected JPEG up to 4096 x 4096")
		}
		src, err = jpeg.Decode(bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
	} else {
		bg := image.NewRGBA(image.Rect(0, 0, 640, 360))
		paint(bg, bg.Bounds(), color.RGBA{17, 29, 42, 255})
		for x := 0; x < 640; x += 40 {
			paint(bg, image.Rect(x, 0, x+1, 360), color.RGBA{33, 51, 68, 255})
		}
		for y := 20; y < 360; y += 40 {
			paint(bg, image.Rect(0, y, 640, y+1), color.RGBA{33, 51, 68, 255})
		}
		paint(bg, image.Rect(245, 52, 433, 329), color.RGBA{26, 72, 75, 255})
		src = bg
	}
	im := image.NewRGBA(src.Bounds())
	draw.Draw(im, im.Bounds(), src, image.Point{}, draw.Src)
	for _, box := range f.Boxes {
		if len(box) != 4 || box[0] < 0 || box[1] < 0 || box[2] > im.Bounds().Dx() || box[3] > im.Bounds().Dy() || box[2]-box[0] < 4 || box[3]-box[1] < 4 || box[2] <= box[0] || box[3] <= box[1] {
			return nil, fmt.Errorf("invalid [left,top,right,bottom] box")
		}
		x, y, u, v := box[0], box[1], box[2], box[3]
		for _, r := range []image.Rectangle{image.Rect(x, y, u, y+2), image.Rect(x, v-2, u, v), image.Rect(x, y, x+2, v), image.Rect(u-2, y, u, v)} {
			paint(im, r, color.RGBA{255, 190, 65, 255})
		}
	}
	var b bytes.Buffer
	if err := jpeg.Encode(&b, im, &jpeg.Options{Quality: 85}); err != nil {
		return nil, err
	}
	if b.Len() > 9<<20 {
		return nil, fmt.Errorf("annotated JPEG exceeds 9 MiB")
	}
	return b.Bytes(), nil
}

func paint(im *image.RGBA, r image.Rectangle, c color.RGBA) {
	draw.Draw(im, r, image.NewUniform(c), image.Point{}, draw.Src)
}

func request(c *http.Client, method, path, typ string, body io.Reader) ([]byte, error) {
	req, err := http.NewRequest(method, endpoint+path, body)
	if err != nil {
		return nil, err
	}
	if typ != "" {
		req.Header.Set("Content-Type", typ)
	}
	if path == "/logout" {
		for _, cookie := range c.Jar.Cookies(req.URL) {
			if cookie.Name == "csrf" {
				req.Header.Set("X-CSRF-Token", cookie.Value)
			}
		}
	}
	if path == "/upload" {
		req.Header.Set("X-Device-Key", uploadKey)
	}
	resp, err := c.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK && !(path == "/logout" && resp.StatusCode == 204) {
		return nil, fmt.Errorf("%s returned %s", path, resp.Status)
	}
	return io.ReadAll(io.LimitReader(resp.Body, 11<<20))
}

func play(path string, speed float64, check bool, simulate string) error {
	jar, _ := cookiejar.New(nil)
	c := &http.Client{Timeout: 12 * time.Second, Jar: jar, Transport: &http.Transport{}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	defer c.CloseIdleConnections()
	data, err := request(c, "GET", "/health", "", nil)
	if err != nil {
		return err
	}
	var status map[string]string
	if json.Unmarshal(data, &status) != nil || status["mode"] != marker || status["ai"] != "disabled" || status["notifications"] != "disabled" || status["retention"] != "disabled" {
		return fmt.Errorf("refusing to replay outside isolated development mode")
	}
	if check {
		return nil
	}
	if speed != 0 && (math.IsNaN(speed) || speed < 0.1 || speed > 100) {
		return fmt.Errorf("speed must be 0 or 0.1..100")
	}
	state := "skipped"
	var expected analysis.Result
	if simulate != "" {
		var ok bool
		expected, ok = analysis.Simulate(simulate)
		if !ok {
			return fmt.Errorf("invalid simulation: %s", simulate)
		}
		state = "done"
		if expected.Failure != "" {
			state = "failed"
		}
	}
	hits := 0
	s, err := loadScenario(path)
	if err != nil {
		return err
	}
	credentials, _ := json.Marshal(map[string]string{"username": user, "password": password})
	if _, err = request(c, "POST", "/login", "application/json", bytes.NewReader(credentials)); err != nil {
		return err
	}
	defer request(c, "POST", "/logout", "", nil)
	start := time.Now()
	for i, f := range s.Frames {
		img, err := render(filepath.Dir(path), f)
		if err != nil {
			return err
		}
		var b bytes.Buffer
		m := multipart.NewWriter(&b)
		part, err := m.CreateFormFile("image", "frame.jpg")
		if err != nil {
			return err
		}
		if _, err = part.Write(img); err != nil {
			return err
		}
		meta, _ := json.Marshal(struct {
			MS    int     `json:"ms"`
			Boxes [][]int `json:"boxes"`
		}{f.MS, f.Boxes})
		if err = m.WriteField("device_id", s.Device); err != nil {
			return err
		}
		if err = m.WriteField("replay", string(meta)); err != nil {
			return err
		}
		if err = m.WriteField("simulate", simulate); err != nil {
			return err
		}
		if err = m.Close(); err != nil {
			return err
		}
		if speed > 0 {
			time.Sleep(time.Until(start.Add(time.Duration(float64(f.MS) * float64(time.Millisecond) / speed))))
		}
		data, err = request(c, "POST", "/upload", m.FormDataContentType(), &b)
		if err != nil {
			return fmt.Errorf("frame %d: %w", i, err)
		}
		var ack struct {
			Filename string
			ID       int
		}
		if json.Unmarshal(data, &ack) != nil || ack.ID <= 0 || ack.Filename == "" {
			return fmt.Errorf("missing receipt for frame %d", i)
		}
		data, err = request(c, "GET", "/api/events?q="+ack.Filename, "", nil)
		if err != nil {
			return err
		}
		var result models.APIResponse
		if json.Unmarshal(data, &result) != nil || len(result.Events) != 1 {
			return fmt.Errorf("event %d missing", ack.ID)
		}
		e := result.Events[0]
		if e.ID != ack.ID || e.Filename != ack.Filename || e.DeviceID != s.Device || e.AnalysisStatus != state || e.AnalysisError != expected.Failure || e.AIAnalysis != expected.Text || e.Tags != string(meta) {
			return fmt.Errorf("event %d mismatch", ack.ID)
		}
		var rule rules.Decision
		if json.Unmarshal(e.Rule, &rule) != nil || rule.Source != "replay" || rule.People == nil || *rule.People != len(f.Boxes) || rule.Simulation != simulate || rule.Reason == "" {
			return fmt.Errorf("invalid rule receipt for event %d", e.ID)
		}
		if rule.Window == "always" && (rule.Status == "alert") != (len(f.Boxes) > 0) {
			return fmt.Errorf("wrong alert decision for event %d", e.ID)
		}
		if rule.Status == "alert" {
			hits++
		}
		saved, err := request(c, "GET", "/uploads/"+e.Filename, "", nil)
		if err != nil {
			return err
		}
		if !bytes.Equal(saved, img) {
			return fmt.Errorf("image mismatch for event %d", e.ID)
		}
		fmt.Printf("%d ms  device=%s  boxes=%d  event=%d  rule=%s ai=%s %s verified\n", f.MS, s.Device, len(f.Boxes), ack.ID, rule.Status, e.AnalysisStatus, e.AnalysisError)
	}
	fmt.Printf("PASS %d/%d  alerts=%d  %s/\n", len(s.Frames), len(s.Frames), hits, endpoint)
	return nil
}
