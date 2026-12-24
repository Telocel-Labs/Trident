package ws

import (
	"fmt"
	"testing"
)

// BenchmarkHub_BroadcastToOneContract measures Broadcast's cost with 10,000
// subscribers spread across 1,000 contracts, broadcasting to a single
// contract each iteration (issue #1006 AC). Before the (network, contractId)
// index, Broadcast scanned every one of the 10,000 clients per call; after
// it, cost should scale with the ~10 subscribers of the target contract, not
// with the total subscriber count.
func BenchmarkHub_BroadcastToOneContract(b *testing.B) {
	const totalSubscribers = 10_000
	const totalContracts = 1_000

	h := NewHub()
	for i := 0; i < totalSubscribers; i++ {
		contractID := fmt.Sprintf("contract-%d", i%totalContracts)
		c := &client{contractID: contractID, send: make(chan []byte, 1)}
		h.register(c)
	}

	msg := []byte(`{"event":"transfer"}`)
	target := "contract-0"

	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		h.Broadcast("", target, "", msg)
		// Drain the target contract's subscribers so their buffers don't
		// fill and turn later iterations into drop/disconnect handling
		// instead of the steady-state send path being measured.
		h.mu.RLock()
		group := h.index[indexKey("", target)]
		subs := make([]*client, 0, len(group))
		for s := range group {
			subs = append(subs, s.(*client))
		}
		h.mu.RUnlock()
		for _, c := range subs {
			select {
			case <-c.send:
			default:
			}
		}
	}
}
