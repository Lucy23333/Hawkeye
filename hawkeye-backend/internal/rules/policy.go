package rules

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
)

// The server owns thresholds, geometry, severity and notification decisions.
// Coordinates are image-relative after removal of detector padding.
type Policy struct {
	Device        string `json:"device_id"`
	Calibration   string `json:"calibration"`
	BehaviorFrame []int  `json:"behavior_frame,omitempty"`
	Base          string `json:"base_level,omitempty"`
	MergeSeconds  int    `json:"merge_seconds,omitempty"`
	Rules         []Rule `json:"rules"`
}

type Rule struct {
	Behavior  string    `json:"behavior,omitempty"`
	Hold      int64     `json:"hold_ms,omitempty"`
	ID        string    `json:"id"`
	Min       int       `json:"min_people"`
	Level     string    `json:"level"`
	Zone      []float64 `json:"zone,omitempty"`
	Line      []float64 `json:"line,omitempty"`
	Direction string    `json:"direction,omitempty"`
}

type Observation struct {
	Behavior *Candidate     `json:"behavior,omitempty"`
	Track    *TrackEvidence `json:"track,omitempty"`
	Episode  string         `json:"episode_id,omitempty"`
	Model    string         `json:"model,omitempty"`
	Points   []Point        `json:"points,omitempty"`
}

type Point struct {
	X    *float64  `json:"x"`
	Y    *float64  `json:"y"`
	From []float64 `json:"from,omitempty"`
}

type Hit struct {
	Detail string `json:"detail,omitempty"`
	ID     string `json:"id"`
	Level  string `json:"level"`
	Count  int    `json:"count"`
}

type Notification struct {
	Action string `json:"action"`
	Peak   string `json:"peak"`
}

var identifier = regexp.MustCompile(`^[a-zA-Z0-9_.:-]{1,64}$`)
var episode = regexp.MustCompile(`^[0-9a-f]{32}$`)
var levels = map[string]int{"record": 1, "attention": 2, "warning": 3, "emergency": 4}

func decode(raw string, dst any) bool {
	// encoding/json otherwise accepts null as a numeric zero, including
	// inside line segments, changing which side of a boundary was observed.
	tokens := json.NewDecoder(strings.NewReader(raw))
	for {
		value, err := tokens.Token()
		if err == io.EOF {
			break
		}
		if err != nil || value == nil {
			return false
		}
	}
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.DisallowUnknownFields()
	return dec.Decode(dst) == nil && dec.Decode(new(any)) == io.EOF
}

func coordinates(values []float64, n int) bool {
	if len(values) != n {
		return false
	}
	for _, v := range values {
		if v < 0 || v > 1 {
			return false
		}
	}
	return true
}

func ParsePolicies(raw string) (map[string]*Policy, error) {
	out := map[string]*Policy{}
	if strings.TrimSpace(raw) == "" {
		return out, nil
	}
	var list []*Policy
	if len(raw) > 128*1024 || !decode(raw, &list) || list == nil || len(list) > 128 {
		return nil, errors.New("invalid HAWKEYE_RULES_JSON")
	}
	for i, p := range list {
		if p == nil || !identifier.MatchString(p.Device) || strings.Contains(p.Device, ".") || len(p.Device) > 50 || out[p.Device] != nil || !identifier.MatchString(p.Calibration) ||
			(p.Base != "" && levels[p.Base] == 0) || p.MergeSeconds < 0 || p.MergeSeconds > 3600 || len(p.Rules) > 16 {
			return nil, fmt.Errorf("invalid policy at index %d", i)
		}
		hasBehavior := false
		ids := map[string]bool{"person": true}
		for j, r := range p.Rules {
			hasBehavior = hasBehavior || r.Behavior != ""
			valid := identifier.MatchString(r.ID) && !ids[r.ID] && r.Min >= 1 && r.Min <= 10000 && levels[r.Level] > 0
			if z := r.Zone; z != nil {
				valid = valid && coordinates(z, 4) && z[0] < z[2] && z[1] < z[3] && r.Line == nil
			}
			if l := r.Line; l != nil {
				valid = valid && coordinates(l, 4) && (l[0] != l[2] || l[1] != l[3]) && (r.Direction == "positive" || r.Direction == "negative" || r.Direction == "both")
			} else if r.Direction != "" {
				valid = false
			}
			if !valid || !r.validBehavior() {
				return nil, fmt.Errorf("invalid policy %d rule %d", i, j)
			}
			ids[r.ID] = true
		}
		if p.BehaviorFrame != nil && (!hasBehavior || !validFrame(p.BehaviorFrame)) {
			return nil, fmt.Errorf("invalid behavior_frame at index %d", i)
		}
		out[p.Device] = p
	}
	return out, nil
}

func parseObservation(raw string, d Decision) (*Observation, error) {
	if raw == "" {
		return nil, nil
	}
	var o Observation
	bad := errors.New("invalid observation")
	if d.Source != "detector" || d.People == nil || len(raw) > 16384 || !decode(raw, &o) ||
		(o.Model != "" && !identifier.MatchString(o.Model)) || (o.Episode != "" && !episode.MatchString(o.Episode)) ||
		(o.Episode == "" && len(o.Points) == 0) || (o.Points != nil && len(o.Points) != *d.People) || len(o.Points) > 64 {
		return nil, bad
	}
	for _, p := range o.Points {
		if p.X == nil || p.Y == nil || !coordinates([]float64{*p.X, *p.Y}, 2) || (p.From != nil && !coordinates(p.From, 2)) {
			return nil, bad
		}
	}
	if o.Track != nil && !o.Track.valid(&o) || o.Behavior != nil && !o.Behavior.valid(&o) {
		return nil, bad
	}
	return &o, nil
}

func side(ax, ay, bx, by, x, y float64) float64 { return (bx-ax)*(y-ay) - (by-ay)*(x-ax) }

func (r Rule) matches(p Point) bool {
	x, y := *p.X, *p.Y
	if z := r.Zone; z != nil {
		return x >= z[0] && x <= z[2] && y >= z[1] && y <= z[3]
	}
	l := r.Line
	if l == nil || p.From == nil {
		return false
	}
	u, v := p.From[0], p.From[1]
	a, b := side(l[0], l[1], l[2], l[3], u, v), side(l[0], l[1], l[2], l[3], x, y)
	// Require a strict intersection of the two finite segments. Touching
	// an endpoint, walking along a line or crossing its extension is not enough.
	return a*b < 0 && side(u, v, x, y, l[0], l[1])*side(u, v, x, y, l[2], l[3]) < 0 &&
		(r.Direction == "both" || r.Direction == "positive" && b > 0 || r.Direction == "negative" && b < 0)
}

// Version binds the camera geometry to the same configuration as the decision.
func (p *Policy) Version(window string) string {
	config, _ := json.Marshal([]any{1, window, p})
	return fmt.Sprintf("%x", sha256.Sum256(config))
}

// Evaluate follows Schedule.Decide and precedes the late-arrival annotation.
// Save the exact policy, observations and schedule, even on non-alerts.
func (d *Decision) Evaluate(p *Policy, raw string) error {
	o, err := parseObservation(raw, *d)
	if err != nil {
		return err
	}
	d.Schema, d.Policy, d.Observation = 1, p, o
	d.Version = p.Version(d.Window)
	d.Risk = "record"
	d.Hits = nil
	if d.Status != "alert" {
		return nil
	}
	base := "warning"
	if p != nil && p.Base != "" {
		base = p.Base
	}
	d.Risk = base
	d.Hits = []Hit{{ID: "person", Level: base, Count: *d.People}}
	d.Reason = fmt.Sprintf("布防时段检测到 %d 人", *d.People)
	checkBehavior := o != nil && o.Behavior != nil
	if checkBehavior {
		switch {
		case o.Behavior.Version != d.Version:
			d.Reason += " · 行为配置已变更，仅核对单帧"
			checkBehavior = false
		case p != nil && !o.matchesFrame(p.BehaviorFrame):
			d.Reason += " · 画幅与标定不符，仅核对单帧"
			checkBehavior = false
		}
	}
	if p != nil {
		for _, r := range p.Rules {
			n := *d.People
			detail := ""
			if r.Behavior != "" {
				if !checkBehavior {
					continue
				}
				n, detail = r.evidence(o)
			} else if r.Zone != nil || r.Line != nil {
				n = 0
				if o != nil {
					for _, pt := range o.Points {
						if r.matches(pt) {
							n++
						}
					}
				}
			}
			if n < r.Min {
				continue
			}
			d.Hits = append(d.Hits, Hit{ID: r.ID, Level: r.Level, Count: n, Detail: detail})
			if detail != "" {
				d.Reason += " · " + r.ID + " " + detail
			} else {
				d.Reason += fmt.Sprintf(" · %s 命中 %d 人", r.ID, n)
			}
			if levels[r.Level] > levels[d.Risk] {
				d.Risk = r.Level
			}
		}
	}
	if d.Risk == "record" {
		d.Status = "record"
	} else if p != nil {
		d.Reason = map[string]string{"attention": "关注", "warning": "警告", "emergency": "紧急"}[d.Risk] + " · " + d.Reason
	}
	return nil
}

func (d Decision) Notify() bool {
	return d.Status == "alert" && (d.Notification == nil || d.Notification.Action != "merged")
}

// Separate evidence IDs survive a merge. Only a higher peak reopens delivery.
func (d *Decision) Group(id int64, previous *Decision) {
	d.Incident = id
	action := "none"
	if d.Status == "alert" {
		action = "initial"
	}
	d.Notification = &Notification{Action: action, Peak: d.Risk}
	if previous == nil || d.Status != "alert" || previous.Status != "alert" || previous.Notification == nil ||
		previous.Incident <= 0 || d.Policy == nil || d.Policy.MergeSeconds == 0 || previous.Version != d.Version ||
		d.Observation == nil || d.Observation.Episode == "" || previous.Observation == nil ||
		d.Observation.Independent() || previous.Observation.Independent() || d.Observation.Episode != previous.Observation.Episode {
		return
	}
	gap := d.ReceivedMS - previous.ReceivedMS
	if gap < 0 {
		gap = -gap
	}
	if gap > int64(d.Policy.MergeSeconds)*1000 {
		return
	}
	d.Incident = previous.Incident
	if levels[d.Risk] > levels[previous.Notification.Peak] {
		d.Notification.Action = "escalated"
	} else {
		d.Notification.Action = "merged"
		d.Notification.Peak = previous.Notification.Peak
	}
}

func (o *Observation) Independent() bool { return o.Track != nil || o.Behavior != nil }
