package handlers

import (
	"bytes"
	"encoding/json"
	"fmt"
	"hawkeye/internal/config"
	"hawkeye/internal/rules"
	"hawkeye/internal/stream"
	"log"
	"net/http"
	"os"
	"strings"
	"time"
)

// Only changed during startup, before any workers and listeners start.
var schedule rules.Schedule
var cloudEnabled bool

func ConfigureAlerts(development bool) error {
	var err error
	schedule, err = rules.ParseSchedule(os.Getenv("HAWKEYE_ARMED_HOURS"))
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
	if d.Status != "alert" {
		return
	}
	data, _ := json.Marshal(map[string]any{
		"type": "ALERT", "event_id": id, "device_id": device, "time": at.Format("15:04:05"),
		"content": d.Reason, "image": "/uploads/" + filename, "keyword": "person", "rule": d,
	})
	stream.AlertBroker.Broadcast(string(data))
	if development {
		return
	}
	config.ConfigMu.RLock()
	hook := config.AppConfig.DingWebhook
	config.ConfigMu.RUnlock()
	if hook != "" {
		go sendRuleNotice(hook, id, device, at, d.Reason)
	}
}

func sendRuleNotice(hook string, id int64, device string, at time.Time, reason string) {
	body, _ := json.Marshal(map[string]any{"msgtype": "markdown", "markdown": map[string]string{
		"title": "鹰眼人员预警", "text": fmt.Sprintf("### 鹰眼人员预警 #%d\n\n设备 %s · %s\n\n%s", id, device, at.Format("2006-01-02 15:04:05"), reason),
	}})
	client := http.Client{Timeout: 8 * time.Second, CheckRedirect: rejectRedirect}
	resp, err := client.Post(hook, "application/json", bytes.NewReader(body))
	if err != nil {
		log.Printf("event %d: notification transport failed", id)
		return
	}
	defer resp.Body.Close()
	var receipt struct {
		Code *int `json:"errcode"`
	}
	if resp.StatusCode/100 != 2 || json.NewDecoder(resp.Body).Decode(&receipt) != nil || receipt.Code == nil || *receipt.Code != 0 {
		log.Printf("event %d: notification unconfirmed", id)
	}
}
