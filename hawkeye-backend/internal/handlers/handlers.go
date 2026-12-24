package handlers

import (
	"crypto/rand"
	"database/sql"
	"embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"hawkeye/internal/analysis"
	"hawkeye/internal/config"
	"hawkeye/internal/database"
	"hawkeye/internal/models"
	"hawkeye/internal/security"
	"hawkeye/internal/storage"
	"hawkeye/internal/stream"
	"html/template"
	"io"
	"io/ioutil"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type sessionInfo struct {
	CSRF    string
	Expires time.Time
}

const (
	sessionCookieName = "session"
	csrfCookieName    = "csrf"
	sessionTTL        = 24 * time.Hour
)

var (
	sessionMu sync.RWMutex
	sessions  = map[string]sessionInfo{}
)

var serverStart = time.Now()

type rateWindow struct {
	start time.Time
	count int
}

type rateLimiter struct {
	mu     sync.Mutex
	limit  int
	window time.Duration
	items  map[string]*rateWindow
}

var uploadLimiter = newRateLimiter(60, time.Minute)
var previewLimiter = newRateLimiter(360, time.Minute)

// 模板系统
var templates embed.FS

func SetTemplates(fs embed.FS) {
	templates = fs
}

func renderTemplate(w http.ResponseWriter, tmplName string, data interface{}) {
	t, err := template.ParseFS(templates, "templates/"+tmplName)
	if err != nil {
		http.Error(w, "Template Error: "+err.Error(), 500)
		return
	}
	t.Execute(w, data)
}

//页面 Handlers

func SplashHandler(w http.ResponseWriter, r *http.Request) {
	renderTemplate(w, "splash.html", nil)
}

func LoginHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method == "GET" {
		renderTemplate(w, "login.html", nil)
		return
	}
	var c struct {
		Username string
		Password string
	}
	json.NewDecoder(r.Body).Decode(&c)
	config.ConfigMu.RLock()
	u := config.AppConfig.AdminUser
	p := config.AppConfig.AdminPass
	config.ConfigMu.RUnlock()
	if c.Username == u && security.VerifyPassword(p, c.Password) {
		sessionToken := newToken(32)
		csrfToken := newToken(16)
		sessionMu.Lock()
		sessions[sessionToken] = sessionInfo{CSRF: csrfToken, Expires: time.Now().Add(sessionTTL)}
		sessionMu.Unlock()
		setSessionCookies(w, r, sessionToken, csrfToken)
		fmt.Fprint(w, "OK")
	} else {
		http.Error(w, "Fail", 401)
	}
}

func LogoutHandler(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(sessionCookieName); err == nil {
		sessionMu.Lock()
		delete(sessions, c.Value)
		sessionMu.Unlock()
	}
	clearSessionCookies(w, r)
	http.Redirect(w, r, "/login", 302)
}

func AppHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	renderTemplate(w, "desk.html", nil)
}

func ManageHandler(development bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		config.ConfigMu.RLock()
		defer config.ConfigMu.RUnlock()
		renderTemplate(w, "app.html", struct {
			models.Config
			Mobile      bool
			Development bool
		}{config.AppConfig, mobileEnabled, development})
	}
}

func CameraHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; object-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'self'; base-uri 'none'")
	renderTemplate(w, "camera.html", nil)
}

//中间件

func AuthMiddleware(n http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		_, ok := getSession(r)
		if !ok {
			http.Redirect(w, r, "/login", 302)
			return
		}
		n(w, r)
	}
}

//API Handlers

func StreamHandler(w http.ResponseWriter, r *http.Request) {
	if _, ok := getSession(r); !ok && !requireDeviceKey(w, r) {
		return
	}
	devID := r.URL.Query().Get("device_id")
	if devID != "" && !isSafeDeviceID(devID) {
		http.Error(w, "Invalid device", 400)
		return
	}
	if devID == "" {
		devID = "CAM-01"
	}
	// A dashboard thumbnail waits only for a new preview, never for evidence.
	// Release the browser connection even when the source disappears.
	if r.URL.Query().Get("once") == "1" {
		w.Header().Set("Cache-Control", "no-store")
		key := "/preview/" + devID
		ch := stream.AddViewer(key)
		defer stream.RemoveViewer(key, ch)
		timer := time.NewTimer(2500 * time.Millisecond)
		defer timer.Stop()
		select {
		case <-r.Context().Done():
			return
		case <-timer.C:
			w.WriteHeader(http.StatusNoContent)
		case data := <-ch:
			w.Header().Set("Content-Type", http.DetectContentType(data))
			w.Write(data)
		}
		return
	}
	w.Header().Set("Content-Type", "multipart/x-mixed-replace; boundary=frame")
	ch := stream.AddViewer(devID)
	defer stream.RemoveViewer(devID, ch)

	w.Header().Set("Cache-Control", "no-store")
	controller := http.NewResponseController(w)
	tick := time.NewTicker(10 * time.Second)
	defer tick.Stop()
	_, sessionBound := getSession(r)
	for {
		if err := controller.SetWriteDeadline(time.Now().Add(20 * time.Second)); err != nil {
			return
		}
		select {
		case <-r.Context().Done():
			return
		case <-tick.C:
			if _, valid := getSession(r); sessionBound && !valid {
				return
			}
		case imgData, ok := <-ch:
			if _, valid := getSession(r); sessionBound && !valid {
				return
			}
			if !ok {
				return
			}
			if _, err := fmt.Fprintf(w, "--frame\r\nContent-Type: image/jpeg\r\nContent-Length: %d\r\n\r\n", len(imgData)); err != nil {
				return
			}
			if _, err := w.Write(imgData); err != nil {
				return
			}
			if _, err := w.Write([]byte("\r\n")); err != nil || controller.Flush() != nil {
				return
			}
		}
	}
}

func AlertSubscribeHandler(w http.ResponseWriter, r *http.Request) {
	if _, ok := getSession(r); ok {
		stream.AlertBroker.ServeChecked(w, r, func() bool { _, valid := getSession(r); return valid })
	} else if requireDeviceKey(w, r) {
		stream.AlertBroker.ServeHTTP(w, r)
	}
}

func UploadHandler(w http.ResponseWriter, r *http.Request) {
	upload(w, r, false, "")
}

// DevelopmentUploadHandler uses the normal authentication and storage path
// but never adds a job to the live AI queue. Only cmd/dev registers it.
func DevelopmentUploadHandler(w http.ResponseWriter, r *http.Request) {
	upload(w, r, true, "")
}

func upload(w http.ResponseWriter, r *http.Request, development bool, bound string) {
	if r.Method != "POST" {
		http.Error(w, "Method not allowed", 405)
		return
	}
	if bound != "" {
		// Only the restricted TLS listener supplies an authenticated device ID.
	} else if r.Header.Get("X-Device-Key") != "" {
		if !requireDeviceKey(w, r) {
			return
		}
	} else if !requireCSRF(w, r) {
		return
	}
	preview := r.URL.Path == "/api/preview"
	limiter := uploadLimiter
	if preview {
		limiter = previewLimiter
	}
	identity := getClientIP(r)
	if bound != "" {
		identity = bound
	}
	if !limiter.Allow(identity) {
		w.Header().Set("Retry-After", "60")
		http.Error(w, "Too Many Requests", 429)
		return
	}
	limit := int64(10 << 20)
	if preview {
		limit = 1 << 20
	}
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	if err := r.ParseMultipartForm(10 << 20); err != nil {
		http.Error(w, "Payload too large", 413)
		return
	}
	file, _, err := r.FormFile("image")
	if err != nil {
		http.Error(w, "Missing image", 400)
		return
	}
	defer file.Close()
	imgData, err := ioutil.ReadAll(io.LimitReader(file, 10<<20))
	if err != nil {
		http.Error(w, "Read image failed", 400)
		return
	}
	if !isSupportedImage(imgData) {
		http.Error(w, "Unsupported image", 415)
		return
	}
	deviceID := r.FormValue("device_id")
	if deviceID == "" {
		deviceID = "CAM-01"
	}
	if !isSafeDeviceID(deviceID) {
		http.Error(w, "Invalid device_id", 400)
		return
	}
	if (bound != "" && deviceID != bound) || (bound == "" && strings.HasPrefix(strings.ToUpper(deviceID), "MOB-")) {
		http.Error(w, "Device binding required", 403)
		return
	}
	mode := r.FormValue("mode")
	tags := ""
	if development {
		tags = r.FormValue("replay")
		if len(tags) > 255 || (tags != "" && !json.Valid([]byte(tags))) {
			http.Error(w, "Invalid replay metadata", http.StatusBadRequest)
			return
		}
	}

	now := time.Now().In(models.CstZone)
	var request mobileReceipt
	if bound != "" && !preview {
		if mode == "stream" {
			http.Error(w, "Use preview route", 400)
			return
		}
		request, err = receipt(r, now)
		if err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
	}
	decision, err := schedule.Decide(now, r.FormValue("capture_source"), r.FormValue("person_count"), tags)
	if err != nil {
		http.Error(w, err.Error(), 400)
		return
	}
	var simulated analysis.Result
	if m := r.FormValue("simulate"); m != "" {
		var ok bool
		if development {
			simulated, ok = analysis.Simulate(m)
		}
		if !ok {
			http.Error(w, "Invalid simulation", 400)
			return
		}
		decision.Simulation = m
	}
	var enabled int
	if err := database.DB.QueryRow("SELECT enabled FROM devices WHERE id=?", deviceID).Scan(&enabled); err != nil && err != sql.ErrNoRows {
		mobileFail(w)
		return
	} else if err == nil && enabled == 0 {
		http.Error(w, "Device disabled", 403)
		return
	}

	if _, err := database.DB.Exec("INSERT INTO devices (id, last_seen, enabled) VALUES (?,?,1) ON DUPLICATE KEY UPDATE last_seen=VALUES(last_seen)", deviceID, now); err != nil {
		http.Error(w, "Device update failed", 500)
		log.Println("device upsert failed:", err)
		return
	}

	// 1. 广播流
	stream.BroadcastFrame(deviceID, imgData)

	// 2. 纯流模式，不保存
	if preview || mode == "stream" {
		stream.BroadcastPreview(deviceID, imgData)
		return
	}

	// An acknowledged capture, its receipt, tasks and history commit together.
	tx, err := database.DB.BeginTx(r.Context(), nil)
	if err != nil {
		mobileFail(w)
		return
	}
	defer tx.Rollback()
	if bound != "" && !request.reserve(w, tx, bound) {
		return
	}
	// 3. 抓拍模式：保存到硬盘和数据库
	n := fmt.Sprintf("%s_%s_evidence.jpg", now.Format("20060102-150405.000000000"), security.NewToken(4))
	if err := storage.SaveImage(n, imgData); err != nil {
		http.Error(w, "Write image failed", 500)
		log.Println("image write failed:", err)
		return
	}
	var p provider
	state, reason, answer := "skipped", "", ""
	if development {
		if decision.Simulation != "" {
			answer, reason = simulated.Text, simulated.Failure
			state = "done"
			if reason != "" {
				state = "failed"
			}
		}
	} else {
		p, reason = currentProvider()
		if reason == "" {
			state = "queued"
		}
	}
	detail, _ := json.Marshal(decision)
	result, err := tx.Exec("INSERT INTO events (filename,capture_time,device_id,analysis_status,tags,rule_detail,analysis_error,ai_analysis) VALUES (?,?,?,?,?,?,?,?)", n, now, deviceID, state, tags, string(detail), reason, answer)
	if err != nil {
		http.Error(w, "Event insert failed", 500)
		log.Println("event insert failed:", err)
		_ = storage.RemoveImage(n)
		return
	}

	id, err := result.LastInsertId()
	if err == nil {
		err = initialTasks(tx, id, decision, development, state, reason, p)
	}
	if err == nil && bound != "" {
		_, err = tx.Exec("UPDATE mobile_receipts SET event_id=? WHERE device_id=? AND request_id=?", id, bound, request.key)
	}
	if err != nil {
		_ = storage.RemoveImage(n)
		mobileFail(w)
		return
	}
	// Unknown commit outcome: never delete possibly committed evidence.
	if err = tx.Commit(); err != nil {
		mobileFail(w)
		return
	}
	publishAlert(id, deviceID, n, now, decision, development)
	if state == "queued" {
		wake(analysisWake)
	}
	if !development && decision.Status == "alert" {
		wake(noticeWake)
	}

	if development || bound != "" || r.Header.Get("Accept") == "application/json" {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"id": id, "filename": n, "rule": decision})
		return
	}
	fmt.Fprintf(w, "OK")
}

func EventsAPIHandler(w http.ResponseWriter, r *http.Request) {
	query := "SELECT id, IFNULL(filename,''), capture_time, IFNULL(ai_analysis, ''), IFNULL(device_id, 'CAM-01'), IFNULL(status, 'open'), IFNULL(tags, ''), IFNULL(analysis_status, 'pending'), IFNULL(analysis_error, ''), IFNULL(analysis_attempts, 0),rule_detail FROM events WHERE 1=1"
	args := []interface{}{}
	if r.URL.Query().Get("alerts") == "open" {
		query += " AND JSON_UNQUOTE(JSON_EXTRACT(rule_detail,'$.status'))='alert' AND COALESCE(status,'open')<>'closed'"
	}
	if status := strings.TrimSpace(r.URL.Query().Get("status")); status != "" {
		query += " AND status=?"
		args = append(args, status)
	}
	if deviceID := strings.TrimSpace(r.URL.Query().Get("device_id")); deviceID != "" {
		query += " AND device_id=?"
		args = append(args, deviceID)
	}
	if q := strings.TrimSpace(r.URL.Query().Get("q")); q != "" {
		query += " AND (filename LIKE ? OR ai_analysis LIKE ? OR tags LIKE ?)"
		like := "%" + q + "%"
		args = append(args, like, like, like)
	}
	query += " ORDER BY id DESC LIMIT 100"
	rows, err := database.DB.Query(query, args...)
	if err != nil {
		http.Error(w, "Query failed", 500)
		log.Println("events query failed:", err)
		return
	}
	defer rows.Close()
	var events []models.Event
	for rows.Next() {
		var e models.Event
		var t sql.NullTime
		var rule []byte
		if err := rows.Scan(&e.ID, &e.Filename, &t, &e.AIAnalysis, &e.DeviceID, &e.Status, &e.Tags, &e.AnalysisStatus, &e.AnalysisError, &e.AnalysisAttempts, &rule); err != nil {
			http.Error(w, "Event decode failed", 500)
			return
		}
		e.Rule = rule
		e.CaptureTime = "时间不详"
		if t.Valid && !t.Time.IsZero() {
			e.CaptureTime = t.Time.In(models.CstZone).Format("2006-01-02 15:04:05")
		}
		events = append(events, e)
	}
	if rows.Err() != nil {
		http.Error(w, "Event read failed", 500)
		return
	}
	if events == nil {
		events = []models.Event{}
	}
	json.NewEncoder(w).Encode(models.APIResponse{Count: len(events), Events: events})
}

func DevicesAPIHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	rows, err := database.DB.QueryContext(r.Context(), "SELECT d.id, d.last_seen, d.enabled, (SELECT filename FROM events e2 WHERE e2.device_id = d.id ORDER BY capture_time DESC LIMIT 1) as last_image FROM devices d ORDER BY d.last_seen DESC")
	if err != nil {
		http.Error(w, "Device status unavailable", 503)
		return
	}
	defer rows.Close()
	var devices []models.DeviceInfo
	for rows.Next() {
		var d models.DeviceInfo
		var t sql.NullTime
		var lastImage sql.NullString
		var enabled int
		if rows.Scan(&d.ID, &t, &enabled, &lastImage) != nil {
			http.Error(w, "Device status unavailable", 503)
			return
		}
		if t.Valid {
			d.LastActive = t.Time.In(models.CstZone).Format("2006-01-02 15:04:05")
		}
		if lastImage.Valid {
			d.LastImage = lastImage.String
		}
		d.Enabled = enabled == 1
		d.PreviewLive = d.Enabled && stream.PreviewLive(d.ID)
		devices = append(devices, d)
	}
	if rows.Err() != nil {
		http.Error(w, "Device status unavailable", 503)
		return
	}
	if devices == nil {
		devices = []models.DeviceInfo{}
	}
	json.NewEncoder(w).Encode(devices)
}

func SettingsHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "405", 405)
		return
	}
	if !requireCSRF(w, r) {
		return
	}
	var c models.Config
	if err := json.NewDecoder(r.Body).Decode(&c); err != nil {
		http.Error(w, "Bad Request", 400)
		return
	}
	config.UpdateConfig(func(cfg *models.Config) {
		cfg.AIEndpoint = c.AIEndpoint
		if c.AIKey != "" && c.AIKey != config.DefaultKey {
			cfg.AIKey = c.AIKey
		}
		cfg.AIModel = c.AIModel
		if c.DingWebhook != "" {
			cfg.DingWebhook = c.DingWebhook
		}
		if c.DeviceKey != "" {
			cfg.DeviceKey = c.DeviceKey
		}
		if c.AlertKeywords != "" {
			cfg.AlertKeywords = c.AlertKeywords
		}
		if c.UploadRetentionDays > 0 {
			cfg.UploadRetentionDays = c.UploadRetentionDays
		}
	})
	fmt.Fprint(w, `{"status":"ok"}`)
}

func DeleteDeviceHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "405", 405)
		return
	}
	if !requireCSRF(w, r) {
		return
	}
	devID := r.URL.Query().Get("device_id")
	if strings.HasPrefix(strings.ToUpper(devID), "MOB-") {
		http.Error(w, "Revoke in pairing instead", 403)
		return
	}
	if !isSafeDeviceID(devID) {
		http.Error(w, "Invalid device_id", 400)
		return
	}
	// Removing a node must never erase its evidence.
	res, err := database.DB.Exec("DELETE FROM devices WHERE id=? AND NOT EXISTS (SELECT 1 FROM events WHERE device_id=?)", devID, devID)
	if err != nil {
		http.Error(w, "device deletion failed", 500)
		return
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		http.Error(w, "device missing or still has evidence", 409)
		return
	}
	fmt.Fprint(w, "OK")
}

func AvatarUploadHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "405", 405)
		return
	}
	if !requireCSRF(w, r) {
		return
	}
	r.ParseMultipartForm(10 << 20)
	f, h, e := r.FormFile("avatar")
	if e != nil {
		return
	}
	defer f.Close()
	os.MkdirAll("./uploads/avatars", 0755)
	n := fmt.Sprintf("avatar_%d%s", time.Now().Unix(), filepath.Ext(h.Filename))
	d, _ := os.Create("./uploads/avatars/" + n)
	defer d.Close()
	io.Copy(d, f)
	config.UpdateConfig(func(cfg *models.Config) {
		cfg.Avatar = n
	})
	json.NewEncoder(w).Encode(map[string]string{"status": "ok", "url": "/uploads/avatars/" + n})
}

func UpdateProfileHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "405", 405)
		return
	}
	if !requireCSRF(w, r) {
		return
	}
	var d struct {
		Username string
		Password string
	}
	json.NewDecoder(r.Body).Decode(&d)
	config.UpdateConfig(func(cfg *models.Config) {
		if d.Username != "" {
			cfg.AdminUser = d.Username
		}
		if d.Password != "" {
			cfg.AdminPass = security.HashPassword(d.Password)
		}
	})
	json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
}

//AI与报警

func AnalyzeHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if r.Method != "POST" {
		http.Error(w, "405", 405)
		return
	}
	if !requireCSRF(w, r) {
		return
	}
	var payload struct {
		Filename string `json:"filename"`
	}
	_ = json.NewDecoder(r.Body).Decode(&payload)
	fname := payload.Filename
	if fname == "" {
		fname = r.URL.Query().Get("filename")
	}
	if !isSafeFilename(fname) {
		http.Error(w, "Invalid filename", 400)
		return
	}

	if _, why := currentProvider(); why != "" {
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(models.AnalysisResponse{Error: why})
		return
	}
	retryAnalysis(w, r, fname)
}

func EventsUpdateHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "405", 405)
		return
	}
	if !requireCSRF(w, r) {
		return
	}
	var payload struct {
		Filename string `json:"filename"`
		Status   string `json:"status"`
		Tags     string `json:"tags"`
	}
	if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
		http.Error(w, "Bad Request", 400)
		return
	}
	if !isSafeFilename(payload.Filename) {
		http.Error(w, "Invalid filename", 400)
		return
	}
	updateEvent(w, r, payload.Filename, payload.Status, payload.Tags)
}

func HealthHandler(w http.ResponseWriter, r *http.Request) {
	_, ai := currentProvider()
	if ai == "" {
		ai = "cloud"
	}
	status := "ok"
	var backlog int
	if database.DB == nil || database.DB.QueryRowContext(r.Context(), "SELECT COUNT(*) FROM event_tasks WHERE state IN ('queued','processing')").Scan(&backlog) != nil {
		status = "db_error"
	}
	json.NewEncoder(w).Encode(map[string]interface{}{
		"status":  status,
		"uptime":  int(time.Since(serverStart).Seconds()),
		"queue":   backlog,
		"version": models.Version, "ai": ai,
	})
}

func requireDeviceKey(w http.ResponseWriter, r *http.Request) bool {
	config.ConfigMu.RLock()
	deviceKey := config.AppConfig.DeviceKey
	config.ConfigMu.RUnlock()
	if deviceKey == "" {
		http.Error(w, "Device key is not configured", 503)
		return false
	}
	provided := r.Header.Get("X-Device-Key")
	if provided != deviceKey {
		http.Error(w, "Unauthorized", 401)
		return false
	}
	return true
}

func getClientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func newRateLimiter(limit int, window time.Duration) *rateLimiter {
	return &rateLimiter{limit: limit, window: window, items: map[string]*rateWindow{}}
}

func (rl *rateLimiter) Allow(key string) bool {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	win, ok := rl.items[key]
	if !ok || time.Since(win.start) > rl.window {
		rl.items[key] = &rateWindow{start: time.Now(), count: 1}
		return true
	}
	if win.count >= rl.limit {
		return false
	}
	win.count++
	return true
}

func isSafeFilename(name string) bool {
	if name == "" {
		return false
	}
	if strings.Contains(name, "..") {
		return false
	}
	return filepath.Base(name) == name
}

func isSafeDeviceID(id string) bool {
	if id == "" || len(id) > 50 {
		return false
	}
	for _, r := range id {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == ':' {
			continue
		}
		return false
	}
	return true
}

func isSupportedImage(data []byte) bool {
	if len(data) < 512 {
		return false
	}
	mime := http.DetectContentType(data[:512])
	return mime == "image/jpeg" || mime == "image/png" || mime == "image/webp"
}

func getSession(r *http.Request) (sessionInfo, bool) {
	c, err := r.Cookie(sessionCookieName)
	if err != nil || c.Value == "" {
		return sessionInfo{}, false
	}
	sessionMu.RLock()
	s, ok := sessions[c.Value]
	sessionMu.RUnlock()
	if !ok || time.Now().After(s.Expires) {
		return sessionInfo{}, false
	}
	return s, true
}

func requireCSRF(w http.ResponseWriter, r *http.Request) bool {
	session, ok := getSession(r)
	if !ok {
		http.Error(w, "Unauthorized", 401)
		return false
	}
	if r.Header.Get("X-CSRF-Token") != session.CSRF {
		http.Error(w, "CSRF invalid", 403)
		return false
	}
	return true
}

func setSessionCookies(w http.ResponseWriter, r *http.Request, sessionToken string, csrfToken string) {
	secure := r.TLS != nil
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    sessionToken,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   secure,
		MaxAge:   int(sessionTTL.Seconds()),
	})
	http.SetCookie(w, &http.Cookie{
		Name:     csrfCookieName,
		Value:    csrfToken,
		Path:     "/",
		HttpOnly: false,
		SameSite: http.SameSiteLaxMode,
		Secure:   secure,
		MaxAge:   int(sessionTTL.Seconds()),
	})
}

func clearSessionCookies(w http.ResponseWriter, r *http.Request) {
	secure := r.TLS != nil
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   secure,
		MaxAge:   -1,
	})
	http.SetCookie(w, &http.Cookie{
		Name:     csrfCookieName,
		Value:    "",
		Path:     "/",
		HttpOnly: false,
		SameSite: http.SameSiteLaxMode,
		Secure:   secure,
		MaxAge:   -1,
	})
}

func newToken(size int) string {
	b := make([]byte, size)
	if _, err := rand.Read(b); err != nil {
		return fmt.Sprintf("fallback-%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(b)
}

func StartRetentionWorker() {
	cleanupOldUploads()
	ticker := time.NewTicker(24 * time.Hour)
	defer ticker.Stop()
	for range ticker.C {
		cleanupOldUploads()
	}
}

func cleanupOldUploads() {
	config.ConfigMu.RLock()
	days := config.AppConfig.UploadRetentionDays
	config.ConfigMu.RUnlock()
	if days <= 0 {
		return
	}
	cutoff := time.Now().In(models.CstZone).AddDate(0, 0, -days)
	rows, err := database.DB.Query("SELECT filename FROM events WHERE capture_time < ?", cutoff)
	if err != nil {
		log.Println("retention query failed:", err)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var filename string
		if err := rows.Scan(&filename); err == nil && isSafeFilename(filename) {
			_ = storage.RemoveImage(filename)
		}
	}
	if _, err := database.DB.Exec("DELETE FROM events WHERE capture_time < ?", cutoff); err != nil {
		log.Println("retention delete failed:", err)
	}
}
