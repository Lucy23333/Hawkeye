package handlers

import (
	"encoding/json"
	"hawkeye/internal/rules"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
)

var ruleStudioEnabled bool

// The studio owns one synthetic camera. Never write to the running policies map.
const studioExample = `[
 {"id":"entry","behavior":"dwell","zone":[0.53,0.23,0.89,0.81],"min_people":1,"hold_ms":3000,"level":"warning"},
 {"id":"gate","behavior":"cross","line":[0.42,0.23,0.42,0.82],"min_people":1,"direction":"negative","level":"attention"},
 {"id":"group","behavior":"crowd","zone":[0.59,0.37,0.83,0.71],"min_people":3,"hold_ms":2000,"level":"emergency"}
]`

type studioRequest struct {
	Base     string `json:"base"`
	Rules    string `json:"rules"`
	Disabled string `json:"disabled"`
	Target   int    `json:"target"`
}

type studioRevision struct {
	Number   int          `json:"number"`
	Key      string       `json:"key"`
	Created  int64        `json:"created"`
	From     int          `json:"from,omitempty"`
	Rules    []rules.Rule `json:"rules"`
	Disabled []string     `json:"disabled"`
}

// Validate disabled rules as well. Export only enabled rules in the same
// format read by ConfigureAlerts. A frame constraint requires a behavior.
func studioDraft(raw, disabled string) (studioRevision, bool) {
	var rev studioRevision
	if !json.Valid([]byte(raw)) {
		return rev, false
	}
	list, err := rules.ParsePolicies(`[{"device_id":"SIM-ENTRY","calibration":"entry-v1","rules":` + raw + `}]`)
	if err != nil {
		return rev, false
	}
	rev.Rules = list["SIM-ENTRY"].Rules
	if rev.Rules == nil {
		return rev, false
	}
	for _, rule := range rev.Rules {
		if rule.Behavior == "" {
			return rev, false
		}
	}
	rev.Disabled = []string{}
	if disabled != "" {
		for _, id := range strings.Split(disabled, ",") {
			if slices.Contains(rev.Disabled, id) || !slices.ContainsFunc(rev.Rules, func(r rules.Rule) bool { return r.ID == id }) {
				return rev, false
			}
			rev.Disabled = append(rev.Disabled, id)
		}
	}
	return rev, true
}

func (rev studioRevision) policy() rules.Policy {
	p := rules.Policy{Device: "SIM-ENTRY", Calibration: "entry-v1", Base: "record", Rules: []rules.Rule{}}
	for _, rule := range rev.Rules {
		if !slices.Contains(rev.Disabled, rule.ID) {
			p.Rules = append(p.Rules, rule)
		}
	}
	if len(p.Rules) > 0 {
		p.BehaviorFrame = []int{1280, 720}
	}
	return p
}

func RegisterRuleStudio(mux *http.ServeMux) {
	first, ok := studioDraft(studioExample, "")
	if !ok {
		panic("invalid rule studio example")
	}
	var mu sync.Mutex
	var history []studioRevision
	appendVersion := func(rev studioRevision) {
		rev.Number, rev.Key, rev.Created = 1, newToken(16), time.Now().UnixMilli()
		if len(history) > 0 {
			rev.Number = history[0].Number + 1
		}
		history = append([]studioRevision{rev}, history[:min(len(history), 19)]...)
	}
	appendVersion(first)
	fields := map[string][]string{
		"save":    {"base", "rules", "disabled"},
		"restore": {"base", "target"},
	}
	registerSimulation(mux, "/rules", &ruleStudioEnabled, 16<<10, fields, func(w http.ResponseWriter, r *http.Request, action string, req studioRequest) {
		mu.Lock()
		defer mu.Unlock()
		if action != "list" {
			// A fresh key even on restore prevents stale writes across tabs and restarts.
			if req.Base != history[0].Key {
				http.Error(w, "Refresh versions", 409)
				return
			}
			var rev studioRevision
			switch action {
			case "save":
				var valid bool
				rev, valid = studioDraft(req.Rules, req.Disabled)
				if !valid {
					http.Error(w, "Invalid behavior rules", 400)
					return
				}
			case "restore":
				i := slices.IndexFunc(history, func(v studioRevision) bool { return v.Number == req.Target })
				if i <= 0 {
					http.Error(w, "Unknown earlier version", 400)
					return
				}
				rev = history[i]
				rev.From = req.Target
			}
			appendVersion(rev)
			resource(r, "rules-"+action, history[0].Key)
		}
		reply(w, map[string]any{"history": history, "config": []rules.Policy{history[0].policy()}})
	})
}
