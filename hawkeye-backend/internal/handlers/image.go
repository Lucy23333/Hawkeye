package handlers

import (
	"bytes"
	_ "golang.org/x/image/webp"
	"image"
	_ "image/jpeg"
	_ "image/png"
)

// Limit the number of concurrently decoded frames as well as their encoded
// length. Only validated bytes are ever broadcast or written to disk.
var decodeSlots = make(chan struct{}, 2)

const maxImagePixels = 25_000_000

func imageFormat(data []byte) string {
	decodeSlots <- struct{}{}
	defer func() { <-decodeSlots }()
	cfg, kind, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width < 1 || cfg.Height < 1 || cfg.Width > maxImagePixels/cfg.Height {
		return ""
	}
	switch kind {
	case "jpeg", "png", "webp":
	default:
		return ""
	}
	pic, actual, err := image.Decode(bytes.NewReader(data))
	if err != nil || actual != kind || pic.Bounds().Dx() != cfg.Width || pic.Bounds().Dy() != cfg.Height {
		return ""
	}
	return kind
}
