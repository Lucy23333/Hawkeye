package handlers

import (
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

	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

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

var loginLimiter = newRateLimiter(12, time.Minute)

func LoginHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	if r.Method == "GET" {
		renderTemplate(w, "login.html", nil)
		return
	}
	if r.Method != "POST" {
		http.Error(w, "POST required", 405)
		return
	}
	if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		http.Error(w, "Forbidden", 403)
		return
	}
	ip := getClientIP(r)
	if !loginLimiter.Allow(ip) {
		w.Header().Set("Retry-After", "60")
		http.Error(w, "Too many attempts", 429)
		return
	}
	var c struct{ Username, Password string }
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&c) != nil || c.Username == "" || c.Password == "" {
		http.Error(w, "Invalid login", 400)
		return
	}
	s, err := loginIdentity(r.Context(), c.Username, c.Password)
	if err == sql.ErrNoRows {
		http.Error(w, "Fail", 401)
		return
	}
	if err != nil {
		mobileFail(w)
		return
	}
	loginLimiter.mu.Lock()
	delete(loginLimiter.items, ip)
	loginLimiter.mu.Unlock()
	actor(r, s.role(), s.Username)
	token := security.NewToken(32)
	s.CSRF = security.NewToken(16)
	if token == "" || s.CSRF == "" {
		mobileFail(w)
		return
	}
	now := time.Now()
	s.Expires = now.Add(sessionTTL)
	sessionMu.Lock()
	if c, err := r.Cookie(sessionCookieName); err == nil {
		delete(sessions, c.Value)
	}
	for key, v := range sessions {
		if !now.Before(v.Expires) {
			delete(sessions, key)
		}
	}
	sessions[token] = s
	sessionMu.Unlock()
	setSessionCookies(w, r, token, s.CSRF)
	fmt.Fprint(w, "OK")
}

func LogoutHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		http.Error(w, "POST required", 405)
		return
	}
	if !requireCSRF(w, r) {
		return
	}
	c, _ := r.Cookie(sessionCookieName)
	sessionMu.Lock()
	delete(sessions, c.Value)
	sessionMu.Unlock()
	clearSessionCookies(w, r)
	w.WriteHeader(http.StatusNoContent)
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
			Mobile       bool
			Development  bool
			Verification bool
			Clips        bool
			RuleStudio   bool
		}{config.AppConfig, mobileEnabled, development, verificationEnabled, clipsEnabled, ruleStudioEnabled})
	}
}

func CameraHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Security-Policy", "default-src 'self'; object-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; frame-ancestors 'self'; base-uri 'none'")
	id := r.URL.Query().Get("id")
	if id == "" {
		id = "WEB-01"
	}
	renderCamera(w, id, "")
}

//中间件

func AuthMiddleware(n http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		s, ok := getSession(r)
		if !ok {
			if r.URL.Path == "/api/session" {
				http.Error(w, "Unauthorized", 401)
				return
			}
			http.Redirect(w, r, "/login", 302)
			return
		}
		if !s.permits(r.URL.Path) {
			http.Error(w, "Forbidden", 403)
			return
		}
		n(w, r)
	}
}

//API Handlers

func StreamHandler(w http.ResponseWriter, r *http.Request) {
	s, ok := getSession(r)
	if !ok {
		http.Error(w, "Unauthorized", 401)
		return
	}
	if !s.permits("/api/stream") {
		http.Error(w, "Forbidden", 403)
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
	if !s.allowsDevice(devID) {
		http.Error(w, "Forbidden", 403)
		return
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
			if _, ok := getSession(r); !ok {
				http.Error(w, "Unauthorized", 401)
				return
			}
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

	for {
		if err := controller.SetWriteDeadline(time.Now().Add(20 * time.Second)); err != nil {
			return
		}
		select {
		case <-r.Context().Done():
			return
		case <-tick.C:
			if _, valid := getSession(r); !valid {
				return
			}
		case imgData, ok := <-ch:
			if _, valid := getSession(r); !valid {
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
	s, ok := getSession(r)
	if !ok {
		http.Error(w, "Unauthorized", 401)
		return
	}
	if !s.permits("/api/events/subscribe") {
		http.Error(w, "Forbidden", 403)
		return
	}
	stream.AlertBroker.ServeFiltered(w, r, func() bool { _, ok := getSession(r); return ok }, func(msg string) bool {
		if s.role() == "admin" {
			return true
		}
		var payload struct {
			Device string `json:"device_id"`
		}
		return json.Unmarshal([]byte(msg), &payload) == nil && s.allowsDevice(payload.Device)
	})
}

func UploadHandler(w http.ResponseWriter, r *http.Request) {
	upload(w, r, false, "")
}

// DevelopmentUploadHandler uses the normal authentication and storage path
// but never adds a job to the live AI queue. Only cmd/dev registers it.
func DevelopmentUploadHandler(w http.ResponseWriter, r *http.Request) {
	upload(w, r, true, "")
}

// Only the disposable Mac fixture requests timings. Never trust forwarded addresses.
func timingFixture(r *http.Request) bool {
	return r.Header.Get("X-Hawkeye-Timing") == "1" &&
		os.Getenv("HAWKEYE_MAC_FIXTURE") == "1" && os.Getenv("HAWKEYE_ADDR") == "127.0.0.1:18081" &&
		strings.HasPrefix(r.RemoteAddr, "127.0.0.1:")
}

func upload(w http.ResponseWriter, r *http.Request, development bool, bound string) {
	uploadWithClock(w, r, development, bound, time.Now)
}

func uploadWithClock(w http.ResponseWriter, r *http.Request, development bool, bound string, clock func() time.Time) {
	if r.Method != "POST" {
		http.Error(w, "Method not allowed", 405)
		return
	}
	var principal uploadPrincipal
	if bound == "" {
		var ok bool
		principal, ok = authorizeCapture(w, r)
		if !ok {
			return
		}
	} else {
		actor(r, "mobile", bound)
		resource(r, "device", bound)
	}
	preview := r.URL.Path == "/api/preview"
	limiter := uploadLimiter
	if preview {
		limiter = previewLimiter
	}
	identity := getClientIP(r)
	if principal.ID != "" {
		identity = "device:" + principal.ID
	}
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
	imgData, err := io.ReadAll(io.LimitReader(file, 10<<20))
	if err != nil {
		http.Error(w, "Read image failed", 400)
		return
	}
	if imageFormat(imgData) == "" {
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
	if (bound != "" && deviceID != bound) || (bound == "" && !principal.allows(deviceID)) {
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

	now := clock().In(models.CstZone)
	var request mobileReceipt
	_, hasID := r.Form["request_id"]
	_, hasTime := r.Form["captured_ms"]
	numbered := hasID || hasTime
	if mode == "stream" && (bound != "" || numbered) {
		http.Error(w, "Use preview route", 400)
		return
	}
	reliable := !preview && numbered && CaptureEnabled()
	if !preview && (bound != "" || numbered) {
		if bound == "" && !reliable {
			http.Error(w, "Receipts disabled", 503)
			return
		}
		if len(r.Form["request_id"]) != 1 || len(r.Form["captured_ms"]) != 1 {
			http.Error(w, "Expected one id and time", 400)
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
	if !touchDevice(w, r, deviceID, now) {
		return
	}
	timing := timingFixture(r)
	if timing {
		w.Header().Set("X-Fixture-Body-Bytes", fmt.Sprint(r.ContentLength))
	}
	if preview || mode == "stream" {
		stream.BroadcastFrame(deviceID, imgData)
		stream.BroadcastPreview(deviceID, imgData)
		return
	}
	if len(r.Form["observation"]) > 1 || decision.Evaluate(policies[deviceID], r.FormValue("observation")) != nil {
		http.Error(w, "Invalid observation", 400)
		return
	}
	captureTimes(&decision, request.captured, now, schedule)
	if !numbered {
		legacyUploads.Add(1)
	}

	var txStart, writeStart, commitStart time.Time
	if timing {
		txStart = time.Now()
	}
	// An acknowledged capture, its receipt, tasks and history commit together.
	tx, err := database.DB.BeginTx(r.Context(), nil)
	if err != nil {
		mobileFail(w)
		return
	}
	defer tx.Rollback()
	if reliable && !request.reserveCapture(w, tx, deviceID, payloadHash(r, imgData, request.captured, tags), now.UnixMilli()) {
		return
	}
	// Keep the old phone ledger usable by both old and upgraded servers.
	if bound != "" && !request.reserve(w, tx, bound) {
		return
	}
	if status, _ := storageStatus(); status == "low" || status == "unavailable" {
		http.Error(w, "Evidence storage unavailable", 507)
		return
	}
	n := fmt.Sprintf("%s_%s_evidence.jpg", now.Format("20060102-150405.000000000"), security.NewToken(16))
	if err := storage.StageImage(n, imgData); err != nil {
		http.Error(w, "Write image failed", 507)
		log.Print("evidence write failed")
		return
	}
	// A COMMIT error is ambiguous. Leave the journal intact until startup.
	outcomeKnown, committed := true, false
	defer func() {
		if outcomeKnown {
			if e := storage.FinishImage(n, committed); e != nil {
				log.Print("evidence reconciliation pending")
			}
		}
	}()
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
	if timing {
		writeStart = time.Now()
	}
	previous, review, err := previousAlert(tx, deviceID, decision)
	if err != nil {
		mobileFail(w)
		return
	}
	result, err := tx.Exec("INSERT INTO events (filename,capture_time,device_id,analysis_status,tags,rule_detail,analysis_error,ai_analysis) VALUES (?,?,?,?,?,?,?,?)", n, now, deviceID, state, tags, nil, reason, answer)
	if err != nil {
		http.Error(w, "Event insert failed", 500)
		log.Print("event insert failed")
		return
	}

	id, err := result.LastInsertId()
	if err == nil {
		decision.Group(id, previous)
		decision.DecidedMS = clock().UnixMilli()
		if decision.Incident == id {
			review = "open"
		}
		var detail []byte
		detail, err = json.Marshal(decision)
		if err == nil {
			_, err = tx.Exec("UPDATE events SET rule_detail=?,status=? WHERE id=?", string(detail), review, id)
		}
	}
	if err == nil {
		err = initialTasks(tx, id, decision, development, state, reason, p)
	}
	if err == nil && numbered {
		err = request.link(tx, deviceID, id, bound != "", reliable)
	}
	if err != nil {
		mobileFail(w)
		return
	}
	outcomeKnown = false
	if timing {
		commitStart = time.Now()
	}
	if err = tx.Commit(); err != nil {
		mobileFail(w)
		return
	}
	outcomeKnown, committed = true, true
	if timing {
		done := time.Now()
		ms := func(from time.Time) float64 { return float64(done.Sub(from)) / float64(time.Millisecond) }
		w.Header().Set("Server-Timing", fmt.Sprintf("transaction;dur=%.3f, persist;dur=%.3f, commit;dur=%.3f",
			ms(txStart), ms(writeStart), ms(commitStart)))
	}
	stream.BroadcastFrame(deviceID, imgData)
	publishAlert(id, deviceID, n, now, decision, development)
	if state == "queued" {
		wake(analysisWake)
	}
	if !development && decision.Notify() {
		wake(noticeWake)
	}

	if development || numbered || r.Header.Get("Accept") == "application/json" {
		resp := map[string]any{"id": id, "filename": n, "rule": decision}
		if numbered {
			resp["request_id"] = hex.EncodeToString(request.key)
			resp["duplicate"] = false
		}
		reply(w, resp)
		return
	}
	fmt.Fprintf(w, "OK")
}

func EventsAPIHandler(w http.ResponseWriter, r *http.Request) {
	query := "SELECT id, IFNULL(filename,''), capture_time, IFNULL(ai_analysis, ''), IFNULL(device_id, 'CAM-01'), IFNULL(status, 'open'), IFNULL(tags, ''), IFNULL(analysis_status, 'pending'), IFNULL(analysis_error, ''), IFNULL(analysis_attempts, 0),rule_detail," + reviewSeqSQL + " FROM events WHERE 1=1"
	s, ok := getSession(r)
	if !ok {
		http.Error(w, "Unauthorized", 401)
		return
	}
	filter, args := s.scope("device_id")
	query += filter
	if r.URL.Query().Get("alerts") == "open" {
		// One pending card per incident. The full list still shows every image.
		query += " AND id IN (SELECT MAX(id) FROM events WHERE JSON_UNQUOTE(JSON_EXTRACT(rule_detail,'$.status'))='alert' AND COALESCE(status,'open')<>'closed'" + filter + " GROUP BY " + incidentSQL + ")"
		args = append(args, args...)
	}
	if status := strings.TrimSpace(r.URL.Query().Get("status")); status == "pending" {
		query += " AND COALESCE(status,'open')<>'closed'"
	} else if status != "" {
		query += " AND status=?"
		args = append(args, status)
	}
	if deviceID := strings.TrimSpace(r.URL.Query().Get("device_id")); deviceID != "" {
		query += " AND device_id=?"
		args = append(args, deviceID)
	}
	if q := strings.TrimSpace(r.URL.Query().Get("q")); q != "" {
		if s.role() == "viewer" {
			http.Error(w, "Forbidden", 403)
			return
		}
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
		var seq int64
		if err := rows.Scan(&e.ID, &e.Filename, &t, &e.AIAnalysis, &e.DeviceID, &e.Status, &e.Tags, &e.AnalysisStatus, &e.AnalysisError, &e.AnalysisAttempts, &rule, &seq); err != nil {
			http.Error(w, "Event decode failed", 500)
			return
		}
		var single bool
		e.Rule, single = decodeRule(rule)
		// Grouped reviews need the full membership snapshot from history.
		if single && s.role() != "viewer" && e.Status == "open" {
			id := int64(e.ID)
			e.QuickRevision = reviewRevision(id, e.Status, seq, []int64{id})
		}
		if s.role() == "viewer" {
			e.Filename, e.Tags, e.AIAnalysis, e.AnalysisError = "", "", "", ""
			var public struct {
				Status string `json:"status"`
			}
			if json.Unmarshal(rule, &public) == nil {
				e.Rule, _ = json.Marshal(public)
			} else {
				e.Rule = nil
			}
		}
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
	s, ok := getSession(r)
	if !ok {
		http.Error(w, "Unauthorized", 401)
		return
	}
	filter, args := s.scope("d.id")
	rows, err := database.DB.QueryContext(r.Context(), "SELECT d.id, d.last_seen, d.enabled, (SELECT filename FROM events e2 WHERE e2.device_id = d.id ORDER BY capture_time DESC LIMIT 1) as last_image FROM devices d WHERE 1=1"+filter+" ORDER BY d.last_seen DESC", args...)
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
		if lastImage.Valid && s.role() != "viewer" {
			d.LastImage = lastImage.String
		}
		d.Enabled = enabled == 1
		if s.role() != "viewer" {
			d.PreviewLive = d.Enabled && stream.PreviewLive(d.ID)
			d.Health = deviceHealth(d.ID)
		}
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
	if err := config.UpdateConfig(func(cfg *models.Config) {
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
	}); err != nil {
		mobileFail(w)
		return
	}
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
	r.Body = http.MaxBytesReader(w, r.Body, 4<<20)
	if err := r.ParseMultipartForm(4 << 20); err != nil {
		http.Error(w, "Invalid avatar", 413)
		return
	}
	f, _, err := r.FormFile("avatar")
	if err != nil {
		http.Error(w, "Missing avatar", 400)
		return
	}
	defer f.Close()
	data, err := io.ReadAll(f)
	if err != nil {
		http.Error(w, "Invalid avatar", 400)
		return
	}
	format := imageFormat(data)
	if format == "" {
		http.Error(w, "Unsupported image", 415)
		return
	}
	dir := storage.ImagePath("avatars")
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		mobileFail(w)
		return
	}
	dest, err := os.CreateTemp(dir, "avatar_*."+format)
	if err != nil {
		mobileFail(w)
		return
	}
	n := filepath.Base(dest.Name())
	_, err = dest.Write(data)
	if closeErr := dest.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = config.UpdateConfig(func(cfg *models.Config) { cfg.Avatar = n })
	}
	if err != nil {
		_ = os.Remove(dest.Name())
		mobileFail(w)
		return
	}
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
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&d) != nil || (d.Password != "" && (len([]rune(d.Password)) < 12 || len(d.Password) > 512)) {
		http.Error(w, "Invalid profile", 400)
		return
	}
	if scopedAccess && d.Username != "" {
		var n int
		if err := database.DB.QueryRowContext(r.Context(), "SELECT COUNT(*) FROM access_accounts WHERE username=?", d.Username).Scan(&n); err != nil {
			mobileFail(w)
			return
		}
		if n != 0 {
			http.Error(w, "Account unavailable", 409)
			return
		}
	}
	if err := config.UpdateConfig(func(cfg *models.Config) {
		if d.Username != "" {
			cfg.AdminUser = d.Username
		}
		if d.Password != "" {
			cfg.AdminPass = security.HashPassword(d.Password)
		}
	}); err != nil {
		mobileFail(w)
		return
	}
	if d.Username != "" || d.Password != "" {
		sessionMu.Lock()
		for k, s := range sessions {
			if s.role() == "admin" {
				delete(sessions, k)
			}
		}
		sessionMu.Unlock()
		clearSessionCookies(w, r)
	}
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
	resource(r, "file", fname)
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
	var payload eventUpdate
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
	if dec.Decode(&payload) != nil || dec.Decode(new(any)) != io.EOF {
		http.Error(w, "Bad Request", 400)
		return
	}
	if !isSafeFilename(payload.Filename) {
		http.Error(w, "Invalid filename", 400)
		return
	}
	resource(r, "file", payload.Filename)
	updateEvent(w, r, payload)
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
	store, _ := storageStatus()
	if status == "ok" && (store == "low" || store == "unavailable") {
		status = "storage_error"
	}
	w.Header().Set("Content-Type", "application/json")
	if status != "ok" {
		w.WriteHeader(http.StatusServiceUnavailable)
	}
	json.NewEncoder(w).Encode(map[string]interface{}{
		"status":  status,
		"storage": store, "uptime": int(time.Since(serverStart).Seconds()),
		"queue":   backlog,
		"version": models.Version, "ai": ai,
	})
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
	if !ok && len(rl.items) >= 4096 {
		for id, v := range rl.items {
			if time.Since(v.start) > rl.window {
				delete(rl.items, id)
			}
		}
		if len(rl.items) >= 4096 {
			return false
		}
	}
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

func getSession(r *http.Request) (sessionInfo, bool) {
	c, err := r.Cookie(sessionCookieName)
	if err != nil || c.Value == "" {
		return sessionInfo{}, false
	}
	sessionMu.RLock()
	s, ok := sessions[c.Value]
	sessionMu.RUnlock()
	if !ok || !time.Now().Before(s.Expires) || !s.current(r.Context()) {
		return sessionInfo{}, false
	}
	actor(r, s.role(), s.Username)
	return s, true
}

func requireCSRF(w http.ResponseWriter, r *http.Request) bool {
	session, ok := getSession(r)
	if !ok {
		http.Error(w, "Unauthorized", 401)
		return false
	}
	if !session.permits(r.URL.Path) || session.CSRF == "" || r.Header.Get("X-CSRF-Token") != session.CSRF {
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

func newToken(size int) string { return security.NewToken(size) }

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
	// Use the same staged deletion and receipt tombstones as manual deletion.
	// Page by ID, closing the rows before opening a write transaction.
	var after int64
	for {
		rows, err := database.DB.Query("SELECT id, filename FROM events WHERE capture_time<? AND id>? ORDER BY id LIMIT 100", cutoff, after)
		if err != nil {
			log.Print("retention query failed")
			return
		}
		type candidate struct {
			id   int64
			name sql.NullString
		}
		var batch []candidate
		for rows.Next() {
			var x candidate
			if rows.Scan(&x.id, &x.name) != nil {
				rows.Close()
				log.Print("retention scan failed")
				return
			}
			batch = append(batch, x)
		}
		rows.Close()
		if rows.Err() != nil {
			log.Print("retention read failed")
			return
		}
		for _, x := range batch {
			after = x.id
			if !captureName(x.name.String) {
				log.Printf("retention invalid evidence id=%d", x.id)
				continue
			}
			status, _ := deleteCapture(database.DB, x.id, x.name.String)
			log.Printf("audit actor=retention resource=%s action=delete status=%d", auditName("event", fmt.Sprint(x.id)), status)
		}
		if len(batch) < 100 {
			return
		}
	}
}
