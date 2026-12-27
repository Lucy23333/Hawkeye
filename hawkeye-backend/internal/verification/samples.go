// Package verification exercises consent and review with fixed synthetic data.
// It has no image input, biometric model, device connection or event writer.
package verification

// Registration batch. The numbers are arbitrary fixture codes, not templates.
var references = map[string]int{"A": 100, "B": 200, "C": 300}

type box [4]int // left, top, right, bottom in a synthetic 640 x 480 frame
type frame struct {
	code, sharpness, yaw int
	covered              bool
	Face                 box         `json:"face"`
	Bodies               map[int]box `json:"bodies"`
	Owner                int         `json:"owner,omitempty"`
	Issue                string      `json:"issue,omitempty"`
}

// Replay batch. Only these built-in scenarios can cross the HTTP boundary.
func replay(sample string) ([]frame, bool) {
	code := 102
	switch sample {
	case "b":
		code = 198
	case "c":
		code = 303
	case "guest":
		code = 450
	case "guest-like":
		code = 107 // deliberately ambiguous negative control
	case "drift":
		code = 124 // deliberately poor repeat of A
	case "a", "pair", "blur", "small", "profile", "covered", "ambiguous", "switch", "mixed", "short":
	default:
		return nil, false
	}
	frames := make([]frame, 3)
	for i := range frames {
		x := 100 + i*12
		f := frame{code: code + i - 1, sharpness: 90, Face: box{x + 30, 80, x + 90, 150},
			Bodies: map[int]box{1: {x, 50, x + 120, 420}}}
		switch sample {
		case "pair":
			f.Bodies[2] = box{380, 50, 530, 420}
		case "blur":
			f.sharpness = 20
		case "small":
			f.Face = box{x + 50, 90, x + 70, 110}
		case "profile":
			f.yaw = 55
		case "covered":
			f.covered = true
		case "ambiguous":
			f.Bodies[2] = box{x + 10, 50, x + 145, 420}
		case "switch":
			if i == 2 {
				f.Bodies[2] = f.Bodies[1]
				delete(f.Bodies, 1)
			}
		case "mixed":
			if i == 2 {
				f.code = 200
			}
		case "short":
			if i > 0 {
				f.sharpness = 10
			}
		}
		frames[i] = f
	}
	return frames, true
}

type Analysis struct {
	Frames []frame `json:"frames"`
	Usable int     `json:"usable"`
	Track  int     `json:"track,omitempty"`
	Reason string  `json:"reason,omitempty"`
	codes  []int
}

func inspect(f frame) (int, string) {
	b := f.Face
	switch {
	case f.covered:
		return 0, "covered"
	case b[2]-b[0] < 40 || b[3]-b[1] < 40:
		return 0, "small"
	case f.sharpness < 60:
		return 0, "blur"
	case f.yaw < -30 || f.yaw > 30:
		return 0, "profile"
	}
	owner := 0
	for id, body := range f.Bodies {
		if b[0] >= body[0] && b[2] <= body[2] && b[1] >= body[1] && b[3] <= body[3] {
			if owner != 0 {
				return 0, "ambiguous"
			}
			owner = id
		}
	}
	if owner == 0 {
		return 0, "track"
	}
	return owner, ""
}

func analyze(frames []frame) Analysis {
	a := Analysis{Frames: frames}
	for i, f := range frames {
		owner, issue := inspect(f)
		frames[i].Owner, frames[i].Issue = owner, issue
		if issue == "ambiguous" || issue == "track" || owner != 0 && a.Track != 0 && owner != a.Track {
			a.Reason = "track"
			if issue == "ambiguous" {
				a.Reason = issue
			}
		}
		if owner == 0 {
			continue
		}
		a.Track = owner
		a.codes = append(a.codes, f.code)
	}
	if a.Reason != "" {
		return Analysis{Frames: frames, Reason: a.Reason}
	}
	a.Usable = len(a.codes)
	if a.Usable < 2 {
		a.Reason = "short"
		if a.Usable == 0 && len(frames) > 0 {
			a.Reason = frames[0].Issue
		}
		return a
	}
	low, high := a.codes[0], a.codes[0]
	for _, n := range a.codes {
		low = min(low, n)
		high = max(high, n)
	}
	if high-low > 10 {
		a.Reason = "mixed"
	}
	return a
}

func (a Analysis) matches(reference int) bool {
	if a.Reason != "" || len(a.codes) < 2 {
		return false
	}
	for _, code := range a.codes {
		if code < reference-10 || code > reference+10 {
			return false
		}
	}
	return true
}
