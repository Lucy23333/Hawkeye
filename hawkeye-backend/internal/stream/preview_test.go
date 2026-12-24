package stream

import (
	"testing"
	"time"
)

func TestPreviewExpires(t *testing.T) {
	a := activity{last: map[string]time.Time{}}
	now := time.Now()
	a.record("FEED-A", now)
	if a.recent("FEED-B", now) || !a.recent("FEED-A", now.Add(9*time.Second)) || a.recent("FEED-A", now.Add(10*time.Second)) {
		t.Fatal("freshness window")
	}
	a.record("FEED-A", now.Add(time.Minute))
	if !a.recent("FEED-A", now.Add(time.Minute)) {
		t.Fatal("recovery")
	}
}

func TestCaptureIsNotPreview(t *testing.T) {
	const id = "FEED-UNIT"
	ch := AddViewer("/preview/" + id)
	defer RemoveViewer("/preview/"+id, ch)
	BroadcastFrame(id, []byte("capture"))
	if len(ch) > 0 || PreviewLive(id) {
		t.Fatal("capture counted as preview")
	}
	BroadcastPreview(id, []byte("preview"))
	if len(ch) != 1 || !PreviewLive(id) {
		t.Fatal("preview missing")
	}
}
