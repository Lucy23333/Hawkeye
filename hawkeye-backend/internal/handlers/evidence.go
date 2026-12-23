package handlers

import (
	"hawkeye/internal/storage"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

// EvidenceHandler is registered behind AuthMiddleware. Never serve directory
// listings, symlinks, or active content from the writable upload directory.
func EvidenceHandler(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(r.URL.Path, "/uploads/")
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
