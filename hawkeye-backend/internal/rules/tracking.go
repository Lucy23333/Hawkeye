package rules

import "math"

// TrackEvidence is a bounded client observation, scoped by device and session.
// It explains why the camera captured a frame. Only the server assigns risk.
type TrackEvidence struct {
	Session  string        `json:"session_id"`
	ID       int64         `json:"track_id"`
	Index    *int          `json:"point_index"`
	Width    int           `json:"width"`
	Height   int           `json:"height"`
	Required int           `json:"required"`
	Dwell    *int64        `json:"dwell_ms"`
	Samples  []TrackSample `json:"samples"`
}

type TrackSample struct {
	Seq   int64     `json:"seq"`
	MS    *int64    `json:"ms"`
	Box   []float64 `json:"box"`
	Score float64   `json:"score"`
}

func (t *TrackEvidence) valid(o *Observation) bool {
	if !episode.MatchString(t.Session) || t.ID < 1 || t.ID > math.MaxInt32 || t.Index == nil || *t.Index < 0 || *t.Index >= len(o.Points) ||
		o.Episode == "" || o.Model == "" || t.Width < 1 || t.Width > 32768 || t.Height < 1 || t.Height > 32768 ||
		(t.Required != 2 && t.Required != 3) || t.Dwell == nil || *t.Dwell < 0 || *t.Dwell > 10000 ||
		len(t.Samples) < t.Required || len(t.Samples) > 110 {
		return false
	}
	var seq, ms int64
	for i, s := range t.Samples {
		b := s.Box
		if !coordinates(b, 4) || b[0] >= b[2] || b[1] >= b[3] || s.Score < .5 || s.Score > 1 ||
			s.Seq <= seq || s.Seq > 1<<53-1 || s.MS == nil || *s.MS < 0 || *s.MS > 1<<53-1 ||
			(i > 0 && (*s.MS <= ms || *s.MS-ms > 3000)) {
			return false
		}
		seq, ms = s.Seq, *s.MS
	}
	b := t.Samples[len(t.Samples)-1].Box
	p := o.Points[*t.Index]
	return ms-*t.Samples[0].MS >= *t.Dwell && math.Abs(*p.X-(b[0]+b[2])/2) <= .000051 && math.Abs(*p.Y-b[3]) <= .000051
}
