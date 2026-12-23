package main

import (
	"fmt"
	"hawkeye/internal/config"
	"hawkeye/internal/database"
	"hawkeye/internal/handlers"
	"hawkeye/internal/storage"
	"hawkeye/web"
	"log"
	"net/http"
	"os"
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
	http.HandleFunc("/", handlers.SplashHandler)
	http.HandleFunc("/app", handlers.AuthMiddleware(handlers.AppHandler))
	http.HandleFunc("/login", handlers.LoginHandler)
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
	if mobile != nil {
		go func() { log.Fatal(mobile.ListenAndServeTLS("", "")) }()
		log.Printf("Mobile capture only: https://%s/", mobile.Addr)
	}
	fmt.Println("Hawkeye http://" + addr)
	srv := &http.Server{
		Addr:              addr,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	log.Fatal(srv.ListenAndServe())
}
