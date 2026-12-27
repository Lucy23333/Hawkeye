// Package clips replays synthetic poses. It has no capture, storage or network adapters.
package clips

import "math"

const (
	step       = 250 // milliseconds
	before     = 2000
	after      = 3000
	frameCount = (before+after)/step + 1
)

// Pitch is measured from vertical. Hip is the percentage of the picture
// height below the top edge. Knee flexion is only used for rendering.
type Frame struct {
	MS      int  `json:"ms"`
	Pitch   int  `json:"pitch"`
	Hip     int  `json:"hip"`
	Knee    int  `json:"knee"`
	Visible bool `json:"visible"`
}

type Finding struct {
	State    string `json:"state"`
	Drop     int    `json:"drop"`
	Hold     int    `json:"hold_ms"`
	Recovery *int   `json:"recovery_ms,omitempty"`
}

// Use the same marker for negative controls. Missing observations cannot
// extend a hold, nor can future frames retroactively trigger the rule.
func assess(frames []Frame) Finding {
	result := Finding{State: "insufficient"}
	if len(frames) != frameCount {
		return result
	}
	for i, f := range frames {
		if f.MS != i*step-before || f.MS <= 0 && !f.Visible {
			return result
		}
	}
	marker := before / step
	result.State = "clear"
	for i := marker; i >= 0 && frames[i].Hip >= 75 && frames[i].Pitch >= 65; i-- {
		result.Hold = frames[marker].MS - frames[i].MS
	}
	if result.Hold < 1000 {
		return result
	}
	start := marker - result.Hold/step
	// The descent must start from upright within 750 ms of going low.
	for i := start - 1; i >= 0 && start-i <= 750/step; i-- {
		if frames[i].Pitch <= 20 && frames[i].Hip <= 55 {
			result.Drop = max(result.Drop, frames[start].Hip-frames[i].Hip)
		}
	}
	if result.Drop < 25 {
		return result
	}
	result.State = "suspected"
	upright := 0
	for _, f := range frames[marker+1:] {
		if !f.Visible || f.Pitch > 20 || f.Hip > 55 {
			upright = 0
			continue
		}
		upright++
		if (upright-1)*step >= 500 {
			ms := f.MS
			result.Recovery = &ms
			break
		}
	}
	return result
}

type pose struct{ pitch, hip, knee int }

var targets = map[string]pose{
	"fall": {86, 86, 8}, "recover": {86, 86, 8}, "brief": {86, 86, 8}, "lost": {86, 86, 8},
	"bend": {80, 51, 8}, "sit": {8, 68, 90}, "squat": {35, 78, 140}, "shoe": {72, 69, 110},
	"slow": {86, 86, 8},
}

func fixture(sample string, ms int) Frame {
	start := -1750
	if sample == "slow" {
		start = -2750
	}
	fraction := min(1.0, max(0.0, float64(ms-start)/float64(-1000-start)))
	if sample == "recover" || sample == "brief" {
		rise := 1000
		if sample == "brief" {
			rise = -750
		}
		fraction -= min(1.0, max(0.0, float64(ms-rise)/750))
	}
	interpolate := func(a, b int) int { return a + int(math.Round(float64(b-a)*fraction)) }
	target := targets[sample]
	if sample == "lost" && ms == -500 {
		return Frame{MS: ms}
	}
	return Frame{ms, interpolate(0, target.pitch), interpolate(50, target.hip), interpolate(0, target.knee), true}
}

// Keep just the pre-roll in a ring. Freeze its chronological contents at
// the marker, then append the marker and post-roll exactly once.
type recorder struct {
	ring   [before / step]Frame
	count  int
	frames []Frame
}

func (r *recorder) push(f Frame) bool {
	if f.MS < 0 && len(r.frames) == 0 {
		if f.MS%step != 0 || r.count > 0 && f.MS != r.ring[(r.count-1)%len(r.ring)].MS+step {
			return false
		}
		r.ring[r.count%len(r.ring)] = f
		r.count++
		return true
	}
	if len(r.frames) == 0 {
		if f.MS != 0 || r.count < len(r.ring) || r.ring[(r.count-1)%len(r.ring)].MS != -step {
			return false
		}
		r.frames = make([]Frame, 0, frameCount)
		for i := 0; i < len(r.ring); i++ {
			r.frames = append(r.frames, r.ring[(r.count+i)%len(r.ring)])
		}
	}
	if len(r.frames) >= frameCount || f.MS != len(r.frames)*step-before {
		return false
	}
	r.frames = append(r.frames, f)
	return true
}

func capture(sample string) ([]Frame, error) {
	if _, ok := targets[sample]; !ok {
		return nil, Invalid
	}
	var r recorder
	for ms := -3000; ms <= after; ms += step {
		if !r.push(fixture(sample, ms)) {
			return nil, Invalid
		}
	}
	return r.frames, nil
}
