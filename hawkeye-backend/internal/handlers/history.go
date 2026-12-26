package handlers

import (
	"database/sql"
	"errors"
	"hawkeye/internal/database"
	"hawkeye/internal/models"
	"net/http"
	"strconv"
	"time"
)

func retryAnalysis(w http.ResponseWriter, r *http.Request, filename string) {
	p, why := currentProvider()
	if why != "" {
		mobileFail(w)
		return
	}
	tx, err := database.DB.BeginTx(r.Context(), nil)
	if err != nil {
		mobileFail(w)
		return
	}
	defer tx.Rollback()
	var id int64
	var state string
	var simulation bool
	err = tx.QueryRow("SELECT id,COALESCE(analysis_status,''),JSON_EXTRACT(rule_detail,'$.simulation') IS NOT NULL FROM events WHERE filename=? FOR UPDATE", filename).Scan(&id, &state, &simulation)
	if errors.Is(err, sql.ErrNoRows) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		mobileFail(w)
		return
	}
	if simulation || state == "queued" || state == "processing" {
		http.Error(w, "Not eligible", 409)
		return
	}
	if _, err = tx.Exec("DELETE FROM event_tasks WHERE event_id=? AND kind='analysis' AND state IN ('done','failed')", id); err == nil {
		_, err = tx.Exec("UPDATE events SET analysis_status='queued',analysis_error='' WHERE id=?", id)
	}
	if err == nil {
		err = history(tx, id, "admin", "retry", 0, "")
	}
	if err == nil {
		err = enqueue(tx, id, "analysis", p.target())
	}
	if err != nil || tx.Commit() != nil {
		mobileFail(w)
		return
	}
	wake(analysisWake)
	reply(w, models.AnalysisResponse{Response: "已加入分析队列"})
}

func updateEvent(w http.ResponseWriter, r *http.Request, filename, status, tags string) {
	s, ok := getSession(r)
	if !ok || !s.permits("/api/events/update") {
		http.Error(w, "Forbidden", 403)
		return
	}
	filter, args := s.scope("device_id")
	if (status != "" && status != "open" && status != "closed") || len([]rune(tags)) > 255 {
		http.Error(w, "Invalid event update", 400)
		return
	}
	tx, err := database.DB.BeginTx(r.Context(), nil)
	if err != nil {
		mobileFail(w)
		return
	}
	defer tx.Rollback()
	var id int64
	var old, labels string
	err = tx.QueryRow("SELECT id,COALESCE(status,'open'),COALESCE(tags,'') FROM events WHERE filename=?"+filter+" FOR UPDATE", append([]any{filename}, args...)...).Scan(&id, &old, &labels)
	if errors.Is(err, sql.ErrNoRows) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		mobileFail(w)
		return
	}
	if status != "" && status != old {
		err = history(tx, id, s.role(), status, 0, "")
	}
	if err == nil && tags != "" && tags != labels {
		err = history(tx, id, s.role(), "tagged", 0, "")
	}
	if err == nil {
		_, err = tx.Exec("UPDATE events SET status=COALESCE(NULLIF(?,''),status),tags=COALESCE(NULLIF(?,''),tags) WHERE id=?", status, tags, id)
	}
	if err != nil || tx.Commit() != nil {
		mobileFail(w)
		return
	}
	reply(w, map[string]string{"status": "ok"})
}

type step struct {
	Time, Kind, State, Reason string
	Attempt                   int
}

func HistoryHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != "GET" {
		http.Error(w, "GET only", 405)
		return
	}
	id, err := strconv.ParseInt(r.URL.Query().Get("id"), 10, 64)
	if err != nil || id < 1 {
		http.Error(w, "Invalid event", 400)
		return
	}
	s, ok := getSession(r)
	if !ok || !s.permits("/api/events/history") {
		http.Error(w, "Forbidden", 403)
		return
	}
	filter, args := s.scope("device_id")
	var at sql.NullTime
	var state string
	err = database.DB.QueryRowContext(r.Context(), "SELECT capture_time,COALESCE(status,'open') FROM events WHERE id=?"+filter, append([]any{id}, args...)...).Scan(&at, &state)
	if errors.Is(err, sql.ErrNoRows) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		mobileFail(w)
		return
	}
	const layout = "2006-01-02 15:04:05"
	received := "时间不详"
	if at.Valid && !at.Time.IsZero() {
		received = at.Time.In(models.CstZone).Format(layout)
	}
	steps := []step{{Time: received, Kind: "event", State: "received"}}
	rows, err := database.DB.QueryContext(r.Context(), "SELECT at_sec,kind,state,attempt,reason FROM event_history WHERE event_id=? ORDER BY seq", id)
	if err != nil {
		mobileFail(w)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var s step
		var t int64
		if rows.Scan(&t, &s.Kind, &s.State, &s.Attempt, &s.Reason) != nil {
			mobileFail(w)
			return
		}
		s.Time = time.Unix(t, 0).In(models.CstZone).Format(layout)
		steps = append(steps, s)
	}
	if rows.Err() != nil {
		mobileFail(w)
		return
	}
	reply(w, map[string]any{"id": id, "status": state, "steps": steps})
}

func QueueStatusHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != "GET" {
		http.Error(w, "GET only", 405)
		return
	}
	s, ok := getSession(r)
	if !ok {
		http.Error(w, "Unauthorized", 401)
		return
	}
	filter, scopeArgs := s.scope("device_id")
	tx, err := database.DB.BeginTx(r.Context(), &sql.TxOptions{ReadOnly: true})
	if err != nil {
		mobileFail(w)
		return
	}
	defer tx.Rollback()
	var total, alerts, pending, processed, failed, waiting, running, sent, undelivered int64
	// Calendar boundaries pass through the same DSN as capture_time.
	now := time.Now().In(models.CstZone)
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, models.CstZone)
	query := `SELECT COUNT(*),COUNT(IF(is_alert,1,NULL)),COUNT(IF(is_alert AND COALESCE(status,'open')<>'closed',1,NULL)),
 COUNT(IF(analysis_status='done',1,NULL)),COUNT(IF(analysis_status='failed',1,NULL))`
	dest := []any{&total, &alerts, &pending, &processed, &failed}
	var args []any
	dates := make([]string, 7)
	counts := make([]int64, 7)
	for i := range dates {
		day := today.AddDate(0, 0, i-6)
		dates[i] = day.Format("2006-01-02")
		query += ",COUNT(IF(is_alert AND capture_time>=? AND capture_time<?,1,NULL))"
		args = append(args, day, day.AddDate(0, 0, 1))
		dest = append(dest, &counts[i])
	}
	query += ` FROM (SELECT capture_time,status,analysis_status,JSON_UNQUOTE(JSON_EXTRACT(rule_detail,'$.status'))='alert' AS is_alert FROM events WHERE 1=1` + filter + ") e"
	args = append(args, scopeArgs...)
	if tx.QueryRow(query, args...).Scan(dest...) != nil {
		mobileFail(w)
		return
	}
	err = tx.QueryRow(`SELECT COUNT(IF(state='queued',1,NULL)),COUNT(IF(state='processing',1,NULL)),
 COUNT(IF(kind='notice' AND state='done',1,NULL)),COUNT(IF(kind='notice' AND state='failed',1,NULL)) FROM event_tasks JOIN events ON events.id=event_tasks.event_id WHERE 1=1`+filter, scopeArgs...).Scan(&waiting, &running, &sent, &undelivered)
	if err != nil || tx.Commit() != nil {
		mobileFail(w)
		return
	}
	metrics := map[string]any{"database": "ok", "total": total, "alerts": alerts, "pending": pending, "dates": dates, "counts": counts,
		"length": waiting, "running": running, "processed": processed, "failed": failed, "sent": sent, "undelivered": undelivered}
	if s.role() != "viewer" {
		metrics["storage"], metrics["disk_free_bytes"] = storageStatus()
		if s.role() == "admin" {
			metrics["legacy_uploads"] = legacyUploads.Load()
		}
	}
	reply(w, metrics)
}
