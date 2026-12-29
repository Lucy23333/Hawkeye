package handlers

import (
	"database/sql"
	"errors"
	"fmt"
	"hawkeye/internal/database"
	"hawkeye/internal/storage"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const stagedPrefix = ".hk-delete-"

func captureName(name string) bool {
	if !isSafeFilename(name) || strings.ContainsAny(name, ":/\\") || strings.HasPrefix(name, ".") {
		return false
	}
	switch strings.ToLower(filepath.Ext(name)) {
	case ".jpg", ".jpeg", ".png", ".webp":
		return true
	}
	return false
}

// Keep pending files outside the image serving allowlist, on the same filesystem.
func stagedPath(id int64, name string) string {
	return storage.ImagePath(fmt.Sprintf("%s%d-%s.pending", stagedPrefix, id, name))
}

func reconcileDelete(db *sql.DB, id int64, name string) error {
	var n int
	if err := db.QueryRow("SELECT COUNT(*) FROM events WHERE filename=?", name).Scan(&n); err != nil {
		return err
	}
	src := stagedPath(id, name)
	if n == 0 {
		return os.Remove(src)
	}
	if _, err := os.Lstat(storage.ImagePath(name)); !os.IsNotExist(err) {
		return errors.New("cannot restore over existing evidence")
	}
	return os.Rename(src, storage.ImagePath(name))
}

// Resolve interruptions either side of COMMIT before starting workers or serving traffic.
func RecoverDeletes(db *sql.DB) error {
	entries, err := os.ReadDir(storage.UploadDir)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if !e.Type().IsRegular() || !strings.HasPrefix(e.Name(), stagedPrefix) || !strings.HasSuffix(e.Name(), ".pending") {
			continue
		}
		key, name, ok := strings.Cut(strings.TrimSuffix(strings.TrimPrefix(e.Name(), stagedPrefix), ".pending"), "-")
		id, err := strconv.ParseInt(key, 10, 64)
		if !ok || err != nil || id < 1 || !captureName(name) || filepath.Base(stagedPath(id, name)) != e.Name() {
			continue
		}
		if err := reconcileDelete(db, id, name); err != nil {
			return fmt.Errorf("pending evidence deletion %d: %w", id, err)
		}
	}
	return nil
}

func DeleteHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodPost {
		http.Error(w, "POST required", 405)
		return
	}
	if !requireCSRF(w, r) {
		return
	}
	id, err := strconv.ParseInt(r.URL.Query().Get("id"), 10, 64)
	name := r.URL.Query().Get("filename")
	if err != nil || id < 1 || !captureName(name) {
		http.Error(w, "invalid event", 400)
		return
	}
	status, err := deleteCapture(database.DB, id, name)
	if err != nil {
		log.Printf("delete event %d: %v", id, err)
		http.Error(w, "delete not confirmed", status)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	fmt.Fprintf(w, `{"deleted":%d}`, id)
}

func deleteCapture(db *sql.DB, id int64, name string) (int, error) {
	// Use the same device-before-event lock order as admission and review.
	// A concurrent review must see either all or none of this deletion.
	var device string
	err := db.QueryRow("SELECT COALESCE(device_id,'') FROM events WHERE id=?", id).Scan(&device)
	if err == sql.ErrNoRows {
		return 404, errors.New("event missing")
	}
	if err != nil {
		return 503, err
	}
	tx, err := db.Begin()
	if err != nil {
		return 503, err
	}
	defer tx.Rollback()
	if err = lockDevice(tx, device); err != nil {
		return 503, err
	}
	var actual string
	err = tx.QueryRow("SELECT filename FROM events WHERE id=? AND BINARY COALESCE(device_id,'')=? FOR UPDATE", id, device).Scan(&actual)
	if err == sql.ErrNoRows || (err == nil && actual != name) {
		return 404, errors.New("event changed or missing")
	}
	if err != nil {
		return 503, err
	}
	var references int
	if err = tx.QueryRow("SELECT COUNT(*) FROM events WHERE filename=?", name).Scan(&references); err != nil {
		return 503, err
	}
	if references != 1 {
		return 409, errors.New("shared evidence file")
	}
	src, pending := storage.ImagePath(name), stagedPath(id, name)
	info, err := os.Lstat(src)
	if err != nil || !info.Mode().IsRegular() {
		return 409, errors.New("evidence missing or not regular")
	}
	if _, err = os.Lstat(pending); !os.IsNotExist(err) {
		return 409, errors.New("pending deletion exists")
	}
	// Both dependent tables use ON DELETE CASCADE. Keep phone deduplication receipts.
	res, err := tx.Exec("DELETE FROM events WHERE id=? AND filename=?", id, name)
	if err != nil {
		return 503, err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return 409, errors.New("event not deleted")
	}
	if err = os.Rename(src, pending); err != nil {
		return 500, err
	}
	if err = tx.Commit(); err != nil {
		// A lost connection can leave the commit outcome unknown.
		if recovery := reconcileDelete(db, id, name); recovery != nil {
			log.Printf("pending deletion %d: %v", id, recovery)
		}
		return 503, err
	}
	if err = os.Remove(pending); err != nil {
		return 500, err
	}
	return 200, nil
}
