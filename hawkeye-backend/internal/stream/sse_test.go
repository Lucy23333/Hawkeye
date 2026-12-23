package stream

import (
	"bufio"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestSubscribeBeforeFirstAlert(t *testing.T) {
	b := &SSEBroker{Clients: make(map[chan string]bool)}
	done := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(done)
		b.ServeHTTP(w, r)
	}))
	defer srv.Close()
	client := srv.Client()
	client.Timeout = 3 * time.Second
	resp, err := client.Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b.Broadcast("first")
	b.Broadcast("second")
	reader := bufio.NewReader(resp.Body)
	for _, want := range []string{": ready\n", "\n", "data: first\n", "\n", "data: second\n", "\n"} {
		if line, err := reader.ReadString('\n'); err != nil || line != want {
			t.Fatalf("got %q (%v), expected %q", line, err, want)
		}
	}
	resp.Body.Close()
	select {
	case <-done:
		if len(b.Clients) != 0 {
			t.Fatal("subscriber not released")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("stream did not shut down")
	}
}
