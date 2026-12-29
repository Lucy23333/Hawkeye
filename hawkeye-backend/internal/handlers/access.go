package handlers

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hawkeye/internal/config"
	"hawkeye/internal/database"
	"hawkeye/internal/security"
	"net/http"
	"os"
	"strings"
	"time"
)

// Operators and viewers are restricted to explicit device lists. No wildcard,
// no self-service escalation, and no second authority for the legacy admin.
type sessionInfo struct {
	CSRF           string
	Expires        time.Time
	Username, Role string
	Devices        []string
	Revision       int64
}

func (s sessionInfo) role() string {
	if s.Role == "" {
		return "admin"
	} // pre-existing single-user sessions
	return s.Role
}

func (s sessionInfo) permits(path string) bool {
	if s.role() == "admin" {
		return true
	}
	switch path {
	case "/app", "/api/session", "/api/events", "/api/devices", "/api/queue", "/logout":
		return s.Role == "operator" || s.Role == "viewer"
	case "/api/events/update", "/api/events/history", "/api/events/subscribe", "/api/stream":
		return s.Role == "operator"
	}
	return s.Role == "operator" && strings.HasPrefix(path, "/uploads/")
}

func (s sessionInfo) allowsDevice(id string) bool {
	if s.role() == "admin" {
		return true
	}
	for _, v := range s.Devices {
		if v == id {
			return true
		}
	}
	return false
}

// Scope before LIMIT or aggregation, never after pagination. Use exact
// matching even on installations with case-insensitive default collations.
func (s sessionInfo) scope(column string) (string, []any) {
	if s.role() == "admin" {
		return "", nil
	}
	if len(s.Devices) == 0 {
		return " AND 1=0", nil
	}
	args := make([]any, len(s.Devices))
	for i, id := range s.Devices {
		args[i] = id
	}
	return " AND BINARY " + column + " IN (?" + strings.Repeat(",?", len(args)-1) + ")", args
}

func (s sessionInfo) account() string {
	return hex.EncodeToString(digest(s.role() + "\x00" + s.Username))
}

func SessionHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" {
		http.Error(w, "GET required", 405)
		return
	}
	s, ok := getSession(r)
	if !ok {
		http.Error(w, "Unauthorized", 401)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	reply(w, map[string]any{"account": s.account(), "role": s.role(), "receipts": CaptureEnabled()})
}

// Feature flags are read at process startup. Refuse typos rather than silently
// opening a legacy authentication path.
var scopedAccess, sharedKeyDisabled bool

func PrepareAccess(db *sql.DB) error {
	for _, flag := range []string{"HAWKEYE_ACCESS_CONTROL", "HAWKEYE_DISABLE_SHARED_KEY", "HAWKEYE_VERIFY_SIM", "HAWKEYE_CLIP_SIM", "HAWKEYE_RULE_SIM"} {
		switch os.Getenv(flag) {
		case "", "0", "1":
		default:
			return fmt.Errorf("%s must be 0 or 1", flag)
		}
	}
	ruleStudioEnabled = os.Getenv("HAWKEYE_RULE_SIM") == "1"
	clipsEnabled = os.Getenv("HAWKEYE_CLIP_SIM") == "1"
	verificationEnabled = os.Getenv("HAWKEYE_VERIFY_SIM") == "1"
	scopedAccess = os.Getenv("HAWKEYE_ACCESS_CONTROL") == "1"
	sharedKeyDisabled = os.Getenv("HAWKEYE_DISABLE_SHARED_KEY") == "1"
	if !scopedAccess {
		return nil
	}
	for _, ddl := range []string{
		"CREATE TABLE IF NOT EXISTS device_credentials (id VARCHAR(50) CHARACTER SET ascii COLLATE ascii_general_ci PRIMARY KEY, token_hash BINARY(32) UNIQUE, expires BIGINT NOT NULL) ENGINE=InnoDB",
		"CREATE TABLE IF NOT EXISTS access_accounts (username VARBINARY(50) PRIMARY KEY, verifier VARCHAR(160) NOT NULL, access_role VARCHAR(12) NOT NULL, devices JSON NOT NULL, revision BIGINT NOT NULL) ENGINE=InnoDB",
	} {
		if _, err := db.Exec(ddl); err != nil {
			return err
		}
	}
	return nil
}

func loginIdentity(ctx context.Context, username, password string) (sessionInfo, error) {
	config.ConfigMu.RLock()
	admin, verifier := config.AppConfig.AdminUser, config.AppConfig.AdminPass
	config.ConfigMu.RUnlock()
	s := sessionInfo{Username: admin, Role: "admin"}
	known := username == admin
	if !known && scopedAccess {
		var devices []byte
		var hash string
		err := database.DB.QueryRowContext(ctx, "SELECT verifier,access_role,devices,revision FROM access_accounts WHERE username=?", username).Scan(&hash, &s.Role, &devices, &s.Revision)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return sessionInfo{}, err
		}
		if err == nil && (s.Role == "operator" || s.Role == "viewer") && json.Unmarshal(devices, &s.Devices) == nil && len(s.Devices) > 0 {
			known = true
			s.Username = username
			verifier = hash
		}
	}
	if !security.VerifyPassword(verifier, password) || !known {
		return sessionInfo{}, sql.ErrNoRows
	}
	return s, nil
}

func (s sessionInfo) current(ctx context.Context) bool {
	if s.role() == "admin" {
		return true
	}
	if !scopedAccess {
		return false
	}
	var rev int64
	return database.DB.QueryRowContext(ctx, "SELECT revision FROM access_accounts WHERE username=?", s.Username).Scan(&rev) == nil && rev == s.Revision
}

func AccessHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	if !scopedAccess {
		http.NotFound(w, r)
		return
	}
	if r.Method != "POST" {
		http.Error(w, "POST required", 405)
		return
	}
	if !requireCSRF(w, r) {
		return
	}
	var req struct {
		Action, ID, Username, Password, Role string
		Devices                              []string
		TTL                                  int64 `json:"ttl_seconds"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&req) != nil {
		http.Error(w, "Invalid request", 400)
		return
	}
	switch r.URL.Path {
	case "/api/access/devices":
		if !isSafeDeviceID(req.ID) || strings.HasPrefix(strings.ToUpper(req.ID), "MOB-") {
			http.Error(w, "Invalid device", 400)
			return
		}
		resource(r, "device", req.ID)
		var key string
		var hash []byte
		var expires int64
		switch req.Action {
		case "issue":
			if req.TTL < 1 || req.TTL > 365*86400 {
				http.Error(w, "Invalid lifetime", 400)
				return
			}
			key = security.NewToken(32)
			if key == "" {
				mobileFail(w)
				return
			}
			hash = digest(key)
			expires = time.Now().Unix() + req.TTL
		case "revoke":
		// Keep the reservation even after revocation or expiry. A shared key
		// must not be able to impersonate an enrolled device.
		default:
			http.Error(w, "Invalid action", 400)
			return
		}
		_, err := database.DB.ExecContext(r.Context(), "INSERT INTO device_credentials(id,token_hash,expires) VALUES(?,?,?) ON DUPLICATE KEY UPDATE id=VALUES(id),token_hash=VALUES(token_hash),expires=VALUES(expires)", req.ID, hash, expires)
		if err != nil {
			mobileFail(w)
			return
		}
		if key != "" {
			reply(w, map[string]any{"id": req.ID, "key": key, "expires": expires})
			return
		}
	case "/api/access/users":
		config.ConfigMu.RLock()
		admin := config.AppConfig.AdminUser
		config.ConfigMu.RUnlock()
		if !isSafeDeviceID(req.Username) || req.Username == admin {
			http.Error(w, "Invalid account", 400)
			return
		}
		resource(r, "user", req.Username)
		switch req.Action {
		case "set":
			if (req.Role != "operator" && req.Role != "viewer") || len(req.Devices) == 0 || len(req.Devices) > 64 || len([]rune(req.Password)) < 12 || len(req.Password) > 512 {
				http.Error(w, "Invalid role, scope or password", 400)
				return
			}
			for _, id := range req.Devices {
				if !isSafeDeviceID(id) {
					http.Error(w, "Invalid device", 400)
					return
				}
			}
			devices, _ := json.Marshal(req.Devices)
			_, err := database.DB.ExecContext(r.Context(), "INSERT INTO access_accounts(username,verifier,access_role,devices,revision) VALUES(?,?,?,?,1) ON DUPLICATE KEY UPDATE verifier=VALUES(verifier),access_role=VALUES(access_role),devices=VALUES(devices),revision=revision+1", req.Username, security.HashPassword(req.Password), req.Role, string(devices))
			if err != nil {
				mobileFail(w)
				return
			}
		case "revoke":
			_, err := database.DB.ExecContext(r.Context(), "UPDATE access_accounts SET verifier='', revision=revision+1 WHERE username=?", req.Username)
			if err != nil {
				mobileFail(w)
				return
			}
		default:
			http.Error(w, "Invalid action", 400)
			return
		}
	default:
		http.NotFound(w, r)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type uploadPrincipal struct {
	ID     string
	shared bool
	ctx    context.Context
}

func (p uploadPrincipal) allows(id string) bool {
	if !isSafeDeviceID(id) || strings.HasPrefix(strings.ToUpper(id), "MOB-") {
		return false
	}
	resourceContext(p.ctx, "device", id)
	if p.ID != "" {
		return p.ID == id
	}
	if p.shared && scopedAccess {
		var n int
		return database.DB.QueryRowContext(p.ctx, "SELECT COUNT(*) FROM device_credentials WHERE id=?", id).Scan(&n) == nil && n == 0
	}
	return true
}

func authorizeCapture(w http.ResponseWriter, r *http.Request) (uploadPrincipal, bool) {
	p := uploadPrincipal{ctx: r.Context()}
	key := r.Header.Get("X-Device-Key")
	if key == "" {
		return p, requireCSRF(w, r)
	}
	if scopedAccess {
		err := database.DB.QueryRowContext(r.Context(), "SELECT id FROM device_credentials WHERE token_hash=? AND expires>?", digest(key), time.Now().Unix()).Scan(&p.ID)
		if err == nil {
			actor(r, "device", p.ID)
			return p, true
		}
		if err != sql.ErrNoRows {
			mobileFail(w)
			return p, false
		}
	}
	config.ConfigMu.RLock()
	shared := config.AppConfig.DeviceKey
	config.ConfigMu.RUnlock()
	if !sharedKeyDisabled && shared != "" && subtle.ConstantTimeCompare([]byte(shared), []byte(key)) == 1 {
		p.shared = true
		actor(r, "legacy", "shared")
		return p, true
	}
	http.Error(w, "Unauthorized", 401)
	return p, false
}
