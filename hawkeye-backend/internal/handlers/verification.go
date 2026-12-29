package handlers

import (
	"hawkeye/internal/verification"
	"net/http"
)

// Set once at startup by PrepareAccess. Only the main and local development
// muxes register these admin routes. No extension to mobile or gateway APIs.
var verificationEnabled bool

func RegisterVerification(mux *http.ServeMux) {
	lab := verification.New()
	registerSimulation(mux, "/verification", &verificationEnabled, 1024, simulationFields,
		func(w http.ResponseWriter, r *http.Request, action string, request verification.Request) {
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
}

var simulationFields = map[string][]string{
	"register": {"subject", "consent", "zone", "window", "mode", "search", "ttl_seconds"},
	"revoke":   {"id"}, "delete": {"id"}, "search": {"sample"},
	"verify": {"id", "sample", "zone", "time"}, "manual": {"id", "confirm", "zone", "time"},
}
