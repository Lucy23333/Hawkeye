package handlers

import (
	"bytes"
	"encoding/json"
	"fmt"
	"hawkeye/internal/rules"
	"hawkeye/internal/stream"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// Only changed during startup, before any workers and listeners start.
var schedule rules.Schedule
var policies map[string]*rules.Policy
var cloudEnabled bool

func ConfigureAlerts(development bool) error {
	var err error
	schedule, err = rules.ParseSchedule(os.Getenv("HAWKEYE_ARMED_HOURS"))
	if err != nil {
		return err
	}
	policies, err = rules.ParsePolicies(os.Getenv("HAWKEYE_RULES_JSON"))
	if err != nil {
		return err
	}
	cloudEnabled = false
	if development {
		return nil
	}
	switch strings.TrimSpace(os.Getenv("HAWKEYE_AI_MODE")) {
	case "", "off":
	case "cloud":
		cloudEnabled = true
	default:
		return fmt.Errorf("HAWKEYE_AI_MODE must be off or cloud")
	}
	return nil
}

// Called once after the event and its rule decision have been committed.
// Analysis completion and manual retries never invoke the notification path.
func publishAlert(id int64, device, filename string, at time.Time, d rules.Decision, development bool) {
	if !d.Notify() {
		return
	}
	data, _ := json.Marshal(map[string]any{
		"type": "ALERT", "event_id": id, "incident_id": d.Incident, "risk_level": d.Risk, "device_id": device, "time": at.Format("15:04:05"),
		"content": d.Reason, "image": "/uploads/" + filename, "keyword": "person", "rule": d,
	})
	stream.AlertBroker.Broadcast(string(data))
}

func sendRuleNotice(hook string, id int64, device string, at time.Time, reason string) string {
	u, err := url.Parse(hook)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil {
		return "invalid_endpoint"
	}
	body, _ := json.Marshal(map[string]any{"msgtype": "markdown", "markdown": map[string]string{
		"title": "鹰眼人员预警", "text": fmt.Sprintf("### 鹰眼人员预警 #%d\n\n设备 %s · %s\n\n%s", id, device, at.Format("2006-01-02 15:04:05"), reason),
	}})
	client := http.Client{Timeout: 8 * time.Second, CheckRedirect: rejectRedirect}
	resp, err := client.Post(hook, "application/json", bytes.NewReader(body))
	if err != nil {
		return "network"
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == 429:
		return "rate_limit"
	case resp.StatusCode >= 500:
		return "upstream"
	case resp.StatusCode/100 != 2:
		return "request_rejected"
	}
	var receipt struct{ Code *int }
	var result map[string]json.RawMessage
	if json.NewDecoder(io.LimitReader(resp.Body, 65536)).Decode(&result) != nil || json.Unmarshal(result["errcode"], &receipt.Code) != nil || receipt.Code == nil {
		return "invalid_response"
	}
	if *receipt.Code != 0 {
		return "request_rejected"
	}
	return ""
}

// Render only the current device's opt-in behavior rules. Paired clients
// use their server-bound ID, regardless of any camera query parameters.
func renderCamera(w http.ResponseWriter, id, mobile string) {
	data := struct{ Mobile, Behavior string }{Mobile: mobile}
	if p := policies[id]; p != nil {
		var active []rules.Rule
		for _, r := range p.Rules {
			if r.Behavior != "" {
				active = append(active, r)
			}
		}
		if len(active) > 0 {
			raw, _ := json.Marshal(map[string]any{
				"version": p.Version(schedule.Window()), "rules": active,
				"calibration": p.Calibration, "behavior_frame": p.BehaviorFrame,
			})
			data.Behavior = string(raw)
		}
	}
	renderTemplate(w, "camera.html", data)
}
