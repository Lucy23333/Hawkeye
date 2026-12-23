package handlers

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"hawkeye/internal/database"
	"hawkeye/internal/security"
	"hawkeye/web"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

var mobileEnabled bool

const mobileCookie = "__Host-hawkeye-camera"

type mobileService struct {
	host     string
	attempts *rateLimiter
}

// MobileServer has its own mux. The public listener never handles login,
// settings, evidence retrieval, the development API or the shared device key.
func MobileServer(admin string) (*http.Server, error) {
	addr, cert, key := os.Getenv("HAWKEYE_MOBILE_ADDR"), os.Getenv("HAWKEYE_MOBILE_CERT"), os.Getenv("HAWKEYE_MOBILE_KEY")
	if addr == "" && cert == "" && key == "" {
		return nil, nil
	}
	if err := checkBind(admin, addr); err != nil {
		return nil, err
	}
	pair, err := tls.LoadX509KeyPair(cert, key)
	if err != nil {
		return nil, err
	}
	leaf, err := x509.ParseCertificate(pair.Certificate[0])
	if err != nil {
		return nil, err
	}
	host, _, _ := net.SplitHostPort(addr)
	if time.Now().Before(leaf.NotBefore) || time.Now().After(leaf.NotAfter) || leaf.VerifyHostname(host) != nil {
		return nil, errors.New("mobile certificate is expired, not yet valid or does not cover the listening IP")
	}
	if err = enableMobile(database.DB); err != nil {
		return nil, err
	}
	m := mobileService{addr, newRateLimiter(10, time.Minute)}
	mobileEnabled = true
	http.HandleFunc("/pairing", AuthMiddleware(m.manage))
	return &http.Server{Addr: addr, Handler: m, TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{pair}}, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 20 * time.Second, WriteTimeout: 60 * time.Second, IdleTimeout: 60 * time.Second}, nil
}

func checkBind(admin, addr string) error {
	host, _, err := net.SplitHostPort(admin)
	if err != nil || !net.ParseIP(host).IsLoopback() {
		return errors.New("mobile mode requires HAWKEYE_ADDR on a loopback IP")
	}
	host, port, err := net.SplitHostPort(addr)
	ip := net.ParseIP(host)
	number, e := strconv.ParseUint(port, 10, 16)
	if err != nil || e != nil || number == 0 || strconv.Itoa(int(number)) != port || (!ip.IsPrivate() && !ip.IsLoopback()) {
		return errors.New("set HAWKEYE_MOBILE_ADDR to a private or loopback IP and port")
	}
	return nil
}

func enableMobile(db *sql.DB) error {
	for _, q := range []string{
		"CREATE TABLE IF NOT EXISTS mobile_devices (id VARCHAR(50) PRIMARY KEY, code_hash BINARY(32) UNIQUE, expires BIGINT NOT NULL, secret_hash BINARY(32) UNIQUE, revoked BOOLEAN DEFAULT 0, beat BIGINT DEFAULT 0, state VARCHAR(20) DEFAULT 'idle')",
		"CREATE TABLE IF NOT EXISTS mobile_receipts (device_id VARCHAR(50), request_id BINARY(16), event_id INT NULL, captured_ms BIGINT NOT NULL, PRIMARY KEY(device_id,request_id))",
	} {
		if _, err := db.Exec(q); err != nil {
			return err
		}
	}
	return nil
}

func digest(s string) []byte           { d := sha256.Sum256([]byte(s)); return d[:] }
func mobileFail(w http.ResponseWriter) { http.Error(w, "Service unavailable", 503) }
func reply(w http.ResponseWriter, x any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(x)
}

func (m mobileService) manage(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
	switch r.Method {
	case "GET":
		if r.URL.Query().Get("list") == "" {
			renderTemplate(w, "pairing.html", "https://"+m.host+"/")
			return
		}
		rows, err := database.DB.Query("SELECT id, code_hash IS NOT NULL, expires, revoked, beat, state FROM mobile_devices ORDER BY revoked ASC, expires DESC")
		if err != nil {
			mobileFail(w)
			return
		}
		defer rows.Close()
		list := []map[string]any{}
		now := time.Now().Unix()
		for rows.Next() {
			var id, state string
			var waiting, revoked bool
			var expires, beat int64
			if rows.Scan(&id, &waiting, &expires, &revoked, &beat, &state) != nil {
				mobileFail(w)
				return
			}
			switch {
			case revoked:
				state = "revoked"
			case expires <= now:
				state = "expired"
			case waiting:
				state = "pending"
			case beat == 0:
				state = "idle"
			case now-beat > 35:
				state = "offline"
			}
			list = append(list, map[string]any{"id": id, "state": state, "last": beat, "expires": expires})
		}
		if rows.Err() != nil {
			mobileFail(w)
			return
		}
		reply(w, list)
	case "POST":
		if !requireCSRF(w, r) {
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 1024)
		var action struct{ Action, ID string }
		if json.NewDecoder(r.Body).Decode(&action) != nil {
			http.Error(w, "Invalid action", 400)
			return
		}
		switch action.Action {
		case "issue":
			id, code := security.NewToken(8), security.NewToken(6)
			if id == "" || code == "" {
				mobileFail(w)
				return
			}
			id = "MOB-" + id
			until := time.Now().Add(5 * time.Minute).Unix()
			_, err := database.DB.Exec("INSERT INTO mobile_devices (id,code_hash,expires) VALUES (?,?,?)", id, digest(code), until)
			if err != nil {
				mobileFail(w)
				return
			}
			reply(w, map[string]any{"code": code, "id": id, "expires": until})
		case "revoke":
			_, err := database.DB.Exec("UPDATE mobile_devices SET revoked=1,code_hash=NULL,secret_hash=NULL WHERE id=?", action.ID)
			if err != nil {
				mobileFail(w)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			http.Error(w, "Invalid action", 400)
		}
	default:
		http.Error(w, "Method not allowed", 405)
	}
}

func (m mobileService) pair(w http.ResponseWriter, r *http.Request) {
	if !m.attempts.Allow(getClientIP(r)) {
		http.Error(w, "Wait one minute", 429)
		return
	}
	var body struct{ Code string }
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 512)).Decode(&body) != nil {
		http.Error(w, "Invalid code", 400)
		return
	}
	code := strings.ToLower(strings.TrimSpace(body.Code))
	if len(code) != 12 {
		http.Error(w, "Invalid code", 400)
		return
	}
	raw := security.NewToken(32)
	if raw == "" {
		mobileFail(w)
		return
	}
	// Consume the code and issue exactly one credential in one conditional write.
	now := time.Now()
	result, err := database.DB.Exec("UPDATE mobile_devices SET secret_hash=?,code_hash=NULL,expires=? WHERE code_hash=? AND expires>? AND revoked=0", digest(raw), now.Add(30*24*time.Hour).Unix(), digest(code), now.Unix())
	if err != nil {
		mobileFail(w)
		return
	}
	if n, _ := result.RowsAffected(); n != 1 {
		http.Error(w, "Invalid code", 403)
		return
	}
	http.SetCookie(w, &http.Cookie{Name: mobileCookie, Value: raw, Path: "/", MaxAge: 30 * 86400, Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode})
	w.WriteHeader(http.StatusNoContent)
}

func (m mobileService) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
	if r.TLS == nil || (r.Host != m.host && r.Host+":443" != m.host) {
		http.Error(w, "Invalid host", 403)
		return
	}
	if r.Method == "POST" {
		if r.Header.Get("Origin") != "https://"+r.Host || r.Header.Get("X-Hawkeye-Mobile") != "1" {
			http.Error(w, "Invalid origin", 403)
			return
		}
		if r.URL.Path == "/pair" {
			m.pair(w, r)
			return
		}
	} else if r.Method == "GET" {
		if r.URL.Path == "/" {
			renderTemplate(w, "mobile.html", nil)
			return
		}
		if r.URL.Path == "/vision/mobile.mjs" {
			web.Vision(w, r)
			return
		}
	} else {
		http.Error(w, "Method not allowed", 405)
		return
	}
	cookie, err := r.Cookie(mobileCookie)
	if err != nil || len(cookie.Value) != 64 {
		http.Error(w, "Pairing required", 401)
		return
	}
	var id string
	err = database.DB.QueryRow("SELECT id FROM mobile_devices WHERE secret_hash=? AND expires>? AND revoked=0", digest(cookie.Value), time.Now().Unix()).Scan(&id)
	if err == sql.ErrNoRows {
		http.Error(w, "Pairing required", 401)
		return
	}
	if err != nil {
		mobileFail(w)
		return
	}
	if r.Method == "GET" {
		switch {
		case r.URL.Path == "/identity":
			reply(w, map[string]string{"id": id})
		case r.URL.Path == "/camera":
			renderTemplate(w, "camera.html", id)
		case strings.HasPrefix(r.URL.Path, "/vision/"):
			web.Vision(w, r)
		default:
			http.NotFound(w, r)
		}
		return
	}
	switch r.URL.Path {
	case "/beat":
		if !m.attempts.Allow("beat:" + id) {
			http.Error(w, "Wait one minute", 429)
			return
		}
		state := r.Header.Get("X-Camera-State")
		switch state {
		case "active", "manual", "stalled", "paused", "idle", "degraded":
		default:
			http.Error(w, "Invalid state", 400)
			return
		}
		if _, err := database.DB.Exec("UPDATE mobile_devices SET beat=?,state=? WHERE id=? AND revoked=0", time.Now().Unix(), state, id); err != nil {
			mobileFail(w)
			return
		}
		w.WriteHeader(204)
	case "/upload", "/api/preview":
		upload(w, r, false, id)
	default:
		http.NotFound(w, r)
	}
}

type mobileReceipt struct {
	key      []byte
	captured int64
}

func receipt(r *http.Request, now time.Time) (mobileReceipt, error) {
	key, err := hex.DecodeString(r.FormValue("request_id"))
	if err != nil || len(key) != 16 {
		return mobileReceipt{}, errors.New("invalid request id")
	}
	ms, err := strconv.ParseInt(r.FormValue("captured_ms"), 10, 64)
	if err != nil || ms <= 0 || ms > now.Add(5*time.Minute).UnixMilli() {
		return mobileReceipt{}, errors.New("invalid capture time")
	}
	return mobileReceipt{key, ms}, nil
}

func (v mobileReceipt) reserve(w http.ResponseWriter, tx *sql.Tx, id string) bool {
	_, err := tx.Exec("INSERT INTO mobile_receipts(device_id,request_id,captured_ms) VALUES (?,?,?) ON DUPLICATE KEY UPDATE event_id=event_id", id, v.key, v.captured)
	if err != nil {
		mobileFail(w)
		return false
	}
	var linked sql.NullInt64
	if tx.QueryRow("SELECT event_id FROM mobile_receipts WHERE device_id=? AND request_id=? FOR UPDATE", id, v.key).Scan(&linked) != nil {
		mobileFail(w)
		return false
	}
	if !linked.Valid {
		return true
	}
	var detail []byte
	var name string
	err = tx.QueryRow("SELECT filename,rule_detail FROM events WHERE id=? AND device_id=?", linked.Int64, id).Scan(&name, &detail)
	if err == sql.ErrNoRows {
		http.Error(w, "Record removed", 410)
		return false
	}
	if err != nil {
		mobileFail(w)
		return false
	}
	reply(w, map[string]any{"id": linked.Int64, "filename": name, "rule": json.RawMessage(detail), "duplicate": true})
	return false
}
