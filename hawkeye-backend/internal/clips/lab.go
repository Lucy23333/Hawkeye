package clips

import (
	"encoding/json"
	"errors"
	"fmt"
	"hawkeye/internal/security"
	"slices"
	"sync"
	"time"
)

const Capacity = 6

var (
	Invalid     = errors.New("invalid clip operation")
	Conflict    = errors.New("clip changed or expired")
	Full        = errors.New("clip capacity reached")
	Unavailable = errors.New("simulation unavailable")
)

type Request struct {
	Sample   string `json:"sample"`
	TTL      int    `json:"ttl_seconds"`
	ID       string `json:"id"`
	Revision int    `json:"revision"`
	Review   string `json:"review"`
	Rule     bool   `json:"rule"`
	Hold     bool   `json:"hold"`
	Confirm  bool   `json:"confirm"`
	Scenario string `json:"scenario"`
}

type Summary struct {
	State   string          `json:"state"`
	Payload json.RawMessage `json:"payload"`
	Text    string          `json:"text,omitempty"`
}
type Clip struct {
	ID       string   `json:"id"`
	Revision int      `json:"revision"`
	Sample   string   `json:"sample"`
	Expires  int64    `json:"expires"`
	Frames   []Frame  `json:"frames"`
	Finding  Finding  `json:"finding"`
	Review   string   `json:"review"`
	Summary  *Summary `json:"summary,omitempty"`
}
type Snapshot struct {
	Now      int64  `json:"now"`
	Capacity int    `json:"capacity"`
	Clips    []Clip `json:"clips"`
}

// Explicit allowlist, including zero durations. The mock receiver is given
// only these serialized bytes and never the source clip or its identifier.
type facts struct {
	Rule string `json:"rule,omitempty"`
	Hold *int   `json:"hold_ms,omitempty"`
}

func mockSummary(payload []byte, scenario string) Summary {
	s := Summary{State: scenario, Payload: payload}
	if scenario != "ok" {
		return s
	}
	var data facts
	if json.Unmarshal(payload, &data) != nil {
		s.State = "invalid"
		return s
	}
	s.Text = map[string]string{"suspected": "姿态变化符合疑似摔倒规则。", "clear": "未触发疑似摔倒规则。", "insufficient": "观测不完整，无法判断。"}[data.Rule]
	if data.Hold != nil {
		s.Text += fmt.Sprintf("标记时刻连续低位横姿持续 %d 毫秒。", *data.Hold)
	}
	return s
}

type entry struct {
	clip  Clip
	timer *time.Timer
}
type Lab struct {
	mu    sync.Mutex
	items []entry
	now   func() time.Time
}

func New() *Lab { return &Lab{now: time.Now} }

func (l *Lab) remove(i int) {
	l.items[i].timer.Stop()
	l.items = slices.Delete(l.items, i, i+1)
}

func (l *Lab) create(r Request, now time.Time) error {
	if r.TTL != 600 && r.TTL != 30 && r.TTL != 2 {
		return Invalid
	}
	frames, err := capture(r.Sample)
	if err != nil {
		return err
	}
	if len(l.items) >= Capacity {
		return Full
	}
	id := security.NewToken(16)
	if id == "" {
		return Unavailable
	}
	ttl := time.Duration(r.TTL) * time.Second
	c := Clip{ID: id, Revision: 1, Sample: r.Sample, Expires: now.Add(ttl).UnixMilli(), Frames: frames, Finding: assess(frames), Review: "pending"}
	// Expire even if no client polls. Never capture the slice index or frames.
	timer := time.AfterFunc(ttl, func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		if i := l.index(id); i >= 0 {
			l.remove(i)
		}
	})
	l.items = append(l.items, entry{c, timer})
	return nil
}

func (l *Lab) index(id string) int {
	return slices.IndexFunc(l.items, func(e entry) bool { return e.clip.ID == id })
}

func (l *Lab) update(action string, r Request) error {
	i := l.index(r.ID)
	if i < 0 || l.items[i].clip.Revision != r.Revision {
		return Conflict
	}
	c := &l.items[i].clip
	switch action {
	case "delete":
		l.remove(i)
		return nil
	case "review":
		if !slices.Contains([]string{"check", "dismiss", "pending"}, r.Review) {
			return Invalid
		}
		c.Review = r.Review
	case "summarize":
		if !r.Confirm || !r.Rule && !r.Hold || !slices.Contains([]string{"ok", "timeout", "denied"}, r.Scenario) {
			return Invalid
		}
		var data facts
		if r.Rule {
			data.Rule = c.Finding.State
		}
		if r.Hold {
			if c.Finding.State == "insufficient" {
				return Invalid
			}
			data.Hold = &c.Finding.Hold
		}
		raw, err := json.Marshal(data)
		if err != nil {
			return Unavailable
		}
		result := mockSummary(raw, r.Scenario)
		c.Summary = &result
	case "clear":
		c.Summary = nil
	default:
		return Invalid
	}
	c.Revision++
	return nil
}

func (l *Lab) Run(action string, r Request) (Snapshot, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	for i := len(l.items) - 1; i >= 0; i-- {
		if l.items[i].clip.Expires <= now.UnixMilli() {
			l.remove(i)
		}
	}
	var err error
	switch action {
	case "list":
	case "create":
		err = l.create(r, now)
	default:
		err = l.update(action, r)
	}
	if err != nil {
		return Snapshot{}, err
	}
	// Frame slices and nested results are immutable after construction.
	s := Snapshot{Now: now.UnixMilli(), Capacity: Capacity, Clips: make([]Clip, len(l.items))}
	for i, item := range l.items {
		s.Clips[i] = item.clip
	}
	return s, nil
}
