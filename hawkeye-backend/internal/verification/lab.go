package verification

import (
	"errors"
	"hawkeye/internal/security"
	"slices"
	"sync"
	"time"
)

var (
	Invalid     = errors.New("invalid simulation request")
	Conflict    = errors.New("registration changed")
	Unavailable = errors.New("simulation unavailable")
)

// Registration IDs change even when a deleted fixture is enrolled again.
// A stale browser must not act on its replacement.
type Grant struct {
	ID      string `json:"id"`
	Subject string `json:"subject"`
	Zone    string `json:"zone"`
	Window  string `json:"window"`
	Mode    string `json:"mode"`
	Search  bool   `json:"search"`
	Created int64  `json:"created"`
	Expires int64  `json:"expires"`
	State   string `json:"state"`
}

type Request struct {
	ID      string `json:"id"`
	Subject string `json:"subject"`
	Zone    string `json:"zone"`
	Window  string `json:"window"`
	Mode    string `json:"mode"`
	Search  bool   `json:"search"`
	Consent bool   `json:"consent"`
	TTL     int    `json:"ttl_seconds"`
	Sample  string `json:"sample"`
	Time    string `json:"time"`
	Confirm bool   `json:"confirm"`
}

type Result struct {
	Outcome  string    `json:"outcome"`
	Scope    string    `json:"scope"`
	GrantID  string    `json:"grant_id,omitempty"`
	Evidence *Analysis `json:"evidence,omitempty"`
}
type Snapshot struct {
	Now    int64   `json:"now"`
	Grants []Grant `json:"grants"`
	Result *Result `json:"result,omitempty"`
}

// At most one registration per fixture, scoped to this server process.
type Lab struct {
	mu     sync.Mutex
	grants map[string]Grant
	clock  func() time.Time
}

func New() *Lab { return &Lab{grants: make(map[string]Grant), clock: time.Now} }

func (l *Lab) Run(action string, r Request) (Snapshot, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.clock().UnixMilli()
	for id, g := range l.grants {
		if g.State == "active" && now >= g.Expires {
			g.State = "expired"
			l.grants[id] = g
		}
	}
	result, err := l.apply(action, r, now)
	if err != nil {
		return Snapshot{}, err
	}
	s := Snapshot{Now: now, Grants: []Grant{}, Result: result}
	for _, g := range l.grants {
		s.Grants = append(s.Grants, g)
	}
	slices.SortFunc(s.Grants, func(a, b Grant) int { return references[a.Subject] - references[b.Subject] })
	return s, nil
}

func zone(id string) bool { return id == "lobby" || id == "store" }

func (l *Lab) apply(action string, r Request, now int64) (*Result, error) {
	result := &Result{Scope: "unchecked"}
	switch action {
	case "list":
		return nil, nil
	case "register":
		if _, ok := references[r.Subject]; !ok || !r.Consent || !zone(r.Zone) || (r.Window != "day" && r.Window != "night") ||
			(r.Mode != "compare" && r.Mode != "manual") || r.Search && r.Mode != "compare" || r.TTL < 1 || r.TTL > 86400 {
			return nil, Invalid
		}
		for _, g := range l.grants {
			if g.Subject == r.Subject {
				return nil, Conflict
			}
		}
		id := security.NewToken(16)
		if id == "" {
			return nil, Unavailable
		}
		l.grants[id] = Grant{ID: id, Subject: r.Subject, Zone: r.Zone, Window: r.Window, Mode: r.Mode, Search: r.Search,
			Created: now, Expires: now + 1000*int64(r.TTL), State: "active"}
		result.Outcome = "registered"
		result.GrantID = id
		return result, nil
	case "search":
		frames, ok := replay(r.Sample)
		if !ok {
			return nil, Invalid
		}
		a := analyze(frames)
		result.Evidence = &a
		if a.Reason != "" {
			result.Outcome = "insufficient"
			return result, nil
		}
		result.Outcome = "none"
		for _, g := range l.grants {
			if g.State == "active" && g.Search && g.Mode == "compare" && a.matches(references[g.Subject]) {
				result.Outcome = "candidate"
				result.GrantID = g.ID
				break
			}
		}
		// Search only suggests a candidate. No permission decision.
		return result, nil
	case "delete", "revoke", "verify", "manual":
	default:
		return nil, Invalid
	}
	g, ok := l.grants[r.ID]
	if !ok {
		return nil, Conflict
	}
	if action == "delete" {
		delete(l.grants, r.ID)
		result.Outcome = "deleted"
		return result, nil
	}
	if g.State != "active" {
		result.Outcome = g.State
		return result, nil
	}
	if action == "revoke" {
		g.State = "revoked"
		l.grants[r.ID] = g
		result.Outcome = "revoked"
		return result, nil
	}
	// The fixture time applies to the replay window only. A caller cannot
	// backdate consent or restore an expired grant.
	at, err := time.Parse("15:04", r.Time)
	if err != nil || at.Format("15:04") != r.Time || !zone(r.Zone) {
		return nil, Invalid
	}
	if action == "manual" {
		if !r.Confirm {
			return nil, Invalid
		}
		result.Outcome = "confirmed"
	} else {
		if g.Mode != "compare" {
			result.Outcome = "manual_only"
			return result, nil
		}
		frames, ok := replay(r.Sample)
		if !ok {
			return nil, Invalid
		}
		a := analyze(frames)
		result.Evidence = &a
		if a.Reason != "" {
			result.Outcome = "insufficient"
			return result, nil
		}
		if !a.matches(references[g.Subject]) {
			result.Outcome = "unmatched"
			return result, nil
		}
		result.Outcome = "matched"
	}
	day := at.Hour() >= 8 && at.Hour() < 18
	switch {
	case r.Zone != g.Zone:
		result.Scope = "outside_zone"
	case day != (g.Window == "day"):
		result.Scope = "outside_time"
	default:
		result.Scope = "within"
	}
	return result, nil
}
