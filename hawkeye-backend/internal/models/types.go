package models

import (
	"encoding/json"
	"time"
)

// Product version shared by the two HTTP entry points.
const Version = "v1.0"

// 全局时区设置
var CstZone = time.FixedZone("CST", 8*3600)

// Config 配置结构体
type Config struct {
	AIEndpoint          string `json:"ai_endpoint"`
	AIKey               string `json:"ai_key"`
	AIModel             string `json:"ai_model"`
	AdminUser           string `json:"admin_user"`
	AdminPass           string `json:"admin_pass"`
	Avatar              string `json:"avatar"`
	DingWebhook         string `json:"ding_webhook"`
	DeviceKey           string `json:"device_key"`
	AlertKeywords       string `json:"alert_keywords"`
	UploadRetentionDays int    `json:"upload_retention_days"`
}

// Event 数据库事件模型
type Event struct {
	Rule             json.RawMessage `json:"Rule"`
	ID               int             `json:"ID"`
	Filename         string          `json:"Filename"`
	CaptureTime      string          `json:"CaptureTime"`
	AIAnalysis       string          `json:"AIAnalysis"`
	DeviceID         string          `json:"DeviceID"`
	Status           string          `json:"Status"`
	Tags             string          `json:"Tags"`
	AnalysisStatus   string          `json:"AnalysisStatus"`
	AnalysisError    string          `json:"AnalysisError"`
	AnalysisAttempts int             `json:"AnalysisAttempts"`
}

// APIResponse 通用列表响应
type APIResponse struct {
	Count  int     `json:"count"`
	Events []Event `json:"events"`
}

// DeviceInfo 设备信息
type DeviceInfo struct {
	PreviewLive bool   `json:"preview_live"`
	ID          string `json:"id"`
	LastImage   string `json:"last_image"`
	LastActive  string `json:"last_active"`
	Enabled     bool   `json:"enabled"`
}

// AnalysisResponse AI分析响应
type AnalysisResponse struct {
	Response string `json:"response"`
	Error    string `json:"error,omitempty"`
}

// DingMsg 钉钉消息结构
type DingMsg struct {
	MsgType  string `json:"msgtype"`
	Markdown struct {
		Title string `json:"title"`
		Text  string `json:"text"`
	} `json:"markdown"`
}
