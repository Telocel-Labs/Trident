package ws

import (
	"sync"
	"testing"
	"time"
)

// TestHub_RegisterAndBroadcast verifies that a registered client receives
// messages broadcast to its contractID (issue #15 AC: fan-out delivery).
func TestHub_RegisterAndBroadcast(t *testing.T) {
	h := NewHub()

	c := &client{
		contractID: "contract-abc",
		send:       make(chan []byte, 8),
	}
	h.register(c)

	msg := []byte(`{"event":"transfer"}`)
	h.Broadcast("", "contract-abc", "", msg)

	select {
	case got := <-c.send:
		if string(got) != string(msg) {
			t.Errorf("want %q, got %q", msg, got)
		}
	default:
		t.Fatal("expected message in send channel, got none")
	}
}

// TestHub_BroadcastDoesNotDeliverToOtherContracts verifies that messages are
// only delivered to subscribers of the matching contractID.
func TestHub_BroadcastDoesNotDeliverToOtherContracts(t *testing.T) {
	h := NewHub()

	c := &client{
		contractID: "contract-xyz",
		send:       make(chan []byte, 8),
	}
	h.register(c)

	h.Broadcast("", "contract-abc", "", []byte(`{"event":"irrelevant"}`))

	select {
	case got := <-c.send:
		t.Errorf("did not expect message for different contractID, got %q", got)
	default:
		// correct — nothing delivered
	}
}

// TestHub_UnregisterClosesChannel verifies that after unregister the client's
// send channel is closed so the write goroutine can exit cleanly (issue #15).
func TestHub_UnregisterClosesChannel(t *testing.T) {
	h := NewHub()

	c := &client{
		contractID: "contract-abc",
		send:       make(chan []byte, 8),
	}
	h.register(c)
	h.unregister(c)

	// Channel must be closed; a receive on a closed empty channel returns immediately.
	_, open := <-c.send
	if open {
		t.Error("expected send channel to be closed after unregister")
	}
}

// TestHub_UnregisterIsIdempotent verifies that calling unregister twice does
// not panic (double-close guard).
func TestHub_UnregisterIsIdempotent(t *testing.T) {
	h := NewHub()

	c := &client{
		contractID: "contract-abc",
		send:       make(chan []byte, 8),
	}
	h.register(c)
	h.unregister(c)

	defer func() {
		if r := recover(); r != nil {
			t.Errorf("second unregister panicked: %v", r)
		}
	}()
	h.unregister(c)
}

// TestHub_MultipleClientsPerContract verifies that all subscribers for the
// same contractID receive the broadcast.
func TestHub_MultipleClientsPerContract(t *testing.T) {
	h := NewHub()

	const n = 3
	clients := make([]*client, n)
	for i := range clients {
		clients[i] = &client{contractID: "shared", send: make(chan []byte, 8)}
		h.register(clients[i])
	}

	h.Broadcast("", "shared", "", []byte(`{"event":"mint"}`))

	for i, c := range clients {
		select {
		case got := <-c.send:
			if string(got) != `{"event":"mint"}` {
				t.Errorf("client %d: unexpected message %q", i, got)
			}
		default:
			t.Errorf("client %d: expected message, got none", i)
		}
	}
}

// TestHub_SlowClientDropsMessage verifies that a client with a full send
// buffer does not block the broadcaster (drop-on-full semantics).
func TestHub_SlowClientDropsMessage(t *testing.T) {
	h := NewHub()

	// Buffer size 1 — fill it first so the next broadcast must drop.
	c := &client{contractID: "contract-slow", send: make(chan []byte, 1)}
	h.register(c)
	c.send <- []byte("pre-fill")

	// This must not block.
	done := make(chan struct{})
	go func() {
		h.Broadcast("", "contract-slow", "", []byte("dropped"))
		close(done)
	}()

	<-done

	// Only the pre-filled message should be in the channel.
	if len(c.send) != 1 {
		t.Errorf("want 1 message in channel (pre-fill), got %d", len(c.send))
	}
}

// TestHub_SlowConsumerIsDisconnectedAfterThreshold simulates a consumer that
// never reads: once its send buffer stays full for maxConsecutiveDrops
// broadcasts in a row, the hub must call disconnect() exactly once and stop
// tracking it (issue #224 AC: "test simulating a slow consumer that never
// reads").
func TestHub_SlowConsumerIsDisconnectedAfterThreshold(t *testing.T) {
	h := NewHub()

	c := &client{
		contractID: "contract-stalled",
		send:       make(chan []byte, 1),
		closeSlow:  make(chan struct{}),
	}
	h.register(c)
	c.send <- []byte("pre-fill") // fill the buffer; the client never drains it

	for i := 0; i < maxConsecutiveDrops-1; i++ {
		h.Broadcast("", "contract-stalled", "", []byte("dropped"))
		select {
		case <-c.closeSlow:
			t.Fatalf("disconnected after %d drops, want %d", i+1, maxConsecutiveDrops)
		default:
		}
	}

	// This broadcast reaches the threshold and must trigger disconnect().
	h.Broadcast("", "contract-stalled", "", []byte("final-drop"))

	select {
	case <-c.closeSlow:
		// expected — the connection's write loop is signalled to close.
	default:
		t.Fatal("expected closeSlow to be closed after reaching the drop threshold")
	}

	// A second disconnect() call (e.g. a subsequent broadcast before
	// unregister runs) must not panic on the already-closed channel.
	c.disconnect()
}

// TestHub_SuccessfulSendResetsDropStreak verifies that a client which drains
// its buffer between broadcasts never accumulates a streak, so a bursty but
// otherwise-healthy consumer is never disconnected.
func TestHub_SuccessfulSendResetsDropStreak(t *testing.T) {
	h := NewHub()

	c := &client{contractID: "contract-bursty", send: make(chan []byte, 1), closeSlow: make(chan struct{})}
	h.register(c)

	for i := 0; i < maxConsecutiveDrops*3; i++ {
		c.send <- []byte("fill")
		h.Broadcast("", "contract-bursty", "", []byte("dropped")) // buffer full -> dropped
		<-c.send                                          // drain -> next send succeeds
		h.Broadcast("", "contract-bursty", "", []byte("delivered"))
		<-c.send

		select {
		case <-c.closeSlow:
			t.Fatalf("iteration %d: client disconnected despite draining between broadcasts", i)
		default:
		}
	}
}

// TestHub_ConcurrentRegisterUnregister exercises the hub under the race
// detector (issue #60 AC: concurrent connects/disconnects must be safe under
// `go test -race`). 50 goroutines each register and immediately unregister a
// client while a broadcaster runs concurrently. The run is clean when no data
// race is reported and every client has been removed at the end.
func TestHub_ConcurrentRegisterUnregister(t *testing.T) {
	h := NewHub()

	// Drive the broadcast path concurrently with the register/unregister churn.
	stop := make(chan struct{})
	broadcasterDone := make(chan struct{})
	go func() {
		defer close(broadcasterDone)
		msg := []byte(`{"event":"transfer"}`)
		for {
			select {
			case <-stop:
				return
			default:
				h.Broadcast("", "shared", "", msg)
			}
		}
	}()

	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c := &client{contractID: "shared", send: make(chan []byte, 8)}
			h.register(c)
			h.unregister(c)
		}()
	}
	wg.Wait()

	close(stop)
	<-broadcasterDone

	// Every client registered above was also unregistered, so the hub must be
	// empty. No broadcaster is running now, so reading under the lock is safe.
	h.mu.RLock()
	remaining := len(h.clients)
	h.mu.RUnlock()
	if remaining != 0 {
		t.Errorf("want 0 clients after concurrent churn, got %d", remaining)
	}
}

// TestHub_Topic0Filter verifies that a REST WebSocket client with a topic0
// filter receives only events whose topic0 matches, while a client with no
// filter receives everything on the same contract (issue #1004 AC).
func TestHub_Topic0Filter(t *testing.T) {
	h := NewHub()

	filtered := &client{contractID: "C1", topic0: "transfer", send: make(chan []byte, 8)}
	unfiltered := &client{contractID: "C1", send: make(chan []byte, 8)}
	h.register(filtered)
	h.register(unfiltered)

	h.Broadcast("", "C1", "mint", []byte(`{"event":"mint"}`))
	h.Broadcast("", "C1", "transfer", []byte(`{"event":"transfer"}`))

	select {
	case got := <-filtered.send:
		if string(got) != `{"event":"transfer"}` {
			t.Errorf("filtered client: want only the transfer event, got %q", got)
		}
	default:
		t.Fatal("filtered client: expected the matching transfer event, got none")
	}
	select {
	case extra := <-filtered.send:
		t.Errorf("filtered client: did not expect a second message, got %q", extra)
	default:
	}

	gotCount := len(unfiltered.send)
	if gotCount != 2 {
		t.Errorf("unfiltered client: want both events (no filter), got %d", gotCount)
	}
}

// TestHub_NetworkScoping verifies that a subscriber is only delivered events
// published for its own network, even when the contractId matches (issue
// #1005 AC).
func TestHub_NetworkScoping(t *testing.T) {
	h := NewHub()

	testnetClient := &client{contractID: "C1", network: "testnet", send: make(chan []byte, 8)}
	mainnetClient := &client{contractID: "C1", network: "mainnet", send: make(chan []byte, 8)}
	h.register(testnetClient)
	h.register(mainnetClient)

	h.Broadcast("mainnet", "C1", "", []byte(`{"event":"mainnet-only"}`))

	select {
	case <-testnetClient.send:
		t.Error("testnet client must not receive a mainnet event for the same contractId")
	default:
	}
	select {
	case got := <-mainnetClient.send:
		if string(got) != `{"event":"mainnet-only"}` {
			t.Errorf("mainnet client: unexpected payload %q", got)
		}
	default:
		t.Fatal("mainnet client: expected the mainnet event, got none")
	}
}

// TestHub_NetworkScoping_NoNetworkFieldReachesNoSubscriber verifies that an
// entry with no network field (network == "") is not delivered to any
// network-scoped subscriber (issue #1005 AC), matching the rule
// crates/api/src/services/events.rs applies to REST reads.
func TestHub_NetworkScoping_NoNetworkFieldReachesNoSubscriber(t *testing.T) {
	h := NewHub()

	c := &client{contractID: "C1", network: "mainnet", send: make(chan []byte, 8)}
	h.register(c)

	h.Broadcast("", "C1", "", []byte(`{"event":"no-network"}`))

	select {
	case <-c.send:
		t.Error("network-scoped client must not receive an entry with no network field")
	default:
	}
}

// TestHub_BroadcastOnlyVisitsMatchingGroup verifies the indexing fix (issue
// #1006): a broadcast to one (network, contractId) group does not touch
// subscribers registered under a different contractId or network.
func TestHub_BroadcastOnlyVisitsMatchingGroup(t *testing.T) {
	h := NewHub()

	target := &client{contractID: "busy", network: "mainnet", send: make(chan []byte, 1)}
	other := &client{contractID: "quiet", network: "mainnet", send: make(chan []byte, 1)}
	h.register(target)
	h.register(other)

	h.Broadcast("mainnet", "busy", "", []byte("hello"))

	select {
	case <-target.send:
	default:
		t.Fatal("target client: expected the broadcast message, got none")
	}
	select {
	case got := <-other.send:
		t.Errorf("other client (different contractId): did not expect a message, got %q", got)
	default:
	}
}

// TestHub_RegisterUnregisterProceedDuringBroadcast exercises issue #1006's
// AC that register/unregister are not blocked while a broadcast to a slow
// subscriber is in progress: Broadcast only holds the hub's lock long enough
// to snapshot matching subscribers, so the (blocking) send below must not
// prevent a concurrent register/unregister from completing.
func TestHub_RegisterUnregisterProceedDuringBroadcast(t *testing.T) {
	h := NewHub()

	slow := &blockingSubscriber{contractID: "slow-group", started: make(chan struct{}), unblock: make(chan struct{})}
	h.register(slow)

	broadcastDone := make(chan struct{})
	go func() {
		h.Broadcast("", "slow-group", "", []byte("to-slow-subscriber"))
		close(broadcastDone)
	}()

	// Give the broadcaster a moment to enter trySend and block there.
	<-slow.started

	registerDone := make(chan struct{})
	go func() {
		other := &client{contractID: "other-group", send: make(chan []byte, 1)}
		h.register(other)
		h.unregister(other)
		close(registerDone)
	}()

	select {
	case <-registerDone:
		// Register/unregister completed while the broadcast to the slow
		// subscriber was still blocked in trySend — the fix works.
	case <-time.After(2 * time.Second):
		t.Fatal("register/unregister did not complete while a broadcast was in progress")
	}

	close(slow.unblock)
	<-broadcastDone
}

// blockingSubscriber is a subscriber whose trySend blocks until unblock is
// closed, simulating a slow consumer mid-send for
// TestHub_RegisterUnregisterProceedDuringBroadcast.
type blockingSubscriber struct {
	contractID string
	started    chan struct{}
	unblock    chan struct{}
	once       sync.Once
}

func (b *blockingSubscriber) getContractID() string { return b.contractID }
func (b *blockingSubscriber) getNetwork() string    { return "" }
func (b *blockingSubscriber) getTopic0() string     { return "" }
func (b *blockingSubscriber) trySend(msg []byte) bool {
	b.once.Do(func() { close(b.started) })
	<-b.unblock
	return true
}
func (b *blockingSubscriber) shutdown()   {}
func (b *blockingSubscriber) disconnect() {}
