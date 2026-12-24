// Package ws implements a WebSocket hub that fans out contract events from
// Redis Streams to connected browser/client subscribers.
package ws

import (
	"fmt"
	"io"
	"log/slog"
	"sync"

	"github.com/Depo-dev/trident/services/api/internal/logsampling"
	"github.com/Depo-dev/trident/services/api/internal/metrics"
)

// maxConsecutiveDrops is the fill policy threshold (issue #224): a subscriber
// whose send buffer is full this many broadcasts in a row is a stalled
// consumer, not a momentary blip, and is force-disconnected with a close
// code rather than left to buffer drops indefinitely.
const maxConsecutiveDrops = 5

// registerLogSampler and unregisterLogSampler thin the per-connection
// register/unregister debug logs (issue #239): metrics.WSConnectsTotal /
// WSDisconnectsTotal already give exact counts, so these logs exist for
// occasional manual debugging, not for counting — logging every one of a
// busy deployment's churn is pure log volume with no analytical benefit and
// can drown out other debug output. Separate samplers so each event type
// gets its own predictable 1-in-50 coverage rather than sharing one counter
// and letting a burst of one type starve the other's sample.
var (
	registerLogSampler   = logsampling.New(50)
	unregisterLogSampler = logsampling.New(50)
)

// subscriber is the registration interface shared by REST WebSocket clients
// and GraphQL subscription channels.
type subscriber interface {
	getContractID() string
	// getNetwork returns the network this subscriber is scoped to (issue
	// #1005). A REST WS client's network is the authenticated API key's
	// network (from middleware.NetworkFromContext); a GraphQL subscription's
	// is the key's network captured at connection_init. Broadcast only
	// delivers to a subscriber whose network matches the event's.
	getNetwork() string
	// getTopic0 returns the topic0 this subscriber filters on, or "" for no
	// filter (every topic0 matches). Both REST WS and GraphQL subscriptions
	// parse this the same way client-side; the hub applies it so all live
	// transports (WS, GraphQL, SSE) agree on the same matching rule (issue
	// #1004).
	getTopic0() string
	trySend(msg []byte) bool // false = dropped (slow consumer)
	shutdown()               // called by Hub.unregister to signal cleanup
	disconnect()             // called by Hub when the drop threshold is hit
}

// client is a REST WebSocket subscriber.
type client struct {
	contractID string
	// network and topic0 scope delivery (issues #1004, #1005): network must
	// equal the event's network, and topic0, if set, must equal the event's
	// first topic.
	network string
	topic0  string
	send    chan []byte
	// closeSlow is closed exactly once, by disconnect(), to tell the
	// connection's write loop to send a close frame and exit. It is separate
	// from send/shutdown because shutdown() is hub-unregister cleanup (may
	// run after the connection is already gone), while disconnect() is the
	// hub telling a still-live connection to close itself.
	closeSlow chan struct{}
	once      sync.Once
}

func (c *client) getContractID() string { return c.contractID }
func (c *client) getNetwork() string    { return c.network }
func (c *client) getTopic0() string     { return c.topic0 }

func (c *client) trySend(msg []byte) bool {
	select {
	case c.send <- msg:
		return true
	default:
		return false
	}
}

func (c *client) shutdown() { close(c.send) }

func (c *client) disconnect() {
	if c.closeSlow == nil {
		return // not wired up (e.g. a test double) — nothing to signal.
	}
	c.once.Do(func() { close(c.closeSlow) })
}

// subscriberGroupSizeBuckets are the group-size thresholds reported by
// Hub.groupSizeHistogram (issue #1006): "at most N subscribers share one
// (network, contractId) group" rather than a gauge per contract, which would
// be unbounded cardinality for a Prometheus label set (see #798).
var subscriberGroupSizeBuckets = []int{1, 5, 25, 100, 500}

// indexKey returns the Hub.index key for a (network, contractID) pair. Kept
// as a plain string concatenation (not a struct key) so the index can stay a
// single map without a second comparable-key type.
func indexKey(network, contractID string) string {
	return network + "|" + contractID
}

// Hub manages all active subscribers and routes broadcast messages to the
// correct subscribers based on (network, contractId), and optionally topic0.
//
// Issue #1006: subscribers are indexed by (network, contractId) so Broadcast
// only visits matching subscribers instead of scanning every connection on
// the process. mu guards clients/index membership only; it is held just long
// enough to snapshot the matching subscriber list, never across the sends
// themselves, so a broadcast to a slow or large group of subscribers does not
// block concurrent register/unregister calls. streakMu guards dropStreak
// separately so per-message accounting doesn't need the same lock as
// membership changes.
type Hub struct {
	mu      sync.RWMutex
	clients map[subscriber]struct{}
	index   map[string]map[subscriber]struct{} // indexKey(network, contractID) -> subscribers

	streakMu   sync.Mutex
	dropStreak map[subscriber]int
}

// NewHub constructs a Hub ready to use.
func NewHub() *Hub {
	h := &Hub{
		clients:    make(map[subscriber]struct{}),
		index:      make(map[string]map[subscriber]struct{}),
		dropStreak: make(map[subscriber]int),
	}
	// Exactly one Hub exists per process (services/api/main.go); recording it
	// here lets WriteMetrics report hub-dependent gauges without threading a
	// *Hub through every metrics caller.
	activeHub = h
	return h
}

// register adds s to the hub's active set. Safe to call concurrently.
func (h *Hub) register(s subscriber) {
	key := indexKey(s.getNetwork(), s.getContractID())
	h.mu.Lock()
	h.clients[s] = struct{}{}
	group := h.index[key]
	if group == nil {
		group = make(map[subscriber]struct{})
		h.index[key] = group
	}
	group[s] = struct{}{}
	h.mu.Unlock()
	metrics.WSActiveConnections.Inc()
	metrics.WSConnectsTotal.Inc()
	if registerLogSampler.Allow() {
		slog.Debug("ws: client registered", "contractId", s.getContractID())
	}
}

// unregister removes s from the hub and calls shutdown so its goroutine
// can exit cleanly.
func (h *Hub) unregister(s subscriber) {
	key := indexKey(s.getNetwork(), s.getContractID())
	h.mu.Lock()
	_, ok := h.clients[s]
	if ok {
		delete(h.clients, s)
		if group := h.index[key]; group != nil {
			delete(group, s)
			if len(group) == 0 {
				delete(h.index, key)
			}
		}
		s.shutdown()
	}
	h.mu.Unlock()
	if ok {
		h.streakMu.Lock()
		delete(h.dropStreak, s)
		h.streakMu.Unlock()
		metrics.WSActiveConnections.Dec()
		metrics.WSDisconnectsTotal.Inc()
	}
	if unregisterLogSampler.Allow() {
		slog.Debug("ws: client unregistered", "contractId", s.getContractID())
	}
}

// Broadcast delivers msg to every subscriber watching (network, contractID)
// whose topic0 filter, if any, matches topic0. It is safe to call from any
// goroutine.
//
// Only the matching-subscriber snapshot (issue #1006) is taken under the
// hub's lock; the sends themselves run outside it, so a slow or numerous
// group of subscribers never blocks concurrent register/unregister calls or
// broadcasts to other groups.
//
// Fill policy (issue #224): a full send buffer drops that one message rather
// than blocking the broadcaster. A subscriber that drops maxConsecutiveDrops
// broadcasts in a row is treated as a stalled consumer and disconnected via
// disconnect(), which the connection's write loop turns into a close frame.
// A successful send resets the streak, so an occasional single drop under
// bursty load never disconnects an otherwise-healthy client.
func (h *Hub) Broadcast(network, contractID, topic0 string, msg []byte) {
	key := indexKey(network, contractID)

	h.mu.RLock()
	group := h.index[key]
	matched := make([]subscriber, 0, len(group))
	for s := range group {
		if st := s.getTopic0(); st != "" && st != topic0 {
			continue
		}
		matched = append(matched, s)
	}
	h.mu.RUnlock()

	for _, s := range matched {
		if s.trySend(msg) {
			h.streakMu.Lock()
			h.dropStreak[s] = 0
			h.streakMu.Unlock()
			metrics.WSMessagesTotal.WithLabelValues("sent").Inc()
			continue
		}

		metricMessagesDropped.Add(1)
		metrics.WSMessagesTotal.WithLabelValues("dropped").Inc()

		h.streakMu.Lock()
		h.dropStreak[s]++
		streak := h.dropStreak[s]
		if streak >= maxConsecutiveDrops {
			delete(h.dropStreak, s)
		}
		h.streakMu.Unlock()

		slog.Warn("ws: dropping message for slow client", "contractId", contractID, "streak", streak)

		if streak >= maxConsecutiveDrops {
			metricSlowConsumerDisconnects.Add(1)
			slog.Warn("ws: disconnecting slow consumer", "contractId", contractID, "streak", streak)
			s.disconnect()
		}
	}
}

// ClientCount returns the number of currently active WebSocket clients.
// Safe to call from any goroutine.
func (h *Hub) ClientCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.clients)
}

// groupSizeHistogram buckets every active (network, contractId) group by its
// subscriber count (issue #1006 AC: "gauge for subscribers per contract,
// bounded cardinality"). The result always has one entry per bucket in
// subscriberGroupSizeBuckets plus "+Inf", so cardinality is fixed regardless
// of how many distinct contracts are subscribed to.
func (h *Hub) groupSizeHistogram() map[string]int {
	h.mu.RLock()
	defer h.mu.RUnlock()

	counts := make(map[string]int, len(subscriberGroupSizeBuckets)+1)
	for _, b := range subscriberGroupSizeBuckets {
		counts[fmt.Sprintf("%d", b)] = 0
	}
	counts["+Inf"] = 0

	for _, group := range h.index {
		n := len(group)
		placed := false
		for _, b := range subscriberGroupSizeBuckets {
			if n <= b {
				counts[fmt.Sprintf("%d", b)]++
				placed = true
				break
			}
		}
		if !placed {
			counts["+Inf"]++
		}
	}
	return counts
}

// writeSubscriberMetrics writes the bounded-cardinality per-contract
// subscriber distribution in Prometheus text format. Called from WriteMetrics
// via activeHub, so it is a no-op (writes nothing) before any Hub exists.
func writeSubscriberMetrics(w io.Writer) {
	if activeHub == nil {
		return
	}
	buckets := activeHub.groupSizeHistogram()
	_, _ = fmt.Fprintf(w, "# HELP trident_ws_contract_subscriber_groups Active (network, contractId) subscriber groups, bucketed by subscriber count so cardinality stays fixed regardless of how many distinct contracts are subscribed to.\n")
	_, _ = fmt.Fprintf(w, "# TYPE trident_ws_contract_subscriber_groups histogram\n")
	cumulative := 0
	for _, b := range subscriberGroupSizeBuckets {
		cumulative += buckets[fmt.Sprintf("%d", b)]
		_, _ = fmt.Fprintf(w, "trident_ws_contract_subscriber_groups_bucket{le=\"%d\"} %d\n", b, cumulative)
	}
	cumulative += buckets["+Inf"]
	_, _ = fmt.Fprintf(w, "trident_ws_contract_subscriber_groups_bucket{le=\"+Inf\"} %d\n", cumulative)
}

// ShutdownAll closes all active client connections by calling shutdown on each
// subscriber, so in-flight SSE/WS streams terminate cleanly instead of being
// dropped by a TCP RST. This is called during graceful shutdown to ensure
// clients receive a clean close. Takes the write lock so concurrent
// register/unregister calls do not race on the client map.
func (h *Hub) ShutdownAll() {
	h.mu.Lock()
	defer h.mu.Unlock()

	for s := range h.clients {
		s.shutdown()
		delete(h.clients, s)
	}
	h.index = make(map[string]map[subscriber]struct{})
	slog.Info("ws: shutdown complete, all clients disconnected")
}
