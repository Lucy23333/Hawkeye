package main

import (
	"context"
	"errors"
	"fmt"
	"hawkeye/internal/config"
	"hawkeye/internal/database"
	"hawkeye/internal/handlers"
	"hawkeye/internal/storage"
	"hawkeye/web"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	// 1. 初始化
	if err := handlers.ConfigureAlerts(false); err != nil {
		log.Fatal(err)
	}
	config.InitConfig()
	if err := storage.EnsureUploadDirs(); err != nil {
		log.Fatal(err)
	}
	database.InitDB()
	if err := handlers.PrepareAccess(database.DB); err != nil {
		log.Fatal(err)
	}
	if err := handlers.RecoverDeletes(database.DB); err != nil {
		log.Fatal(err)
	}
	if err := handlers.PrepareCaptures(database.DB); err != nil {
		log.Fatal(err)
	}
	if err := database.EnsureRuleSchema(database.DB); err != nil {
		log.Fatal(err)
	}

	// 2. 注入模板 (使用 web 包里的 Content)
	handlers.SetTemplates(web.Content)

	// 启动后台 Worker 协程
	if err := database.EnsureTaskSchema(database.DB); err != nil {
		log.Fatal(err)
	}
	if err := handlers.ImportLegacyTasks(); err != nil {
		log.Fatal(err)
	}
	handlers.StartWorkers()
	go handlers.StartRetentionWorker()

	// 3. 注册路由
	handlers.RegisterVerification(http.DefaultServeMux)
	handlers.RegisterClips(http.DefaultServeMux)
	handlers.RegisterRuleStudio(http.DefaultServeMux)
	http.HandleFunc("/", handlers.SplashHandler)
	http.HandleFunc("/manage", handlers.AuthMiddleware(handlers.ManageHandler(false)))
	http.HandleFunc("/app", handlers.AuthMiddleware(handlers.AppHandler))
	http.HandleFunc("/login", handlers.LoginHandler)
	http.HandleFunc("/api/session", handlers.AuthMiddleware(handlers.SessionHandler))
	http.HandleFunc("/api/access/devices", handlers.AuthMiddleware(handlers.AccessHandler))
	http.HandleFunc("/api/access/users", handlers.AuthMiddleware(handlers.AccessHandler))
	http.HandleFunc("/api/heartbeat", handlers.HeartbeatHandler)
	http.HandleFunc("/logout", handlers.LogoutHandler)
	http.HandleFunc("/camera", handlers.AuthMiddleware(handlers.CameraHandler))
	http.HandleFunc("/vision/", web.Vision)
	http.HandleFunc("/api/preview", handlers.UploadHandler)
	http.HandleFunc("/health", handlers.HealthHandler)

	http.HandleFunc("/api/stream", handlers.StreamHandler)
	// SSE 实时警报流
	http.HandleFunc("/api/events/subscribe", handlers.AlertSubscribeHandler)

	http.HandleFunc("/api/events", handlers.AuthMiddleware(handlers.EventsAPIHandler))
	http.HandleFunc("/api/events/update", handlers.AuthMiddleware(handlers.EventsUpdateHandler))
	http.HandleFunc("/api/events/history", handlers.AuthMiddleware(handlers.HistoryHandler))
	http.HandleFunc("/api/queue", handlers.AuthMiddleware(handlers.QueueStatusHandler))
	http.HandleFunc("/api/devices", handlers.AuthMiddleware(handlers.DevicesAPIHandler))
	http.HandleFunc("/settings", handlers.AuthMiddleware(handlers.SettingsHandler))
	http.HandleFunc("/api/upload_avatar", handlers.AuthMiddleware(handlers.AvatarUploadHandler))
	http.HandleFunc("/api/update_profile", handlers.AuthMiddleware(handlers.UpdateProfileHandler))
	http.HandleFunc("/delete_device", handlers.AuthMiddleware(handlers.DeleteDeviceHandler))
	http.HandleFunc("/analyze", handlers.AuthMiddleware(handlers.AnalyzeHandler))
	http.HandleFunc("/delete", handlers.AuthMiddleware(handlers.DeleteHandler))

	http.HandleFunc("/upload", handlers.UploadHandler)

	http.HandleFunc("/uploads/", handlers.AuthMiddleware(handlers.EvidenceHandler))

	addr := os.Getenv("HAWKEYE_ADDR")
	if addr == "" {
		addr = ":8080"
	}
	mobile, err := handlers.MobileServer(addr)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println("Hawkeye http://" + addr)
	srv := &http.Server{
		Addr:              addr,
		Handler:           handlers.AuditHTTP(http.DefaultServeMux),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	// Stop accepting writes before the deployment tool snapshots uploads and SQL.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	exits := make(chan error, 2)
	go func() { exits <- srv.ListenAndServe() }()
	if mobile != nil {
		go func() { exits <- mobile.ListenAndServeTLS("", "") }()
		log.Printf("Mobile capture only: https://%s/", mobile.Addr)
	}
	select {
	case err = <-exits:
	case <-ctx.Done():
		log.Print("Shutdown requested, draining HTTP requests")
	}
	stop()
	drain, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	if mobile != nil {
		if shutdownErr := mobile.Shutdown(drain); shutdownErr != nil {
			log.Printf("Mobile shutdown: %v", shutdownErr)
		}
	}
	if shutdownErr := srv.Shutdown(drain); shutdownErr != nil {
		log.Printf("HTTP shutdown: %v", shutdownErr)
	}
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
