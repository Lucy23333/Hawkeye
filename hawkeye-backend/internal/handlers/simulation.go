package handlers

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"slices"
)

// Simulations are registered on the main and local development servers only.
func registerSimulation[T any](mux *http.ServeMux, path string, enabled *bool, limit int64, fields map[string][]string,
	run func(http.ResponseWriter, *http.Request, string, T)) {
	h := AuthMiddleware(func(w http.ResponseWriter, r *http.Request) {
		if !*enabled {
			http.NotFound(w, r)
			return
		}
		if r.URL.Path == path {
			if r.Method != "GET" {
				http.Error(w, "GET required", 405)
				return
			}
			w.Header().Set("Content-Security-Policy", "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
			w.Header().Set("Permissions-Policy", "camera=(), microphone=()")
			renderTemplate(w, path[1:]+".html", nil)
			return
		}
		action := "list"
		var request T
		if r.Method == "POST" {
			if !requireCSRF(w, r) {
				return
			}
			raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
			action = simulationAction(raw, &request, fields)
			if err != nil || action == "" {
				http.Error(w, "Invalid simulation", 400)
				return
			}
		} else if r.Method != "GET" {
			http.Error(w, "GET or POST required", 405)
			return
		}
		run(w, r, action, request)
	})
	mux.HandleFunc(path, h)
	mux.HandleFunc("/api"+path, h)
}

// Only accept the exact scalar fields for this operation. Reject duplicate
// consent flags, trailing documents and arbitrary records, media or scores.
func simulationAction(raw []byte, request any, allowed map[string][]string) string {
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
	fields, ok := allowed[action]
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
