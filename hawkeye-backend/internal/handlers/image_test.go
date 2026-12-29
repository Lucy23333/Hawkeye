package handlers

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/png"
	"testing"
)

func TestImageLimits(t *testing.T) {
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewGray(image.Rect(0, 0, 16, 16))); err != nil {
		t.Fatal(err)
	}
	b := buf.Bytes()
	if imageFormat(b) != "png" || imageFormat(b[:len(b)-12]) != "" {
		t.Fatal("PNG body validation")
	}
	// Recompute the IHDR checksum so a header-only decoder accepts these dimensions.
	binary.BigEndian.PutUint32(b[16:20], 6000)
	binary.BigEndian.PutUint32(b[20:24], 6000)
	binary.BigEndian.PutUint32(b[29:33], crc32.ChecksumIEEE(b[12:29]))
	if _, err := png.DecodeConfig(bytes.NewReader(b)); err != nil {
		t.Fatal(err)
	}
	if imageFormat(b) != "" {
		t.Fatal("oversized frame")
	}
}
