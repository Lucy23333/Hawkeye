package handlers

import (
	"hawkeye/internal/clips"
	"net/http"
)

var clipsEnabled bool

func RegisterClips(mux *http.ServeMux) {
	lab := clips.New()
	fields := map[string][]string{
		"create":    {"sample", "ttl_seconds"},
		"review":    {"id", "revision", "review"},
		"summarize": {"id", "revision", "rule", "hold", "scenario", "confirm"},
		"delete":    {"id", "revision"},
		"clear":     {"id", "revision"},
	}
	registerSimulation(mux, "/clips", &clipsEnabled, 1024, fields, func(w http.ResponseWriter, r *http.Request, action string, request clips.Request) {
		s, err := lab.Run(action, request)
		switch err {
		case nil:
			id := request.ID
			kind := "clip-" + action
			if action == "create" {
				id = s.Clips[len(s.Clips)-1].ID
			}
			if action == "summarize" {
				kind += "-" + request.Scenario
				if request.Rule {
					kind += "-rule"
				}
				if request.Hold {
					kind += "-hold"
				}
			}
			if id != "" {
				resource(r, kind, id)
			}
			reply(w, s)
		case clips.Invalid:
			http.Error(w, "Invalid clip request", 400)
		case clips.Conflict:
			http.Error(w, "Refresh clips", 409)
		case clips.Full:
			http.Error(w, "Clip limit reached", 429)
		default:
			http.Error(w, "Simulation unavailable", 503)
		}
	})
}
