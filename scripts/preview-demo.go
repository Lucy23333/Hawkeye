// Local dashboard acceptance only. Generates two synthetic scenes; never
// connects to a camera, reads user media or listens on any port.
package main

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"mime/multipart"
	"net/http"
	"os"
	"time"
)

const base = "http://127.0.0.1:18080"

var client = http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func frame(i int, background color.RGBA) []byte {
	canvas := image.NewRGBA(image.Rect(0, 0, 480, 270))
	draw.Draw(canvas, canvas.Bounds(), image.NewUniform(background), image.Point{}, draw.Src)
	for j := 0; j <= i; j++ {
		x := 30 + j*35
		draw.Draw(canvas, image.Rect(x, 110, x+24, 160), image.White, image.Point{}, draw.Src)
	}
	var data bytes.Buffer
	if err := jpeg.Encode(&data, canvas, nil); err != nil {
		panic(err)
	}
	return data.Bytes()
}

func show(background color.RGBA, pause func(time.Duration)) bool {
	for i := 0; i < 12; i++ {
		var body bytes.Buffer
		form := multipart.NewWriter(&body)
		if form.WriteField("device_id", "FEED-DEMO") != nil {
			return false
		}
		file, err := form.CreateFormFile("image", "demo.jpg")
		if err != nil {
			return false
		}
		if _, err = file.Write(frame(i, background)); err != nil || form.Close() != nil {
			return false
		}
		req, err := http.NewRequestWithContext(context.Background(), "POST", base+"/api/preview", &body)
		if err != nil {
			return false
		}
		req.Header.Set("Content-Type", form.FormDataContentType())
		req.Header.Set("X-Device-Key", "local-replay-only") // public cmd/dev fixture
		resp, err := client.Do(req)
		if err != nil {
			return false
		}
		resp.Body.Close()
		if resp.StatusCode != 200 {
			return false
		}
		pause(time.Second)
	}
	return true
}

func demo(pause func(time.Duration)) bool {
	fmt.Println("打开本机工作台的「管理端」→ NODES。蓝色预览持续约 12 秒。")
	if !show(color.RGBA{24, 71, 163, 255}, pause) {
		fmt.Fprintln(os.Stderr, "演示未能上传，请先运行 01 并确认开发服务正常。")
		return false
	}
	fmt.Println("暂停 18 秒，等待 FEED-DEMO 显示「视频源离线」。")
	pause(18 * time.Second)
	fmt.Println("恢复发送绿色画面，持续约 12 秒。")
	if !show(color.RGBA{4, 122, 97, 255}, pause) {
		fmt.Fprintln(os.Stderr, "恢复发送失败，请检查开发服务。")
		return false
	}
	fmt.Println("演示结束。FEED-DEMO 将再次离线。")
	return true
}
func main() {
	if !demo(time.Sleep) {
		os.Exit(1)
	}
}
