package verification

import (
	"sync"
	"testing"
	"time"
)

func enrollment() Request {
	return Request{Subject: "A", Mode: "compare", Consent: true, Search: true, TTL: 60, Zone: "lobby", Window: "day"}
}
func must(t *testing.T, l *Lab, action string, r Request) Snapshot {
	t.Helper()
	s, err := l.Run(action, r)
	if err != nil {
		t.Fatal(action, err)
	}
	return s
}
func TestGrantLifecycle(t *testing.T) {
	now := time.Unix(1000, 0)
	l := New()
	l.clock = func() time.Time { return now }
	for _, change := range []func(*Request){
		func(r *Request) { r.Consent = false }, func(r *Request) { r.Subject = "unknown" }, func(r *Request) { r.Mode = "manual" },
		func(r *Request) { r.Window = "invalid" }, func(r *Request) { r.Zone = "all" }, func(r *Request) { r.TTL = 0 }, func(r *Request) { r.TTL = 86401 },
	} {
		r := enrollment()
		change(&r)
		if _, err := l.Run("register", r); err != Invalid {
			t.Errorf("invalid grant accepted: %v", r)
		}
	}
	s := must(t, l, "register", enrollment())
	id := s.Result.GrantID
	if len(s.Grants) != 1 || s.Grants[0].Expires != now.Add(time.Minute).UnixMilli() {
		t.Fatal(s)
	}
	if _, err := l.Run("register", enrollment()); err != Conflict {
		t.Fatal(err)
	}
	r := Request{ID: id, Zone: "lobby", Time: "09:00", Sample: "a", Confirm: true}
	now = now.Add(time.Minute - time.Millisecond)
	if must(t, l, "verify", r).Result.Scope != "within" {
		t.Fatal("premature expiry")
	}
	now = now.Add(time.Millisecond)
	for _, action := range []string{"verify", "manual"} {
		result := must(t, l, action, r).Result
		if result.Outcome != "expired" || result.Scope != "unchecked" || result.Evidence != nil {
			t.Fatal(result)
		}
	}
	if must(t, l, "search", r).Result.Outcome != "none" {
		t.Fatal("expired candidate")
	}
	if len(must(t, l, "delete", r).Grants) != 0 {
		t.Fatal("not deleted")
	}
	fresh := must(t, l, "register", enrollment()).Result.GrantID
	for _, action := range []string{"revoke", "manual", "verify", "delete"} {
		if _, err := l.Run(action, r); err != Conflict {
			t.Fatal("stale ID reused", action)
		}
	}
	r.ID = fresh
	must(t, l, "revoke", r)
	for _, action := range []string{"verify", "manual"} {
		if must(t, l, action, r).Result.Outcome != "revoked" {
			t.Fatal(action)
		}
	}
	if must(t, l, "search", r).Result.Outcome != "none" {
		t.Fatal("revoked candidate")
	}
	if len(must(t, New(), "list", Request{}).Grants) != 0 {
		t.Fatal("state escaped process instance")
	}
}

func TestScopeAndManual(t *testing.T) {
	for _, window := range []string{"day", "night"} {
		l := New()
		g := enrollment()
		g.Window = window
		g.Search = false
		if window == "night" {
			g.Mode = "manual"
		}
		id := must(t, l, "register", g).Result.GrantID
		r := Request{ID: id, Time: "09:00", Zone: "lobby", Sample: "a"}
		if _, err := l.Run("manual", r); err != Invalid {
			t.Fatal("missing confirmation")
		}
		if must(t, l, "search", r).Result.Outcome != "none" {
			t.Fatal("candidate without opt-in")
		}
		if window == "night" && must(t, l, "verify", r).Result.Outcome != "manual_only" {
			t.Fatal("comparison without consent")
		}
		r.Confirm = true
		for _, tc := range []struct {
			at  string
			day bool
		}{{"00:00", false}, {"07:59", false}, {"08:00", true}, {"17:59", true}, {"18:00", false}, {"23:59", false}} {
			r.Time = tc.at
			want := "outside_time"
			if tc.day == (window == "day") {
				want = "within"
			}
			res := must(t, l, "manual", r).Result
			if res.Outcome != "confirmed" || res.Scope != want {
				t.Errorf("%s %s %+v", window, tc.at, res)
			}
			if g.Mode == "compare" && must(t, l, "verify", r).Result.Scope != want {
				t.Fatal("automatic scope differs")
			}
		}
		r.Zone = "store"
		if must(t, l, "manual", r).Result.Scope != "outside_zone" {
			t.Fatal("zone bypass")
		}
		for _, at := range []string{"", "8:00", "24:00", "-1:10"} {
			r.Time = at
			if _, err := l.Run("manual", r); err != Invalid {
				t.Fatal(at)
			}
		}
	}
}

func TestFixtureMatrix(t *testing.T) {
	l := New()
	ids := map[string]string{}
	for _, subject := range []string{"A", "B", "C"} {
		r := enrollment()
		r.Subject = subject
		ids[subject] = must(t, l, "register", r).Result.GrantID
	}
	r := Request{ID: ids["A"], Zone: "lobby", Time: "09:00"}
	insufficient, genuine, rejected, other, wrong, guests, candidates := 0, 0, 0, 0, 0, 0, 0
	for sample, reason := range map[string]string{"blur": "blur", "profile": "profile", "small": "small", "covered": "covered", "ambiguous": "ambiguous", "switch": "track", "short": "short", "mixed": "mixed"} {
		r.Sample = sample
		insufficient++
		for _, action := range []string{"verify", "search"} {
			res := must(t, l, action, r).Result
			if res.Outcome != "insufficient" || res.Scope != "unchecked" || res.GrantID != "" || res.Evidence.Reason != reason {
				t.Fatalf("%s %s %+v", action, sample, res)
			}
		}
	}
	for sample, subject := range map[string]string{"a": "A", "b": "B", "c": "C", "pair": "A", "guest": "", "guest-like": "A", "drift": ""} {
		r.Sample = sample
		res := must(t, l, "verify", r).Result
		if subject == "A" {
			if res.Outcome != "matched" || res.Scope != "within" {
				t.Fatal(sample, res)
			}
		} else if res.Outcome != "unmatched" || res.Scope != "unchecked" {
			t.Fatal(sample, res)
		}
		if sample == "a" || sample == "pair" || sample == "drift" {
			genuine++
			if res.Outcome == "unmatched" {
				rejected++
			}
		} else {
			other++
			if res.Outcome == "matched" {
				wrong++
			}
		}
		found := must(t, l, "search", r).Result
		if sample == "guest" || sample == "guest-like" {
			guests++
			if found.Outcome == "candidate" {
				candidates++
			}
		}
		if found.Scope != "unchecked" || found.GrantID != ids[subject] || (found.Outcome == "candidate") != (subject != "") {
			t.Fatal(sample, found)
		}
	}
	t.Logf("Synthetic A claim: false rejection %d/%d, false match %d/%d, insufficient %d. Unregistered search: false candidates %d/%d. Deliberate error controls included.", rejected, genuine, wrong, other, insufficient, candidates, guests)
}

func TestConcurrentRegistration(t *testing.T) {
	l := New()
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := l.Run("register", enrollment()); err != nil && err != Conflict {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if len(must(t, l, "list", Request{}).Grants) != 1 {
		t.Fatal("duplicate grants")
	}
}
