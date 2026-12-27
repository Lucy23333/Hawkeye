package rules

import (
	"fmt"
	"math"
	"regexp"
	"slices"
)

// Candidates select which transitions the camera is submitting. The server
// verifies each transition using the active policy, never a client risk label.
type Candidate struct {
	Version string   `json:"version"`
	IDs     []string `json:"ids"`
	Crowd   []Scene  `json:"crowd,omitempty"`
	Frame   []int    `json:"frame,omitempty"` // Crowd only. Tracks already carry source dimensions.
}

type Scene struct {
	MS   *int64      `json:"ms"`
	Feet [][]float64 `json:"feet"`
}

var versionPattern = regexp.MustCompile("^[0-9a-f]{64}$")

func validFrame(size []int) bool {
	return len(size) == 2 && size[0] >= 1 && size[0] <= 32768 && size[1] >= 1 && size[1] <= 32768
}

func (o *Observation) matchesFrame(size []int) bool {
	if size == nil {
		return true
	}
	if t := o.Track; t != nil {
		return t.Width == size[0] && t.Height == size[1]
	}
	return slices.Equal(o.Behavior.Frame, size)
}

func (r Rule) validBehavior() bool {
	switch r.Behavior {
	case "":
		return r.Hold == 0
	case "cross":
		return r.Line != nil && r.Min == 1 && r.Hold == 0
	case "dwell", "loiter", "crowd":
		z := r.Zone
		if z == nil || z[2]-z[0] <= .03 || z[3]-z[1] <= .03 {
			return false
		}
		if r.Behavior == "crowd" {
			return r.Min >= 2 && r.Min <= 8 && r.Hold >= 1000 && r.Hold <= 4000
		}
		return r.Min == 1 && r.Hold <= 8000 && (r.Behavior == "dwell" && r.Hold >= 0 || r.Behavior == "loiter" && r.Hold >= 4000)
	}
	return false
}

func (c *Candidate) valid(o *Observation) bool {
	if !versionPattern.MatchString(c.Version) || len(c.IDs) == 0 || len(c.IDs) > 16 || o.Episode == "" || o.Model == "" || len(o.Points) == 0 {
		return false
	}
	for i, id := range c.IDs {
		if !identifier.MatchString(id) || slices.Contains(c.IDs[:i], id) {
			return false
		}
	}
	for _, p := range o.Points {
		if p.From != nil {
			return false
		}
	}
	if o.Track != nil {
		return c.Crowd == nil && c.Frame == nil
	}
	if c.Frame != nil && !validFrame(c.Frame) {
		return false
	}
	if len(c.IDs) != 1 || len(c.Crowd) < 2 || len(c.Crowd) > 55 {
		return false
	}
	var prev int64
	for i, s := range c.Crowd {
		if s.MS == nil || *s.MS < 0 || *s.MS > 1<<53-1 || i > 0 && (*s.MS <= prev || *s.MS-prev > 1500) || len(s.Feet) < 2 || len(s.Feet) > 8 {
			return false
		}
		prev = *s.MS
		for j, p := range s.Feet {
			if !coordinates(p, 2) {
				return false
			}
			for _, other := range s.Feet[:j] {
				if slices.Equal(p, other) {
					return false
				}
			}
			if i == len(c.Crowd)-1 && !slices.ContainsFunc(o.Points, func(pt Point) bool { return *pt.X == p[0] && *pt.Y == p[1] }) {
				return false
			}
		}
	}
	return true
}

const margin = .015

func inside(z []float64, x, y float64) bool {
	return x >= z[0]+margin && x <= z[2]-margin && y >= z[1]+margin && y <= z[3]-margin
}

type position struct {
	x, y float64
	ms   int64
}

// Require stable sides, then inspect the actual intervening segments. A
// shortcut between two anchors could cut across a line walked around.
func crossing(l []float64, path []position) string {
	dx, dy := l[2]-l[0], l[3]-l[1]
	sign := func(p position) float64 { return side(l[0], l[1], l[2], l[3], p.x, p.y) / math.Hypot(dx, dy) }
	end := path[len(path)-1]
	b := sign(end)
	if math.Abs(b) < margin {
		return ""
	}
	dir := "positive"
	if b < 0 {
		dir = "negative"
	}
	i := len(path) - 2
	for i >= 0 && math.Abs(sign(path[i])) < margin {
		i--
	}
	if i < 0 || end.ms-path[i].ms > 2000 || sign(path[i])*b >= 0 {
		return ""
	}
	count := 0
	for j := i + 1; j < len(path); j++ {
		a, p := path[j-1], path[j]
		u, v := sign(a), sign(p)
		if math.Abs(v) < 1e-9 {
			if j+1 == len(path) || u*sign(path[j+1]) >= 0 || math.Abs(sign(path[j+1])) < 1e-9 {
				return ""
			}
		} else if math.Abs(u) < 1e-9 || u*v >= 0 {
			continue
		}
		t := u / (u - v)
		along := ((a.x+t*(p.x-a.x)-l[0])*dx + (a.y+t*(p.y-a.y)-l[1])*dy) / (dx*dx + dy*dy)
		if along <= 1e-9 || along >= 1-1e-9 {
			return ""
		}
		count++
	}
	if count == 1 {
		return dir
	}
	return ""
}

// Count substantial excursions along either image axis. Small oscillations
// and a one-way queue do not establish two changes of direction.
func turns(path []position, vertical bool) int {
	axis := func(p position) float64 {
		if vertical {
			return p.y
		}
		return p.x
	}
	anchor := axis(path[0])
	direction, n := 0, 0
	for _, p := range path[1:] {
		v := axis(p)
		if direction != 0 && float64(direction)*(v-anchor) > 0 {
			anchor = v
			continue
		}
		if math.Abs(v-anchor) < .12 {
			continue
		}
		if direction != 0 {
			n++
		}
		direction = 1
		if v < anchor {
			direction = -1
		}
		anchor = v
	}
	return n
}

func (r Rule) evidence(o *Observation) (int, string) {
	if !slices.Contains(o.Behavior.IDs, r.ID) {
		return 0, ""
	}
	if r.Behavior == "crowd" {
		frames := o.Behavior.Crowd
		if len(frames) == 0 {
			return 0, ""
		}
		for _, s := range frames {
			if len(s.Feet) < r.Min {
				return 0, ""
			}
			for _, p := range s.Feet {
				if !inside(r.Zone, p[0], p[1]) {
					return 0, ""
				}
			}
		}
		duration := *frames[len(frames)-1].MS - *frames[0].MS
		if duration < r.Hold {
			return 0, ""
		}
		n := 0
		for _, p := range o.Points {
			if inside(r.Zone, *p.X, *p.Y) {
				n++
			}
		}
		return n, fmt.Sprintf("区域聚集 · 可见至少 %d 人持续 %d ms", r.Min, duration)
	}
	t := o.Track
	if t == nil {
		return 0, ""
	}
	path := make([]position, 0, len(t.Samples))
	for _, s := range t.Samples {
		p := position{(s.Box[0] + s.Box[2]) / 2, s.Box[3], *s.MS}
		if len(path) > 0 && p.ms-path[len(path)-1].ms > 1500 {
			path = path[:0]
		}
		if r.Zone != nil && !inside(r.Zone, p.x, p.y) {
			path = path[:0]
			continue
		}
		path = append(path, p)
	}
	if len(path) < t.Required {
		return 0, ""
	}
	if r.Behavior == "cross" {
		dir := crossing(r.Line, path)
		if dir == "" || r.Direction != "both" && r.Direction != dir {
			return 0, ""
		}
		label := map[string]string{"positive": "负侧 → 正侧", "negative": "正侧 → 负侧"}[dir]
		kind := "越线"
		if r.Direction != "both" {
			kind = "逆行"
		}
		return 1, fmt.Sprintf("目标 #%d %s · %s", t.ID, kind, label)
	}
	end := path[len(path)-1]
	if end.ms-path[0].ms < r.Hold {
		return 0, ""
	}
	if r.Behavior == "dwell" {
		return 1, fmt.Sprintf("目标 #%d 入区停留 %d ms", t.ID, end.ms-path[0].ms)
	}
	for len(path) > 1 && end.ms-path[1].ms >= r.Hold {
		path = path[1:]
	}
	distance := func(a, b position) float64 { return math.Hypot(a.x-b.x, a.y-b.y) }
	net, total := distance(end, path[0]), 0.0
	for i, p := range path[1:] {
		total += distance(p, path[i])
	}
	n := max(turns(path, false), turns(path, true))
	if n < 2 || total < .48 || net > .12 {
		return 0, ""
	}
	return 1, fmt.Sprintf("目标 #%d 疑似徘徊 · %d ms 内折返 %d 次，相对路程 %.2f，净位移 %.2f", t.ID, end.ms-path[0].ms, n, total, net)
}
