package httpapi

import (
	"bufio"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/mgrubiyan/startpage/internal/live"
)

// streamServer runs the API behind a real server, whose timeouts and shutdown
// a recorder doesn't have.
func streamServer(t *testing.T, hub *live.Hub) *httptest.Server {
	t.Helper()
	env := newTestEnv(t, func(d *Deps) { d.Changes = hub })
	srv := httptest.NewUnstartedServer(env.handler)
	srv.Config.ReadTimeout = 100 * time.Millisecond // net/http lifts this one by itself
	srv.Config.WriteTimeout = 100 * time.Millisecond
	srv.Config.RegisterOnShutdown(hub.Close)
	srv.Start()
	t.Cleanup(func() {
		hub.Close()
		srv.Close()
	})
	return srv
}

type stream struct {
	status int
	header http.Header
	lines  *bufio.Scanner
	close  func() error
}

func openStream(t *testing.T, srv *httptest.Server) stream {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(cancel)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(&http.Cookie{Name: sessionCookie, Value: testToken})
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	return stream{resp.StatusCode, resp.Header, bufio.NewScanner(resp.Body), resp.Body.Close}
}

// next returns the name of the next event, or "" at the end of the stream.
func (s stream) next() string {
	for s.lines.Scan() {
		if name, ok := strings.CutPrefix(s.lines.Text(), "event: "); ok {
			return name
		}
	}
	return ""
}

func TestEventsOutliveServerTimeouts(t *testing.T) {
	hub := live.NewHub(1)
	events := openStream(t, streamServer(t, hub))
	if ct := events.header.Get("Content-Type"); events.status != http.StatusOK || ct != "text/event-stream" {
		t.Fatalf("stream = %d %q", events.status, ct)
	}
	if cc := events.header.Get("Cache-Control"); !strings.Contains(cc, "no-transform") {
		t.Errorf("Cache-Control = %q: a proxy may compress and hold back events", cc)
	}
	for i := range 2 {
		time.Sleep(250 * time.Millisecond) // past both timeouts
		hub.Publish()
		if got := events.next(); got != "services" {
			t.Fatalf("event %d = %q, want services (stream error: %v)", i, got, events.lines.Err())
		}
	}
}

func TestServiceEditsAreAnnounced(t *testing.T) {
	hub := live.NewHub(1)
	env := newTestEnv(t, func(d *Deps) { d.Changes = hub })
	changes, cancel, _ := hub.Subscribe()
	defer cancel()
	for _, edit := range []struct {
		method, path, body string
		status             int
		announced          bool
	}{
		{"POST", "/api/services", `{"name":"bot","url":"https://bot.example/health"}`, http.StatusCreated, true},
		{"DELETE", "/api/services/ID", "", http.StatusNoContent, true},
		{"DELETE", "/api/services/ID", "", http.StatusNotFound, false}, // gone already
	} {
		if strings.HasSuffix(edit.path, "ID") {
			edit.path = fmt.Sprintf("/api/services/%d", env.store.nextID)
		}
		if rec := env.do(t, edit.method, edit.path, edit.body); rec.Code != edit.status {
			t.Fatalf("%s %s = %d %s, want %d", edit.method, edit.path, rec.Code, rec.Body, edit.status)
		}
		announced := false
		select {
		case <-changes:
			announced = true
		default:
		}
		if announced != edit.announced {
			t.Errorf("%s answered %d: announced = %v, want %v", edit.method, edit.status, announced, edit.announced)
		}
	}
}

// The mux sends HEAD to the GET handler.
func TestEventsHeadDoesNotHang(t *testing.T) {
	srv := streamServer(t, live.NewHub(1))
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	// The second request reuses the connection, so it waits for the first handler to return.
	for range 2 {
		req, err := http.NewRequestWithContext(ctx, http.MethodHead, srv.URL+"/api/events", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.AddCookie(&http.Cookie{Name: sessionCookie, Value: testToken})
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("HEAD = %d, want 200", resp.StatusCode)
		}
	}
}

func TestEventsLimitAndRelease(t *testing.T) {
	srv := streamServer(t, live.NewHub(1))
	first := openStream(t, srv)
	if second := openStream(t, srv); second.status != http.StatusServiceUnavailable {
		t.Fatalf("stream over the limit = %d, want 503", second.status)
	}
	// A client that leaves frees its place.
	_ = first.close()
	deadline := time.Now().Add(3 * time.Second)
	for openStream(t, srv).status != http.StatusOK {
		if time.Now().After(deadline) {
			t.Fatal("the place of a client that left was not freed")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestShutdownEndsStreams(t *testing.T) {
	srv := streamServer(t, live.NewHub(1))
	events := openStream(t, srv)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := srv.Config.Shutdown(ctx); err != nil {
		t.Fatalf("shutdown with an open stream: %v", err)
	}
	if got := events.next(); got != "" || events.lines.Err() != nil {
		t.Fatalf("stream ended with event %q, error %v; want a clean end", got, events.lines.Err())
	}
}
