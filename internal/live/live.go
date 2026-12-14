// Package live tells open pages that something they show has changed.
//
// It carries the signal only, never the data: a page that hears it asks the API
// again, through the same access checks as any other request.
package live

import "sync"

// Hub fans one signal out to every subscriber. Its methods are safe for
// concurrent use, and Publish never waits for a slow subscriber.
type Hub struct {
	maxSubs int

	mu     sync.Mutex
	subs   map[chan struct{}]struct{}
	closed bool
}

// NewHub returns a Hub that accepts up to maxSubs subscribers at a time.
func NewHub(maxSubs int) *Hub {
	return &Hub{maxSubs: maxSubs, subs: make(map[chan struct{}]struct{})}
}

// Subscribe returns a channel that receives after each Publish and is closed by
// Close. Signals nobody has read yet are merged into one. The caller must call
// cancel when done. ok is false when the hub is full.
func (h *Hub) Subscribe() (changes <-chan struct{}, cancel func(), ok bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	// Room for one: a signal sent while the subscriber is busy waits for it.
	ch := make(chan struct{}, 1)
	if h.closed {
		close(ch)
		return ch, func() {}, true
	}
	if len(h.subs) >= h.maxSubs {
		return nil, nil, false
	}
	h.subs[ch] = struct{}{}
	return ch, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		delete(h.subs, ch)
	}, true
}

// Publish signals every subscriber.
func (h *Hub) Publish() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subs {
		select {
		case ch <- struct{}{}:
		default: // one is waiting already, and it says the same
		}
	}
}

// Close ends every subscription, now and later. Streams would otherwise keep a
// server's graceful shutdown waiting until its timeout.
func (h *Hub) Close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.closed = true
	for ch := range h.subs {
		close(ch)
		delete(h.subs, ch)
	}
}
