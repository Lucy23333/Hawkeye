// Package rules evaluates trusted capture metadata without calling a model.
package rules

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"
)

type Schedule struct {
	start, end int
	label      string
}

func ParseSchedule(value string) (Schedule, error) {
	value = strings.TrimSpace(value)
	if value == "" || value == "always" {
		return Schedule{label: "always"}, nil
	}
	if value == "off" {
		return Schedule{label: "off"}, nil
	}
	split := strings.Split(value, "-")
	if len(split) == 2 && len(value) == 11 {
		a, e1 := time.Parse("15:04", split[0])
		b, e2 := time.Parse("15:04", split[1])
		if e1 == nil && e2 == nil && a != b {
			return Schedule{a.Hour()*60 + a.Minute(), b.Hour()*60 + b.Minute(), value}, nil
		}
	}
	return Schedule{}, fmt.Errorf("HAWKEYE_ARMED_HOURS must be always, off or HH:MM-HH:MM with distinct endpoints")
}

func (s Schedule) Armed(now time.Time) bool {
	if s.label == "off" {
		return false
	}
	if s.start == s.end {
		return true
	}
	m := now.Hour()*60 + now.Minute()
	if s.start > s.end {
		return m >= s.start || m < s.end
	}
	return m >= s.start && m < s.end
}

type Decision struct {
	Schema       int           `json:"schema_version,omitempty"`
	Observation  *Observation  `json:"observation,omitempty"`
	Policy       *Policy       `json:"policy,omitempty"`
	Version      string        `json:"rule_version,omitempty"`
	Risk         string        `json:"risk_level,omitempty"`
	Hits         []Hit         `json:"hits,omitempty"`
	Incident     int64         `json:"incident_id,omitempty"`
	Notification *Notification `json:"notification,omitempty"`

	CapturedMS     int64  `json:"captured_ms,omitempty"`
	ReceivedMS     int64  `json:"received_ms,omitempty"`
	DecidedMS      int64  `json:"decided_ms,omitempty"`
	TimeBasis      string `json:"time_basis,omitempty"`
	ClockStatus    string `json:"clock_status,omitempty"`
	WindowMismatch string `json:"window_mismatch,omitempty"`
	Delayed        bool   `json:"delayed,omitempty"`
	ClockSkew      bool   `json:"clock_skew,omitempty"`

	Source     string `json:"source"`
	People     *int   `json:"people"`
	Window     string `json:"window"`
	Status     string `json:"status"`
	Reason     string `json:"reason"`
	Simulation string `json:"simulation,omitempty"`
}

// Missing metadata is unknown, not proof that the scene is empty.
func (s Schedule) Decide(now time.Time, source, count, replay string) (Decision, error) {
	d := Decision{Source: source, Window: s.label, Status: "review", Reason: "未提供检测结果，待人工复核"}
	if replay != "" {
		var r struct {
			Boxes [][]int `json:"boxes"`
		}
		if json.Unmarshal([]byte(replay), &r) != nil || len(r.Boxes) > 4 {
			return d, fmt.Errorf("invalid replay")
		}
		for _, b := range r.Boxes {
			if len(b) != 4 || b[0] < 0 || b[1] < 0 || b[2] <= b[0] || b[3] <= b[1] || b[2] > 4096 || b[3] > 4096 {
				return d, fmt.Errorf("invalid box")
			}
		}
		d.Source = "replay"
		n := len(r.Boxes)
		d.People = &n
	} else {
		switch source {
		case "manual":
			d.Reason = "手动抓拍，待人工复核"
			return d, nil
		case "":
			d.Source = "legacy"
			return d, nil
		case "detector":
			n, err := strconv.Atoi(count)
			if err != nil || n < 0 || n > 10000 {
				return d, fmt.Errorf("invalid person_count")
			}
			d.People = &n
		default:
			return d, fmt.Errorf("unknown capture_source")
		}
	}
	switch {
	case *d.People == 0:
		d.Status = "clear"
		d.Reason = "本帧无人员检测框"
	case !s.Armed(now):
		d.Status = "unarmed"
		d.Reason = "不在布防时段"
	default:
		d.Status = "alert"
		d.Reason = fmt.Sprintf("布防时段检测到 %d 人", *d.People)
	}
	return d, nil
}

func (s Schedule) Window() string { return s.label }
