package handlers

import (
	"database/sql"
	"hawkeye/internal/database"
	"hawkeye/internal/storage"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

// EvidenceHandler is registered behind AuthMiddleware. Never serve directory
// listings, symlinks, or active content from the writable upload directory.
func EvidenceHandler(w http.ResponseWriter, r *http.Request) {
	s, ok := getSession(r)
	if !ok || !s.permits("/uploads/") {
		http.Error(w, "Forbidden", 403)
		return
	}
	name := strings.TrimPrefix(r.URL.Path, "/uploads/")
	if s.role() != "admin" {
		if !captureName(name) {
			http.NotFound(w, r)
			return
		}
		var id string
		err := database.DB.QueryRowContext(r.Context(), "SELECT device_id FROM events WHERE BINARY filename=? LIMIT 1", name).Scan(&id)
		if err != nil && err != sql.ErrNoRows {
			mobileFail(w)
			return
		}
		if err != nil || !s.allowsDevice(id) {
			http.NotFound(w, r)
			return
		}
	}
	dir := storage.UploadDir
	if strings.HasPrefix(name, "avatars/") {
		dir = filepath.Join(dir, "avatars")
		name = strings.TrimPrefix(name, "avatars/")
	}
	if !isSafeFilename(name) || strings.ContainsAny(name, ":/\\") {
		http.NotFound(w, r)
		return
	}
	switch strings.ToLower(filepath.Ext(name)) {
	case ".jpg", ".jpeg", ".png", ".webp":
	default:
		http.NotFound(w, r)
		return
	}
	file := filepath.Join(dir, name)
	info, err := os.Lstat(file)
	if err != nil || !info.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	http.ServeFile(w, r, file)
}
