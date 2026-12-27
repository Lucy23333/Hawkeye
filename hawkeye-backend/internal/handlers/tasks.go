package handlers

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"hawkeye/internal/config"
	"hawkeye/internal/database"
	"hawkeye/internal/rules"
	"hawkeye/internal/storage"
	"log"
	"time"
)

const maxAttempts = 3

// A wakeup only reduces latency. Losing it never loses the task.
var analysisWake = make(chan struct{}, 1)
var noticeWake = make(chan struct{}, 1)

func wake(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

func webhook() string {
	config.ConfigMu.RLock()
	defer config.ConfigMu.RUnlock()
	return config.AppConfig.DingWebhook
}
func destination(value string) []byte { sum := sha256.Sum256([]byte(value)); return sum[:] }
func (p provider) target() []byte     { return destination(p.endpoint + "\n" + p.model) }

func history(tx *sql.Tx, id int64, kind, state string, attempt int, reason string) error {
	_, err := tx.Exec("INSERT INTO event_history(event_id,at_sec,kind,state,attempt,reason) VALUES (?,UNIX_TIMESTAMP(),?,?,?,?)", id, kind, state, attempt, reason)
	return err
}
func enqueue(tx *sql.Tx, id int64, kind string, target []byte) error {
	_, err := tx.Exec("INSERT INTO event_tasks(event_id,kind,state,destination) VALUES (?,?,'queued',?)", id, kind, target)
	if err != nil {
		return err
	}
	return history(tx, id, kind, "queued", 0, "")
}

func initialTasks(tx *sql.Tx, id int64, d rules.Decision, development bool, state, reason string, p provider) error {
	if err := history(tx, id, "rule", d.Status, 0, ""); err != nil {
		return err
	}
	if state == "queued" {
		if err := enqueue(tx, id, "analysis", p.target()); err != nil {
			return err
		}
	} else if err := history(tx, id, "analysis", state, 0, reason); err != nil {
		return err
	}
	if d.Notification != nil && (d.Notification.Action == "merged" || d.Notification.Action == "escalated") {
		if err := history(tx, id, "incident", d.Notification.Action, 0, d.Notification.Peak); err != nil {
			return err
		}
	}
	if !d.Notify() {
		return nil
	}
	if !development {
		if hook := webhook(); hook != "" {
			return enqueue(tx, id, "notice", destination(hook))
		}
	}
	return history(tx, id, "notice", "skipped", 0, "disabled")
}

// Import only explicitly requested legacy work. Never send old pending,
// simulated or skipped images merely because a provider was configured.
func ImportLegacyTasks() error {
	p, why := currentProvider()
	if why != "" {
		return nil
	}
	_, err := database.DB.Exec(`INSERT INTO event_tasks(event_id,kind,state,attempts,destination)
 SELECT e.id,'analysis','queued',COALESCE(e.analysis_attempts,0),? FROM events e
 LEFT JOIN event_tasks t ON t.event_id=e.id AND t.kind='analysis'
 WHERE t.event_id IS NULL AND (e.analysis_status IN ('queued','processing') OR
 (e.analysis_status='failed' AND e.analysis_error IN ('network','timeout','upstream','rate_limit','queue full') AND COALESCE(e.analysis_attempts,0)<3))
 AND JSON_EXTRACT(e.rule_detail,'$.simulation') IS NULL`, p.target())
	return err
}

type task struct {
	id                            int64
	kind, token, filename, device string
	target, detail                []byte
	attempt                       int
	at                            sql.NullTime
}

func claim(kind string) (task, error) {
	var j task
	j.kind = kind
	tx, err := database.DB.Begin()
	if err != nil {
		return j, err
	}
	defer tx.Rollback()
	// No lock is held while the remote service is contacted. The lease is
	// longer than both HTTP deadlines. A late response must still own its token.
	var old string
	err = tx.QueryRow(`SELECT event_id,attempts,destination,state FROM event_tasks
 WHERE kind=? AND state IN ('queued','processing') AND due<=UNIX_TIMESTAMP()
 ORDER BY due,event_id LIMIT 1 FOR UPDATE SKIP LOCKED`, kind).Scan(&j.id, &j.attempt, &j.target, &old)
	if err != nil {
		return j, err
	}
	if err = tx.QueryRow("SELECT COALESCE(filename,''),COALESCE(device_id,''),capture_time,rule_detail FROM events WHERE id=?", j.id).Scan(&j.filename, &j.device, &j.at, &j.detail); err != nil {
		return j, err
	}
	if old == "processing" {
		if err = history(tx, j.id, kind, "interrupted", j.attempt, "lease_expired"); err != nil {
			return j, err
		}
	}
	if j.attempt >= maxAttempts {
		if err = j.write(tx, "failed", "attempt_limit", "", 0); err != nil {
			return j, err
		}
		return task{}, tx.Commit()
	}
	j.attempt++
	j.token = newToken(16)
	_, err = tx.Exec("UPDATE event_tasks SET attempts=?,lease=?,state='processing',due=UNIX_TIMESTAMP()+45 WHERE event_id=? AND kind=?", j.attempt, j.token, j.id, kind)
	if err != nil {
		return j, err
	}
	if kind == "analysis" {
		if _, err = tx.Exec("UPDATE events SET analysis_status='processing',analysis_attempts=COALESCE(analysis_attempts,0)+1 WHERE id=?", j.id); err != nil {
			return j, err
		}
	}
	if err = history(tx, j.id, kind, "processing", j.attempt, ""); err != nil {
		return j, err
	}
	return j, tx.Commit()
}

func (j task) write(tx *sql.Tx, state, reason, answer string, delay int) error {
	_, err := tx.Exec("UPDATE event_tasks SET state=?,due=UNIX_TIMESTAMP()+?,lease='' WHERE event_id=? AND kind=?", state, delay, j.id, j.kind)
	if err != nil {
		return err
	}
	if j.kind == "analysis" {
		if _, err = tx.Exec("UPDATE events SET analysis_status=?,analysis_error=?,ai_analysis=IF(?='done',?,ai_analysis) WHERE id=?", state, reason, state, answer, j.id); err != nil {
			return err
		}
	}
	return history(tx, j.id, j.kind, state, j.attempt, reason)
}

func outcome(kind, reason string, n int) (string, int) {
	if reason == "" {
		return "done", 0
	}
	if n < maxAttempts {
		switch reason {
		case "network", "timeout", "rate_limit", "upstream":
			if kind == "analysis" {
				return "queued", 60 * n
			}
			if n == 1 {
				return "queued", 5
			}
			return "queued", 30
		}
	}
	return "failed", 0
}

func (j task) finish(answer, reason string) error {
	tx, err := database.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var token string
	err = tx.QueryRow("SELECT lease FROM event_tasks WHERE event_id=? AND kind=? FOR UPDATE", j.id, j.kind).Scan(&token)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if token != j.token {
		return nil
	}
	state, delay := outcome(j.kind, reason, j.attempt)
	if err = j.write(tx, state, reason, answer, delay); err != nil {
		return err
	}
	return tx.Commit()
}

func (j task) run(p provider) error {
	if j.kind == "notice" {
		if !j.at.Valid || j.at.Time.IsZero() {
			return j.finish("", "invalid_rule")
		}
		hook := webhook()
		if hook == "" || !bytes.Equal(j.target, destination(hook)) {
			return j.finish("", "destination_changed")
		}
		var d rules.Decision
		if json.Unmarshal(j.detail, &d) != nil || !d.Notify() || d.Simulation != "" {
			return j.finish("", "invalid_rule")
		}
		return j.finish("", sendRuleNotice(hook, j.id, j.device, j.at.Time, d.Reason))
	}
	if !bytes.Equal(j.target, p.target()) {
		return j.finish("", "destination_changed")
	}
	if !isSafeFilename(j.filename) {
		return j.finish("", "image_unavailable")
	}
	img, err := storage.ReadImage(j.filename)
	if err != nil {
		return j.finish("", "image_unavailable")
	}
	result := p.describe(img)
	if result.Failure != "" {
		coolDown(p, result.Failure)
	}
	return j.finish(result.Text, result.Failure)
}

func work(kind string, signal <-chan struct{}) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		var p provider
		var why string
		if kind == "analysis" {
			p, why = currentProvider()
		}
		if why == "" {
			j, err := claim(kind)
			if err == nil && j.id != 0 {
				err = j.run(p)
			}
			if err == nil {
				continue
			}
			if !errors.Is(err, sql.ErrNoRows) {
				log.Printf("%s task database operation failed, retrying", kind)
			}
		}
		select {
		case <-signal:
		case <-ticker.C:
		}
	}
}

func StartWorkers() {
	go work("analysis", analysisWake)
	go work("notice", noticeWake)
}
