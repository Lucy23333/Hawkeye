package handlers

import (
	"bytes"
	"encoding/json"
	"hawkeye/internal/verification"
	"io"
	"net/http"
	"slices"
)

// Set once at startup by PrepareAccess. Only the main and local development
// muxes register these admin routes. No extension to mobile or gateway APIs.
var verificationEnabled bool

func RegisterVerification(mux *http.ServeMux) {
	lab := verification.New()
	h := AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		if !verificationEnabled {
			http.NotFound(w, r)
			return
		}
		if r.URL.Path == "/verification" {
			if r.Method != "GET" {
				http.Error(w, "GET required", 405)
				return
			}
			w.Header().Set("Content-Security-Policy", "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
			w.Header().Set("Permissions-Policy", "camera=(), microphone=()")
			renderTemplate(w, "verification.html", nil)
			return
		}
		action := "list"
		var request verification.Request
		if r.Method == "POST" {
			if !requireCSRF(w, r) {
				return
			}
			raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1024))
			action = simulationAction(raw, &request)
			if err != nil || action == "" {
				http.Error(w, "Invalid simulation", 400)
				return
			}
		} else if r.Method != "GET" {
			http.Error(w, "GET or POST required", 405)
			return
		}
		snapshot, err := lab.Run(action, request)
		switch err {
		case nil:
			if result := snapshot.Result; result != nil {
				id := request.ID
				if result.GrantID != "" {
					id = result.GrantID
				}
				resource(r, "simulation-"+action+"-"+result.Outcome+"-"+result.Scope, id)
			}
			reply(w, snapshot)
		case verification.Conflict:
			http.Error(w, "Refresh registrations", 409)
		case verification.Invalid:
			http.Error(w, "Invalid simulation", 400)
		default:
			http.Error(w, "Simulation unavailable", 503)
		}
	})
	mux.HandleFunc("/verification", h)
	mux.HandleFunc("/api/verification", h)
}

var simulationFields = map[string][]string{
	"register": {"subject", "consent", "zone", "window", "mode", "search", "ttl_seconds"},
	"revoke":   {"id"}, "delete": {"id"}, "search": {"sample"},
	"verify": {"id", "sample", "zone", "time"}, "manual": {"id", "confirm", "zone", "time"},
}

// Only accept the exact scalar fields for this operation. Reject duplicate
// consent flags, trailing documents and arbitrary records, media or scores.
func simulationAction(raw []byte, request *verification.Request) string {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if token, err := dec.Token(); err != nil || token != json.Delim('{') {
		return ""
	}
	seen := map[string]bool{}
	var action string
	for dec.More() {
		key, err := dec.Token()
		name, ok := key.(string)
		if err != nil || !ok || seen[name] {
			return ""
		}
		seen[name] = true
		v, err := dec.Token()
		if err != nil || v == nil {
			return ""
		}
		if _, nested := v.(json.Delim); nested {
			return ""
		}
		if name == "action" {
			action, _ = v.(string)
		}
	}
	fields, ok := simulationFields[action]
	if !ok || len(seen) != len(fields)+1 {
		return ""
	}
	for name := range seen {
		if name != "action" && !slices.Contains(fields, name) {
			return ""
		}
	}
	if json.Unmarshal(raw, request) != nil {
		return ""
	}
	return action
}
