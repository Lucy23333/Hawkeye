package stream

import (
	"sync"
	"time"
)

// Preview activity is intentionally volatile. Replayed captures, event timestamps
// and a prior server process cannot establish that a camera is currently live.
const PreviewTTL = 10 * time.Second

type activity struct {
	mu   sync.Mutex
	last map[string]time.Time
}

var previews = activity{last: make(map[string]time.Time)}

func (a *activity) record(id string, now time.Time) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if _, ok := a.last[id]; !ok && len(a.last) >= 1024 {
		for key, t := range a.last {
			if now.Sub(t) >= PreviewTTL {
				delete(a.last, key)
			}
		}
		if len(a.last) >= 1024 {
			return
		}
	}
	a.last[id] = now
}

func (a *activity) recent(id string, now time.Time) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	t, ok := a.last[id]
	return ok && now.Sub(t) < PreviewTTL
}

func PreviewLive(id string) bool { return previews.recent(id, time.Now()) }

func BroadcastPreview(id string, data []byte) {
	previews.record(id, time.Now())
	BroadcastFrame("/preview/"+id, data)
}
