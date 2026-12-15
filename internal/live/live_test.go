package live

import (
	"sync"
	"testing"
	"time"
)

func subscribe(t *testing.T, h *Hub) (<-chan struct{}, func()) {
	t.Helper()
	ch, cancel, ok := h.Subscribe()
	if !ok {
		t.Fatal("hub refused a subscriber")
	}
	return ch, cancel
}

// received reports whether a signal is waiting, and fails on a closed channel.
func received(t *testing.T, ch <-chan struct{}) bool {
	t.Helper()
	select {
	case _, open := <-ch:
		if !open {
			t.Fatal("channel closed")
		}
		return true
	default:
		return false
	}
}

func TestPublishReachesEverySubscriberOnce(t *testing.T) {
	h := NewHub(2)
	a, cancelA := subscribe(t, h)
	b, cancelB := subscribe(t, h)
	defer cancelB()

	// Nobody reads in between: the signals merge instead of blocking Publish.
	h.Publish()
	h.Publish()
	for name, ch := range map[string]<-chan struct{}{"a": a, "b": b} {
		if !received(t, ch) {
			t.Errorf("%s: no signal", name)
		}
		if received(t, ch) {
			t.Errorf("%s: unread signals were not merged", name)
		}
	}

	cancelA()
	h.Publish()
	if received(t, a) {
		t.Error("signal after cancel")
	}
	if !received(t, b) {
		t.Error("cancelling one subscriber silenced the other")
	}
}

func TestHubLimit(t *testing.T) {
	h := NewHub(1)
	_, cancel := subscribe(t, h)
	if _, _, ok := h.Subscribe(); ok {
		t.Fatal("subscriber over the limit accepted")
	}
	cancel()
	cancel() // twice is harmless, and frees one place only
	_, cancel = subscribe(t, h)
	defer cancel()
	if _, _, ok := h.Subscribe(); ok {
		t.Fatal("subscriber over the limit accepted after a double cancel")
	}
}

func TestCloseEndsSubscriptions(t *testing.T) {
	h := NewHub(1)
	before, cancel := subscribe(t, h)
	h.Close()
	h.Close()
	h.Publish() // must not send on a closed channel
	cancel()
	after, cancelAfter := subscribe(t, h)
	defer cancelAfter()
	for name, ch := range map[string]<-chan struct{}{"before": before, "after": after} {
		select {
		case _, open := <-ch:
			if open {
				t.Errorf("%s: got a signal, want a closed channel", name)
			}
		default:
			t.Errorf("%s: channel still open", name)
		}
	}
}

// For the race detector: everything at once, with Close in the middle.
func TestConcurrentUse(_ *testing.T) {
	h := NewHub(50)
	var wg sync.WaitGroup
	for range 20 {
		wg.Go(func() {
			for range 200 {
				ch, cancel, ok := h.Subscribe()
				if !ok {
					continue
				}
				select {
				case <-ch:
				case <-time.After(time.Microsecond):
				}
				cancel()
			}
		})
		wg.Go(func() {
			for range 200 {
				h.Publish()
			}
		})
	}
	time.Sleep(time.Millisecond)
	h.Close()
	wg.Wait()
}
