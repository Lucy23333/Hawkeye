package stream

import (
	"fmt"
	"net/http"
	"sync"
	"time"
)

// 定义广播站
type SSEBroker struct {
	Clients map[chan string]bool // 记录所有正在听广播的客户端
	mu      sync.Mutex
}

// 全局唯一的广播站实例
var AlertBroker = &SSEBroker{
	Clients: make(map[chan string]bool),
}

// 这是给前端连接的HTTP接口
func (b *SSEBroker) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b.ServeChecked(w, r, nil)
}

// Recheck long-lived browser sessions on every event and heartbeat.
func (b *SSEBroker) ServeChecked(w http.ResponseWriter, r *http.Request, valid func() bool) {
	b.ServeFiltered(w, r, valid, nil)
}

// Filter at the subscriber boundary before writing any event payload.
func (b *SSEBroker) ServeFiltered(w http.ResponseWriter, r *http.Request, valid func() bool, allow func(string) bool) {
	// 1. 设置 SSE 专用头信息
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")

	// 2. 为这个连接创建一个专属频道
	msgChan := make(chan string, 16)

	// 3. 把新听众加入列表
	b.mu.Lock()
	b.Clients[msgChan] = true
	b.mu.Unlock()

	// 4. 监听连接断开
	defer func() {
		b.mu.Lock()
		delete(b.Clients, msgChan)
		b.mu.Unlock()
		close(msgChan)
	}()

	// Renew the per-write deadline for this stream only. Heartbeats keep
	// idle connections live without removing timeouts for slow readers.
	controller := http.NewResponseController(w)
	send := func(frame string) bool {
		if valid != nil && !valid() {
			return false
		}
		if err := controller.SetWriteDeadline(time.Now().Add(20 * time.Second)); err != nil && err != http.ErrNotSupported {
			return false
		}
		_, err := fmt.Fprint(w, frame)
		return err == nil && controller.Flush() == nil
	}
	if !send(": ready\n\n") {
		return
	}
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case msg := <-msgChan:
			if allow != nil && !allow(msg) {
				continue
			}
			if !send("data: " + msg + "\n\n") {
				return
			}
		case <-ticker.C:
			if !send(": keepalive\n\n") {
				return
			}
		case <-r.Context().Done():
			return
		}
	}
}

// 广播
func (b *SSEBroker) Broadcast(message string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for clientChan := range b.Clients {
		// 避免某个客户端卡死导致广播堵塞，使用 select 非阻塞发送
		select {
		case clientChan <- message:
		default:
		}
	}
}
