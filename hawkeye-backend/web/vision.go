package web

import (
	"embed"
	"net/http"
	"path"
)

//go:embed vision/*.css vision/*.mjs vision/*.onnx vision/*.wasm vision/*.txt vision/LICENSE
var assets embed.FS

var assetHandler = http.FileServer(http.FS(assets))

// Serve only individual files from the embedded, same-origin vision bundle.
func Vision(w http.ResponseWriter, r *http.Request) {
	if path.Dir(r.URL.Path) != "/vision" || path.Clean(r.URL.Path) != r.URL.Path {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, no-cache")
	switch path.Ext(r.URL.Path) {
	case ".css":
		w.Header().Set("Content-Type", "text/css; charset=utf-8")
	case ".mjs":
		w.Header().Set("Content-Type", "text/javascript")
	case ".wasm":
		w.Header().Set("Cache-Control", "private, max-age=3600")
		w.Header().Set("Content-Type", "application/wasm")
	case ".onnx":
		w.Header().Set("Cache-Control", "private, max-age=3600")
		w.Header().Set("Content-Type", "application/octet-stream")
	}
	assetHandler.ServeHTTP(w, r)
}
