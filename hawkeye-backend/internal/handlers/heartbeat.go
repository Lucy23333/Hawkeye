package handlers

import (
	"encoding/json"
	"hawkeye/internal/database"
	"hawkeye/internal/models"
	"io"
	"net/http"
	"strconv"
	"sync"
	"time"
)

// A heartbeat is evidence of connectivity only. Neither presence nor other
// rule decisions consume these client-reported diagnostics.
var beats = struct {
	sync.Mutex
	records map[string]models.CameraHealth
}{records: make(map[string]models.CameraHealth)}
var beatLimiter = newRateLimiter(24, time.Minute)

func rememberBeat(id string, h models.CameraHealth) {
	beats.Lock()
	defer beats.Unlock()
	h.HeartbeatMS = time.Now().UnixMilli()
	if _, known := beats.records[id]; !known && len(beats.records) >= 1024 {
		var oldest string
		for key, entry := range beats.records {
			if oldest == "" || entry.HeartbeatMS < beats.records[oldest].HeartbeatMS {
				oldest = key
			}
		}
		delete(beats.records, oldest)
	}
	beats.records[id] = h
}

func deviceHealth(id string) *models.CameraHealth {
	beats.Lock()
	defer beats.Unlock()
	h, ok := beats.records[id]
	if !ok {
		return nil
	}
	if time.Now().UnixMilli()-h.HeartbeatMS > 60000 {
		h.State = "offline"
	}
	return &h
}

func validHealth(h models.CameraHealth) bool {
	switch h.State {
	case "active", "manual", "idle", "paused", "stalled", "degraded":
	default:
		return false
	}
	if h.QueueLength < 0 || h.QueueLength > 100000 {
		return false
	}
	for _, t := range []int64{h.OldestMS, h.LastFrameMS, h.LastInferenceMS} {
		if t < 0 || t > 253402300799999 {
			return false
		}
	}
	return true
}

func mobileBeat(r *http.Request, id, state string) {
	get := func(key string) int64 { n, _ := strconv.ParseInt(r.Header.Get(key), 10, 64); return n }
	h := models.CameraHealth{State: state, LastFrameMS: get("X-Last-Frame-Ms"), LastInferenceMS: get("X-Last-Inference-Ms"), QueueLength: get("X-Queue-Length"), OldestMS: get("X-Oldest-Ms")}
	if validHealth(h) {
		rememberBeat(id, h)
	}
}

func HeartbeatHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST required", 405)
		return
	}
	p, ok := authorizeCapture(w, r)
	if !ok {
		return
	}
	var b struct {
		DeviceID string `json:"device_id"`
		models.CameraHealth
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2048))
	if decoder.Decode(&b) != nil || decoder.Decode(new(any)) != io.EOF || !isSafeDeviceID(b.DeviceID) || !validHealth(b.CameraHealth) {
		http.Error(w, "Invalid heartbeat", 400)
		return
	}
	if !p.allows(b.DeviceID) {
		http.Error(w, "Device binding required", 403)
		return
	}
	if !beatLimiter.Allow(b.DeviceID) {
		w.Header().Set("Retry-After", "60")
		http.Error(w, "Wait one minute", 429)
		return
	}
	if !touchDevice(w, r, b.DeviceID, time.Now().In(models.CstZone)) {
		return
	}
	rememberBeat(b.DeviceID, b.CameraHealth)
	w.WriteHeader(http.StatusNoContent)
}

func touchDevice(w http.ResponseWriter, r *http.Request, id string, now time.Time) bool {
	ctx := r.Context()
	_, err := database.DB.ExecContext(ctx, `INSERT INTO devices (id,last_seen,enabled) VALUES (?,?,1)
 ON DUPLICATE KEY UPDATE last_seen=IF(enabled=1,VALUES(last_seen),last_seen)`, id, now)
	if err != nil {
		mobileFail(w)
		return false
	}
	var enabled bool
	if err = database.DB.QueryRowContext(ctx, "SELECT enabled FROM devices WHERE id=?", id).Scan(&enabled); err != nil {
		mobileFail(w)
		return false
	}
	if !enabled {
		http.Error(w, "Device disabled", 403)
		return false
	}
	return true
}
