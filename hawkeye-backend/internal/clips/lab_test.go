package clips

import (
	"sync"
	"testing"
	"time"
)

func TestReplay(t *testing.T) {
	for sample := range targets {
		frames, err := capture(sample)
		if err != nil || len(frames) != 21 {
			t.Fatal(sample, err)
		}
		for i, f := range frames {
			if f != fixture(sample, i*250-2000) {
				t.Fatal(sample, i, f)
			}
		}
		got := assess(frames)
		want := "clear"
		switch sample {
		case "fall", "recover":
			want = "suspected"
			if got.Drop != 36 || got.Hold != 1000 {
				t.Fatal(sample, got)
			}
		case "lost":
			want = "insufficient"
		}
		t.Log(sample, got.State, got.Hold, got.Drop)
		if got.State != want || (got.Recovery != nil) != (sample == "recover") || got.Recovery != nil && *got.Recovery != 2250 {
			t.Fatal(sample, got)
		}
	}
	frames, _ := capture("fall")
	frames[4].Pitch = 64 // 750 ms at low, below the 1 second threshold
	if assess(frames).State != "clear" {
		t.Fatal("short hold")
	}
	frames[4].Pitch = 65
	if assess(frames).State != "suspected" {
		t.Fatal("pitch boundary")
	}
	frames[4].Hip = 74
	if assess(frames).State != "clear" {
		t.Fatal("height boundary")
	}
	frames[4].Hip = 75
	if assess(frames).State != "suspected" {
		t.Fatal("drop boundary")
	}
	frames[1].Hip = 51
	if assess(frames).State != "clear" {
		t.Fatal("small drop")
	}
	frames[1].Hip = 50
	frames[12].Visible = false
	if assess(frames).State != "suspected" {
		t.Fatal("post-roll changed local result")
	}
	frames[1].MS++
	if assess(frames).State != "insufficient" || assess(frames[:12]).State != "insufficient" {
		t.Fatal("bad timestamps")
	}
}

func TestRecorder(t *testing.T) {
	var r recorder
	if r.push(Frame{}) {
		t.Fatal("missing pre-roll")
	}
	for ms := -10000; ms <= 3000; ms += 250 {
		if !r.push(Frame{MS: ms}) || r.push(Frame{MS: ms}) || r.push(Frame{MS: ms + 500}) {
			t.Fatal(ms)
		}
	}
	if r.push(Frame{MS: 3250}) || len(r.frames) != 21 || r.frames[0].MS != -2000 || r.frames[20].MS != 3000 {
		t.Fatal("out of bounds")
	}
}

func newTestLab(t *testing.T) *Lab {
	l := New()
	t.Cleanup(func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		for len(l.items) > 0 {
			l.remove(0)
		}
	})
	return l
}

func TestPermissions(t *testing.T) {
	l := newTestLab(t)
	run := func(action string, r Request, want error) Snapshot {
		t.Helper()
		s, err := l.Run(action, r)
		if err != want {
			t.Fatal(action, err, want)
		}
		return s
	}
	run("create", Request{Sample: "unknown", TTL: 600}, Invalid)
	run("create", Request{Sample: "fall", TTL: 601}, Invalid)
	a := run("create", Request{Sample: "fall", TTL: 600}, nil).Clips[0]
	b := run("create", Request{Sample: "sit", TTL: 600}, nil).Clips[1]
	c := run("create", Request{Sample: "lost", TTL: 600}, nil).Clips[2]
	if a.Summary != nil || b.Summary != nil {
		t.Fatal("default sharing")
	}
	r := Request{ID: a.ID, Revision: 1, Rule: true, Scenario: "ok"}
	run("summarize", r, Invalid)
	r.Confirm = true
	first := run("summarize", r, nil)
	if string(first.Clips[0].Summary.Payload) != `{"rule":"suspected"}` || first.Clips[0].Summary.Text == "" || first.Clips[1].Summary != nil {
		t.Fatal("rule scope")
	}
	run("summarize", r, Conflict)
	r.Revision++
	r.Rule = false
	run("summarize", r, Invalid)
	r.Hold = true
	r.Scenario = "timeout"
	result := run("summarize", r, nil).Clips[0]
	if string(result.Summary.Payload) != `{"hold_ms":1000}` || result.Summary.State != "timeout" || result.Summary.Text != "" || result.Finding != a.Finding || result.Review != "pending" {
		t.Fatal("failure isolation")
	}
	r.Revision++
	r.Review = "check"
	run("review", r, nil)
	r.Revision++
	r.Rule = true
	r.Scenario = "denied"
	result = run("summarize", r, nil).Clips[0]
	if string(result.Summary.Payload) != `{"rule":"suspected","hold_ms":1000}` || result.Summary.State != "denied" || result.Review != "check" {
		t.Fatal("review lost")
	}
	r.Revision++
	if run("clear", r, nil).Clips[0].Summary != nil {
		t.Fatal("summary retained")
	}
	run("summarize", r, Conflict)
	r.Revision++
	run("delete", r, nil)
	run("summarize", r, Conflict)
	r.ID = b.ID
	r.Revision = 1
	r.Rule = false
	r.Scenario = "ok"
	if string(run("summarize", r, nil).Clips[0].Summary.Payload) != `{"hold_ms":0}` {
		t.Fatal("zero duration")
	}
	r.ID = c.ID
	run("summarize", r, Invalid)
}

func TestLimits(t *testing.T) {
	l := newTestLab(t)
	now := time.Now()
	l.now = func() time.Time { return now }
	var wg sync.WaitGroup
	for range 24 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := l.Run("create", Request{Sample: "fall", TTL: 30})
			if err != nil && err != Full {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	now = now.Add(30*time.Second - time.Millisecond)
	s, _ := l.Run("list", Request{})
	if len(s.Clips) != Capacity {
		t.Fatal("capacity")
	}
	r := Request{ID: s.Clips[0].ID, Revision: 1, Review: "check"}
	for range 12 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := l.Run("review", r); err != nil && err != Conflict {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	s, _ = l.Run("list", Request{})
	if s.Clips[0].Revision != 2 {
		t.Fatal("duplicate review")
	}
	now = now.Add(time.Millisecond)
	if _, err := l.Run("delete", r); err != Conflict {
		t.Fatal(err)
	}
	s, _ = l.Run("list", Request{})
	if len(s.Clips) != 0 {
		t.Fatal("expired clips")
	}
}
