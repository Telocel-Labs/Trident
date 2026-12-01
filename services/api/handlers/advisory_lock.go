package handlers

import (
	"context"
	"log/slog"

	"github.com/jackc/pgx/v5/pgxpool"
)

// WithAdvisoryLock runs fn only if this replica wins the session advisory
// lock (classID, objID) (issue #731). The lock is taken and released on one
// pinned connection: a session lock released through the pool can land on a
// different connection, fail, and leave the lock held until that connection
// closes.
func WithAdvisoryLock(ctx context.Context, pool *pgxpool.Pool, classID, objID int32, fn func()) {
	conn, err := pool.Acquire(ctx)
	if err != nil {
		return
	}
	defer conn.Release()
	var locked bool
	if err := conn.QueryRow(ctx, "SELECT pg_try_advisory_lock($1, $2)", classID, objID).Scan(&locked); err != nil || !locked {
		return
	}
	defer func() {
		if _, err := conn.Exec(context.Background(), "SELECT pg_advisory_unlock($1, $2)", classID, objID); err != nil {
			slog.Warn("advisory unlock failed; dropping connection", "err", err)
			_ = conn.Conn().Close(context.Background())
		}
	}()
	fn()
}
