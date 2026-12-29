package handlers

import (
	"hawkeye/internal/models"
	"testing"
	"time"
)

func TestHealthStates(t *testing.T) {
	for _, state := range []string{"starting", "active", "manual", "idle", "paused", "stalled", "inference_stale", "degraded"} {
		if !validHealth(models.CameraHealth{State: state}) {
			t.Errorf("rejected %q", state)
		}
	}
	for _, h := range []models.CameraHealth{
		{State: "offline"}, {State: "revoked"}, {State: "unknown"},
		{State: "active", QueueLength: -1}, {State: "active", LastInferenceMS: -1},
	} {
		if validHealth(h) {
			t.Errorf("accepted %+v", h)
		}
	}
}

func TestHeartbeatExpiryAndRecovery(t *testing.T) {
	for _, id := range []string{"MOB-TEST-HEALTH", "WEB-TEST-HEALTH"} {
		t.Run(id, func(t *testing.T) {
			t.Cleanup(func() {
				beats.Lock()
				defer beats.Unlock()
				delete(beats.records, id)
			})
			h := models.CameraHealth{State: "inference_stale", LastFrameMS: 123, LastInferenceMS: 98, QueueLength: 2, OldestMS: 90}
			rememberBeat(id, h)
			h.HeartbeatMS = time.Now().Add(-40 * time.Second).UnixMilli()
			beats.Lock()
			beats.records[id] = h
			beats.Unlock()
			want := "inference_stale"
			if id == "MOB-TEST-HEALTH" {
				want = "offline" // Pairing declares a phone offline after 35 seconds.
			}
			if got := deviceHealth(id); got.State != want || got.QueueLength != 2 || got.OldestMS != 90 {
				t.Errorf("unexpected diagnostics %+v", got)
			}
			h.HeartbeatMS = time.Now().Add(-61 * time.Second).UnixMilli()
			beats.Lock()
			beats.records[id] = h
			beats.Unlock()
			if got := deviceHealth(id); got.State != "offline" || got.LastFrameMS != 123 || got.LastInferenceMS != 98 {
				t.Fatal(got)
			}
			rememberBeat(id, models.CameraHealth{State: "active", LastFrameMS: 210, LastInferenceMS: 205})
			if got := deviceHealth(id); got.State != "active" || got.QueueLength != 0 || got.OldestMS != 0 || got.LastInferenceMS != 205 {
				t.Fatal(got)
			}
		})
	}
}
