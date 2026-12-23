package handlers

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"hawkeye/internal/analysis"
	"hawkeye/internal/config"
	"hawkeye/internal/database"
	"hawkeye/internal/storage"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

type provider struct{ endpoint, key, model string }

var pause struct {
	sync.Mutex
	service provider
	reason  string
	until   time.Time
}

func currentProvider() (provider, string) {
	if !cloudEnabled {
		return provider{}, "disabled"
	}
	config.ConfigMu.RLock()
	cfg := config.AppConfig
	config.ConfigMu.RUnlock()
	p := provider{strings.TrimSpace(cfg.AIEndpoint), strings.TrimSpace(cfg.AIKey), strings.TrimSpace(cfg.AIModel)}
	if p.key == "" || p.key == config.DefaultKey || p.model == "" || p.endpoint == "" {
		return p, "not_configured"
	}
	u, err := url.Parse(p.endpoint)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil {
		return p, "invalid_endpoint"
	}
	pause.Lock()
	defer pause.Unlock()
	if pause.service == p && time.Now().Before(pause.until) {
		return p, pause.reason
	}
	return p, ""
}

func coolDown(p provider, reason string) {
	var delay time.Duration
	switch reason {
	case "auth", "model_or_endpoint":
		delay = 15 * time.Minute
	case "rate_limit", "network", "timeout", "upstream":
		delay = time.Minute
	default:
		return
	}
	pause.Lock()
	defer pause.Unlock()
	pause.service = p
	pause.reason = reason
	pause.until = time.Now().Add(delay)
}

func rejectRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

func (p provider) describe(img []byte) analysis.Result {
	uri := "data:" + http.DetectContentType(img) + ";base64," + base64.StdEncoding.EncodeToString(img)
	body, _ := json.Marshal(map[string]any{"model": p.model, "max_tokens": 300, "stream": false, "messages": []any{
		map[string]any{"role": "user", "content": []any{
			map[string]string{"type": "text", "text": "简短描述可见事实及不确定性。不要推断人员身份或停留时长。"},
			map[string]any{"type": "image_url", "image_url": map[string]string{"url": uri}},
		}},
	}})
	req, err := http.NewRequest(http.MethodPost, p.endpoint, bytes.NewReader(body))
	if err != nil {
		return analysis.Result{Failure: "invalid_endpoint"}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+p.key)
	client := http.Client{Timeout: 20 * time.Second, CheckRedirect: rejectRedirect}
	resp, err := client.Do(req)
	if err != nil {
		return analysis.Classify(0, nil, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return analysis.Classify(resp.StatusCode, nil, nil)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return analysis.Classify(resp.StatusCode, data, err)
}

func performAnalysis(filename string) {
	p, reason := currentProvider()
	if reason != "" {
		if _, err := database.DB.Exec("UPDATE events SET analysis_status='skipped',analysis_error=? WHERE filename=?", reason, filename); err != nil {
			log.Println("could not save skipped analysis")
		}
		return
	}
	recordAnalysisProcessing(filename)
	img, err := storage.ReadImage(filename)
	if err != nil {
		recordAnalysisFailure(filename, "image_unavailable")
		return
	}
	result := p.describe(img)
	if result.Failure != "" {
		coolDown(p, result.Failure)
		recordAnalysisFailure(filename, result.Failure)
		return
	}
	if _, err = database.DB.Exec("UPDATE events SET ai_analysis=?, analysis_status='done',analysis_error='' WHERE filename=?", result.Text, filename); err != nil {
		log.Println("analysis update failed")
		return
	}
	jobStats.Lock()
	jobStats.Processed++
	jobStats.Unlock()
}
