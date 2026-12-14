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
	// heartbeat keeps proxies from dropping a quiet stream, and finds out
	// that a client has gone without saying so.
	heartbeat = 25 * time.Second
	// streamWriteTimeout bounds each write; the stream as a whole has no limit.
	streamWriteTimeout = 10 * time.Second
)

// streamEvents is a stream of server-sent events that says when to ask for
// /api/services again. It carries no data, so a stream that outlives its
// session gives nothing away: the request that follows is refused.
func (a *api) streamEvents(w http.ResponseWriter, r *http.Request) {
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

	w.Header().Set("Content-Type", "text/event-stream")
	// no-transform: a proxy that compresses the stream would hold events back.
	w.Header().Set("Cache-Control", "no-store, no-transform")
	if !send("retry: 3000\n\n") {
		return
	}
	beat := time.NewTicker(heartbeat)
	defer beat.Stop()
	for {
		msg := ":\n\n" // a comment, which the browser skips
		select {
		case <-r.Context().Done():
			return
		case _, open := <-changes:
			if !open {
				return // shutting down; the browser reconnects by itself
			}
			msg = "event: services\ndata: {}\n\n" // without data it isn't dispatched
		case <-beat.C:
		}
		if !send(msg) {
			return
		}
	}
}
