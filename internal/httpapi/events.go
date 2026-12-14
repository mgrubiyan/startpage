package httpapi

import (
	"io"
	"net/http"
	"time"
)

// ChangeFeed signals that the services or their checks have changed;
// *live.Hub implements it.
type ChangeFeed interface {
	Publish()
	Subscribe() (changes <-chan struct{}, cancel func(), ok bool)
}

const (
	// heartbeat tells either side that the other is still there: the server's
	// write fails once a client has gone without saying so, and the page opens
	// a new stream when it hears nothing for a minute.
	heartbeat = 25 * time.Second
	// streamWriteTimeout bounds each write; the stream as a whole has no limit.
	streamWriteTimeout = 10 * time.Second
)

// streamEvents is a stream of server-sent events that says when to ask for
// /api/services again. It carries no data, so a stream that outlives its
// session gives nothing away: the request that follows is refused.
func (a *api) streamEvents(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/event-stream")
	// no-transform: a proxy that compresses the stream would hold events back.
	w.Header().Set("Cache-Control", "no-store, no-transform")
	if r.Method == http.MethodHead {
		return // no write of a HEAD answer ever fails, so the loop below would not end
	}
	changes, cancel, ok := a.changes.Subscribe()
	if !ok {
		// The page goes on polling and tries again later.
		writeError(w, http.StatusServiceUnavailable, "too many open streams")
		return
	}
	defer cancel()

	// The server's write timeout covers a whole response, so each write here
	// gets its own instead.
	rc := http.NewResponseController(w)
	send := func(s string) bool {
		_ = rc.SetWriteDeadline(time.Now().Add(streamWriteTimeout))
		if _, err := io.WriteString(w, s); err != nil {
			return false
		}
		return rc.Flush() == nil
	}

	if !send("retry: 3000\n\n") {
		return
	}
	beat := time.NewTicker(heartbeat)
	defer beat.Stop()
	for {
		event := "ping"
		select {
		case <-r.Context().Done():
			return
		case _, open := <-changes:
			if !open {
				return // shutting down; the browser reconnects by itself
			}
			event = "services"
		case <-beat.C:
		}
		// The browser doesn't dispatch an event without data.
		if !send("event: " + event + "\ndata: {}\n\n") {
			return
		}
	}
}
