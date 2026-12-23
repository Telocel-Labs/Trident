package ws

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"log/slog"
	"net"
	"net/http"
	"time"

	"github.com/Depo-dev/trident/services/api/internal/httputil"
	"github.com/Depo-dev/trident/services/api/middleware"
	"github.com/Depo-dev/trident/services/api/validation"
)

const (
	// sendBufSize is the number of messages buffered per client before drops.
	sendBufSize = 64

	// wsGUID is the RFC 6455 magic string used in the WebSocket handshake.
	wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

	// pingInterval is how often the server sends a ping frame (issue #15).
	pingInterval = 30 * time.Second

	// readDeadline is how long the server waits for any data (including pong)
	// before declaring the connection dead (issue #15 requires ≤ 60 s).
	readDeadline = 60 * time.Second

	// writeDeadline bounds a single frame write. A stuck TCP socket (full
	// kernel send buffer because the peer stopped reading) must not block
	// this connection's goroutine forever (issue #224).
	writeDeadline = 10 * time.Second

	// closeStatusPolicyViolation is the RFC 6455 close code sent to a slow
	// consumer disconnected under the fill policy (issue #224).
	closeStatusPolicyViolation = 1008
)

// Handler returns an http.HandlerFunc that upgrades incoming HTTP connections
// to WebSocket connections and registers them with hub.
//
// Query parameters:
//
//	contractId – required; only events for this contract are delivered.
//	topic0     – optional; only events whose first topic equals this value are
//	             delivered (issue #1004). Matches the SSE and GraphQL behaviour.
//
// The connection's network (from the authenticated API key, issue #1005) is
// also applied: only events published for that network are delivered, even
// if the request also names a contractId that exists on another network.
//
// Issue #15: the server sends a ping frame every 30 s and enforces a 60 s
// read deadline so dead connections are detected and goroutines do not leak.
func Handler(hub *Hub) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		// Pre-handshake failures use the same INVALID_ARGUMENT envelope as the
		// REST endpoints rather than a plain-text body (issue #222).
		if verr := validation.RejectUnknownParams(q, "contractId", "topic0"); verr != nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, verr.Message)
			return
		}

		contractID := q.Get("contractId")
		if verr := validation.ValidateRequiredContractID("contractId", contractID); verr != nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, verr.Message)
			return
		}

		// Perform the RFC 6455 WebSocket handshake.
		conn, bufrw, err := upgradeWebSocket(w, r)
		if err != nil {
			slog.Error("ws: upgrade failed", "err", err)
			return
		}
		defer func() {
			if err := conn.Close(); err != nil {
				slog.Debug("ws: connection close failed", "err", err)
			}
		}()

		c := &client{
			contractID: contractID,
			network:    middleware.NetworkFromContext(r.Context()),
			topic0:     q.Get("topic0"),
			send:       make(chan []byte, sendBufSize),
			closeSlow:  make(chan struct{}),
		}
		hub.register(c)
		defer hub.unregister(c)

		// Set initial read deadline. It is refreshed on every successful write
		// so that an active connection is never incorrectly timed out.
		if err := conn.SetDeadline(time.Now().Add(readDeadline)); err != nil {
			slog.Warn("ws: failed to set initial deadline", "err", err)
			return
		}

		ticker := time.NewTicker(pingInterval)
		defer ticker.Stop()

		for {
			select {
			case msg, ok := <-c.send:
				if !ok {
					// Hub closed the channel — client was unregistered.
					return
				}
				if err := conn.SetWriteDeadline(time.Now().Add(writeDeadline)); err != nil {
					slog.Warn("ws: failed to set write deadline", "err", err)
					return
				}
				if err := writeTextFrame(bufrw, msg); err != nil {
					slog.Warn("ws: write error, closing connection", "err", err)
					return
				}
				// Refresh deadline after a successful write.
				if err := conn.SetDeadline(time.Now().Add(readDeadline)); err != nil {
					slog.Warn("ws: failed to refresh deadline", "err", err)
					return
				}

			case <-ticker.C:
				if err := conn.SetWriteDeadline(time.Now().Add(writeDeadline)); err != nil {
					slog.Warn("ws: failed to set write deadline", "err", err)
					return
				}
				if err := writePingFrame(bufrw); err != nil {
					slog.Warn("ws: ping write error, closing connection", "err", err)
					return
				}
				// Refresh deadline: if no pong or data arrives within readDeadline
				// the next I/O call will return a timeout error and exit the loop.
				if err := conn.SetDeadline(time.Now().Add(readDeadline)); err != nil {
					slog.Warn("ws: failed to refresh deadline", "err", err)
					return
				}

			case <-c.closeSlow:
				// Fill-policy disconnect (issue #224): tell the client why
				// before dropping the connection.
				_ = conn.SetWriteDeadline(time.Now().Add(writeDeadline))
				_ = writeCloseFrame(bufrw, closeStatusPolicyViolation, "slow consumer: buffer exceeded")
				return
			}
		}
	}
}

// upgradeWebSocket performs a minimal RFC 6455 HTTP→WebSocket upgrade using
// net/http's Hijack interface. This avoids an external dependency while
// remaining spec-compliant for server-to-client text frames.
func upgradeWebSocket(w http.ResponseWriter, r *http.Request) (net.Conn, *bufio.ReadWriter, error) {
	key := r.Header.Get("Sec-Websocket-Key")
	if key == "" {
		http.Error(w, "missing Sec-WebSocket-Key", http.StatusBadRequest)
		return nil, nil, http.ErrNotSupported
	}

	accept := computeAccept(key)

	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "server does not support hijacking", http.StatusInternalServerError)
		return nil, nil, http.ErrNotSupported
	}

	conn, bufrw, err := hj.Hijack()
	if err != nil {
		return nil, nil, err
	}

	// Write the 101 Switching Protocols response directly on the raw connection.
	resp := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
	if _, err := bufrw.WriteString(resp); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	if err := bufrw.Flush(); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}

	return conn, bufrw, nil
}

// computeAccept derives the Sec-WebSocket-Accept header value per RFC 6455 §4.2.2.
func computeAccept(key string) string {
	h := sha1.New()
	h.Write([]byte(key + wsGUID))
	return base64.StdEncoding.EncodeToString(h.Sum(nil))
}

// writeTextFrame encodes payload as a WebSocket text frame (opcode 0x1, FIN set)
// and writes it to bufrw.
func writeTextFrame(bufrw *bufio.ReadWriter, payload []byte) error {
	return writeFrame(bufrw, 0x81, payload)
}

// writePingFrame writes an RFC 6455 ping frame (opcode 0x9, FIN set, empty payload).
func writePingFrame(bufrw *bufio.ReadWriter) error {
	return writeFrame(bufrw, 0x89, nil)
}

// writeCloseFrame writes an RFC 6455 close frame (opcode 0x8) carrying a
// 2-byte status code followed by a UTF-8 reason string (issue #224).
func writeCloseFrame(bufrw *bufio.ReadWriter, code uint16, reason string) error {
	payload := make([]byte, 2+len(reason))
	binary.BigEndian.PutUint16(payload, code)
	copy(payload[2:], reason)
	return writeFrame(bufrw, 0x88, payload)
}

// writeFrame writes a single WebSocket frame with the given first-byte opcode
// and payload. Supports payloads up to 2^63-1 bytes.
func writeFrame(bufrw *bufio.ReadWriter, opcode byte, payload []byte) error {
	length := len(payload)

	header := []byte{opcode}

	switch {
	case length <= 125:
		header = append(header, byte(length))
	case length <= 65535:
		header = append(header, 126)
		b := make([]byte, 2)
		binary.BigEndian.PutUint16(b, uint16(length))
		header = append(header, b...)
	default:
		header = append(header, 127)
		b := make([]byte, 8)
		binary.BigEndian.PutUint64(b, uint64(length))
		header = append(header, b...)
	}

	if _, err := bufrw.Write(header); err != nil {
		return err
	}
	if len(payload) > 0 {
		if _, err := bufrw.Write(payload); err != nil {
			return err
		}
	}
	return bufrw.Flush()
}
