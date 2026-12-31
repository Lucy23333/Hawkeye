package handlers

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"sync/atomic"
	"time"

	"hawkeye/internal/rules"
	"hawkeye/internal/storage"
)

// The phone table stays intact for rollback. Receipts have no cascading
// foreign key: a missing referenced event means "gone", not "try inserting".
const receiptDDL = `CREATE TABLE IF NOT EXISTS capture_receipts (
 device_id VARCHAR(50) NOT NULL,
 request_id BINARY(16) NOT NULL,
 payload_hash BINARY(32) NOT NULL,
 captured_ms BIGINT NOT NULL,
 received_ms BIGINT NOT NULL,
 event_id BIGINT UNSIGNED NULL,
 PRIMARY KEY(device_id,request_id)
) ENGINE=InnoDB`

var legacyUploads atomic.Uint64

func CaptureEnabled() bool { return os.Getenv("HAWKEYE_CAPTURE_MODE") != "off" }

// Run before opening listeners, with exclusive ownership of the upload directory.
func PrepareCaptures(db *sql.DB) error {
	switch os.Getenv("HAWKEYE_CAPTURE_MODE") {
	case "", "on":
		if _, err := db.Exec(receiptDDL); err != nil {
			return fmt.Errorf("capture receipts: %w", err)
		}
	case "off":
	default:
		return errors.New("HAWKEYE_CAPTURE_MODE must be on or off")
	}
	return storage.RecoverWrites(func(name string) (bool, error) {
		var n int
		err := db.QueryRow("SELECT COUNT(*) FROM events WHERE filename=?", name).Scan(&n)
		return n > 0, err
	})
}

// Compare both timestamps against the SAME schedule snapshot. Device time
// is unverified and must never change the decision, grouping or delivery.
func captureTimes(d *rules.Decision, ms int64, now time.Time, window rules.Schedule) {
	d.ReceivedMS = now.UnixMilli()
	d.TimeBasis = "received_ms"
	d.CapturedMS = ms
	d.ClockStatus = "missing"
	if ms == 0 {
		return
	}
	captured := time.UnixMilli(ms).In(now.Location())
	d.ClockStatus = "unverified"
	d.Delayed = d.ReceivedMS-ms > time.Minute.Milliseconds()
	d.ClockSkew = ms > d.ReceivedMS
	switch {
	case d.Delayed:
		d.ClockStatus = "late_or_slow"
		d.Reason = "疑似迟到补传或设备慢钟（设备时间 " + captured.Format("2006-01-02 15:04:05") + "）· " + d.Reason
	case d.ClockSkew:
		d.ClockStatus = "ahead"
		d.Reason = "设备时间晚于接收时间，请核对时钟 · " + d.Reason
	}
	if armed := window.Armed(now); armed != window.Armed(captured) {
		d.WindowMismatch = "received_unarmed"
		if armed {
			d.WindowMismatch = "received_armed"
		}
		d.Reason = "设备与接收时间分属不同布防时段，按接收时刻判定 · " + d.Reason
	}
}

// Encode a fixed tuple, never multipart boundaries, filenames, client MIME
// types, or the current schedule (which may change before the reply is retried).
func payloadHash(r *http.Request, image []byte, ms int64, replay string) [32]byte {
	tuple := []any{ms, r.FormValue("capture_source"), r.FormValue("person_count"), replay, r.FormValue("simulate"), sha256.Sum256(image)}
	// Preserve the original byte-for-byte tuple for pre-upgrade receipts.
	if obs := r.FormValue("observation"); obs != "" {
		tuple = append(tuple, obs)
	}
	fields, _ := json.Marshal(tuple)
	return sha256.Sum256(fields)
}

func (v mobileReceipt) reserveCapture(w http.ResponseWriter, tx *sql.Tx, device string, hash [32]byte, received int64) bool {
	// The no-op update waits on any writer holding the same key, including
	// the first upload whose transaction outcome is not yet known.
	_, err := tx.Exec(`INSERT INTO capture_receipts(device_id,request_id,payload_hash,captured_ms,received_ms)
 VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE event_id=event_id`, device, v.key, hash[:], v.captured, received)
	if err != nil {
		mobileFail(w)
		return false
	}
	var event sql.NullInt64
	var stored []byte
	if err = tx.QueryRow("SELECT event_id,payload_hash FROM capture_receipts WHERE device_id=? AND request_id=? FOR UPDATE", device, v.key).Scan(&event, &stored); err != nil {
		mobileFail(w)
		return false
	}
	if !bytes.Equal(stored, hash[:]) {
		http.Error(w, "Capture conflict", http.StatusConflict)
		return false
	}
	if !event.Valid {
		return true
	}
	v.confirm(w, tx, device, event.Int64)
	return false
}

func (v mobileReceipt) confirm(w http.ResponseWriter, tx *sql.Tx, device string, id int64) {
	var detail []byte
	var name string
	err := tx.QueryRow("SELECT filename,rule_detail FROM events WHERE id=? AND device_id=? FOR SHARE", id, device).Scan(&name, &detail)
	if errors.Is(err, sql.ErrNoRows) {
		http.Error(w, "Record removed", http.StatusGone)
		return
	}
	if err != nil {
		mobileFail(w)
		return
	}
	// Fail closed if the event is still present but the evidence was lost.
	if !storage.HasImage(name) {
		http.Error(w, "Evidence unavailable", 503)
		return
	}
	reply(w, map[string]any{"id": id, "filename": name, "rule": readRule(detail), "duplicate": true, "request_id": hex.EncodeToString(v.key)})
}

func (v mobileReceipt) link(tx *sql.Tx, device string, id int64, mobile, reliable bool) error {
	bind := func(query string) error {
		result, err := tx.Exec(query, id, device, v.key)
		if err != nil {
			return err
		}
		n, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if n != 1 {
			return errors.New("missing capture reservation")
		}
		return nil
	}
	if reliable {
		if err := bind("UPDATE capture_receipts SET event_id=? WHERE device_id=? AND request_id=? AND event_id IS NULL"); err != nil {
			return err
		}
	}
	if mobile {
		return bind("UPDATE mobile_receipts SET event_id=? WHERE device_id=? AND request_id=? AND event_id IS NULL")
	}
	return nil
}
