// Command dev serves a local test workspace or replays synthetic captures.
// It deliberately does not initialize the production server or its workers.
package main

import (
	"context"
	"database/sql"
	"embed"
	"encoding/json"
	"flag"
	"fmt"
	"hawkeye/internal/config"
	"hawkeye/internal/database"
	"hawkeye/internal/handlers"
	"hawkeye/internal/models"
	"hawkeye/internal/security"
	"hawkeye/internal/storage"
	"hawkeye/web"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

const (
	user      = "dev"
	password  = "hawkeye-local"
	uploadKey = "local-replay-only"
	address   = "127.0.0.1:18080"
	endpoint  = "http://" + address
	marker    = "hawkeye-local-v1"
)

//go:embed index.html example.json
var assets embed.FS

func main() {
	container := flag.Bool("container", false, "run inside the dedicated development Compose network")
	simulate := flag.String("simulate", "", "local fixture: success, 401, 403, 429, 503, timeout, invalid, empty")
	replay := flag.Bool("replay", false, "send the built-in fixture to the local dev server")
	scenario := flag.String("scenario", "", "replay a local JSON fixture with sibling JPEGs")
	speed := flag.Float64("speed", 1, "playback multiplier (0 = no delay)")
	check := flag.Bool("check", false, "probe the local dev server")
	flag.Parse()
	if flag.NArg() != 0 {
		log.Fatal("unexpected arguments")
	}
	if *check || *replay || *scenario != "" || *simulate != "" {
		if err := play(*scenario, *speed, *check, *simulate); err != nil {
			log.Fatal(err)
		}
		return
	}
	if err := serve(*container); err != nil {
		log.Fatal(err)
	}
}

func openDevDB(container bool) (*sql.DB, error) {
	host := "127.0.0.1:13306"
	if container {
		host = "db:3306"
	}
	db, err := sql.Open("mysql", "hawkdev:dev-database-only@tcp("+host+")/hawkeye_dev?parseTime=true&loc=UTC&timeout=3s&readTimeout=5s&writeTimeout=5s")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(8)
	db.SetConnMaxLifetime(3 * time.Minute)
	var token string
	if err = db.QueryRow("SELECT marker FROM dev_identity WHERE id=1").Scan(&token); err != nil || token != marker {
		db.Close()
		return nil, fmt.Errorf("development database check failed at %s (start the dev db first, schema marker required): %v", host, err)
	}
	return db, nil
}

func serve(container bool) error {
	db, err := openDevDB(container)
	if err != nil {
		return err
	}
	defer db.Close()
	if err := handlers.PrepareAccess(db); err != nil {
		return err
	}
	if err = handlers.ConfigureAlerts(true); err != nil {
		return err
	}
	if err = database.EnsureRuleSchema(db); err != nil {
		return err
	}
	if err = database.EnsureTaskSchema(db); err != nil {
		return err
	}
	database.DB = db
	// Relative storage paths must never resolve to the checkout's uploads/.
	dir := ".hawkeye-dev"
	if err = os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	for _, p := range []string{dir, filepath.Join(dir, "uploads")} {
		fi, e := os.Lstat(p)
		if os.IsNotExist(e) {
			continue
		}
		if e != nil {
			return e
		}
		if !fi.IsDir() || fi.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("unsafe development path %s", p)
		}
	}
	if err = os.Chdir(dir); err != nil {
		return err
	}
	if err = storage.EnsureUploadDirs(); err != nil {
		return err
	}
	if err = handlers.RecoverDeletes(db); err != nil {
		return err
	}
	if err := handlers.PrepareCaptures(db); err != nil {
		return err
	}
	config.AppConfig = models.Config{AdminUser: user, AdminPass: security.HashPassword(password), DeviceKey: uploadKey}
	handlers.SetTemplates(web.Content)
	addr := address
	if container {
		addr = ":18080"
	}
	log.Printf("Hawkeye local development: %s (AI, notifications, retention disabled)", endpoint)
	return (&http.Server{Addr: addr, Handler: routes(db), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 20 * time.Second, WriteTimeout: 20 * time.Second, IdleTimeout: 60 * time.Second}).ListenAndServe()
}

func routes(db *sql.DB) http.Handler {
	mux := http.NewServeMux()
	handlers.RegisterVerification(mux)
	handlers.RegisterClips(mux)
	handlers.RegisterRuleStudio(mux)
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		w.Header().Set("Content-Type", "application/json")
		if err := db.PingContext(ctx); err != nil {
			http.Error(w, "database unavailable", 503)
			return
		}
		json.NewEncoder(w).Encode(map[string]string{"mode": marker, "version": models.Version, "ai": "disabled", "notifications": "disabled", "retention": "disabled"})
	})
	mux.HandleFunc("/login", handlers.LoginHandler)
	mux.HandleFunc("/api/session", handlers.AuthMiddleware(handlers.SessionHandler))
	mux.HandleFunc("/api/access/devices", handlers.AuthMiddleware(handlers.AccessHandler))
	mux.HandleFunc("/api/access/users", handlers.AuthMiddleware(handlers.AccessHandler))
	mux.HandleFunc("/api/heartbeat", handlers.HeartbeatHandler)
	mux.HandleFunc("/logout", handlers.LogoutHandler)
	mux.HandleFunc("/upload", handlers.DevelopmentUploadHandler)
	mux.HandleFunc("/api/preview", handlers.DevelopmentUploadHandler)
	mux.HandleFunc("/api/stream", handlers.StreamHandler)
	mux.HandleFunc("/camera", handlers.AuthMiddleware(handlers.CameraHandler))
	mux.HandleFunc("/vision/", web.Vision)
	mux.HandleFunc("/api/events/subscribe", handlers.AuthMiddleware(handlers.AlertSubscribeHandler))
	mux.HandleFunc("/api/events", handlers.AuthMiddleware(handlers.EventsAPIHandler))
	mux.HandleFunc("/api/events/update", handlers.AuthMiddleware(handlers.EventsUpdateHandler))
	mux.HandleFunc("/api/queue", handlers.AuthMiddleware(handlers.QueueStatusHandler))
	mux.HandleFunc("/api/events/history", handlers.AuthMiddleware(handlers.HistoryHandler))
	mux.HandleFunc("/api/devices", handlers.AuthMiddleware(handlers.DevicesAPIHandler))
	mux.HandleFunc("/app", handlers.AuthMiddleware(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/", 302) }))
	mux.HandleFunc("/manage", handlers.AuthMiddleware(handlers.ManageHandler(true)))
	mux.HandleFunc("/delete", handlers.AuthMiddleware(handlers.DeleteHandler))
	mux.HandleFunc("/uploads/", handlers.AuthMiddleware(handlers.EvidenceHandler))
	index, _ := assets.ReadFile("index.html")
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Write(index)
	})
	audited := handlers.AuditHTTP(mux)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if r.Host != address && r.Host != "localhost:18080" {
			http.Error(w, "local dev host required", 403)
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" && origin != "http://"+r.Host {
			http.Error(w, "invalid origin", 403)
			return
		}
		audited.ServeHTTP(w, r)
	})
}
