// Package cuid mints the ids Prisma would have generated for the relay's tables.
//
// # Why this exists at all
//
// Every `id` column in `packages/relay/prisma/schema.prisma` is `@default(cuid())`, and Prisma
// generates that value **in the client**, not in the database. The migrations it emits leave the
// column a bare `TEXT NOT NULL` with no default, so a Go INSERT that omits the id fails rather
// than defaulting. Any Go service writing one of those tables therefore has to mint the id
// itself.
//
// # Why cuid-shaped and not a UUID
//
// The shape is cosmetic and the reason is operational: every other row in these tables carries a
// cuid written by Prisma, and an operator reading `RecoveryShare` should not have to work out
// which service wrote a row from the shape of its primary key. What the uniqueness actually
// rests on is the 60 bits of `crypto/rand` at the end and the primary key that would refuse a
// collision anyway.
//
// Adding `DEFAULT gen_random_uuid()` to the column instead was the other option and was rejected
// when it mattered: it would have been `cadre-api` altering a table `packages/relay` also wrote,
// which is the exact coupling §10.1's ownership transfer existed to remove. That relay is gone
// and the option is now open; it is still not taken, because the ids already written are cuids
// and a column with two shapes of id in it is worse than either.
//
// # Why a package rather than a function in each writer
//
// Two tables already need it -- `SessionArchive` in internal/relay and the two recovery share
// tables in internal/recovery -- and the monotonicity below is a *process-wide* property. Two
// copies would each hold their own counter, which is harmless, and would each be free to drift
// in shape, which is not: `internal/recovery` depends on ids minted in one transaction sorting
// in insertion order (see SharesByUser's ORDER BY), and that guarantee should have one
// implementation and one test rather than one per caller.
package cuid

import (
	"crypto/rand"
	"math/big"
	"strconv"
	"sync/atomic"
	"time"
)

// counterModulus is 36^4: the counter block wraps at four base-36 digits, which is the width it
// is padded to.
const counterModulus = 1679616

// counter is cuid's per-process counter. It is what keeps two ids minted in the same
// millisecond apart even before the random block is considered, and -- because it is a
// monotonic prefix -- what makes ids minted in sequence sort in that sequence.
var counter atomic.Uint64

// New mints an id: `c`, a base-36 millisecond timestamp, a base-36 counter, then random.
//
// # Ordering
//
// Ids minted in sequence by one process compare in that sequence, because the timestamp and the
// counter are fixed-width base-36 blocks in the high positions. That is load-bearing for the
// recovery share tables: `ORDER BY "createdAt", "id"` is the read order, `now()` is constant
// within a transaction, so a whole quorum inserted in one transaction ties on `createdAt` and
// is ordered by id alone. Without the monotonic prefix a client would see a guardian list
// reshuffle between requests.
//
// It is *not* a promise across processes or across a counter wrap, and nothing relies on it
// being one: the timestamp keeps two processes roughly in order, and the primary key -- not the
// ordering -- is what keeps them distinct.
func New() (string, error) {
	random, err := rand.Int(rand.Reader, big.NewInt(0).Exp(big.NewInt(36), big.NewInt(12), nil))
	if err != nil {
		return "", err
	}
	timestamp := strconv.FormatInt(time.Now().UnixMilli(), 36)
	block := strconv.FormatUint(counter.Add(1)%counterModulus, 36)
	tail := random.Text(36)
	return "c" + timestamp + pad(block, 4) + pad(tail, 12), nil
}

// pad left-fills a base-36 block to a fixed width, so the id has a constant length -- and so
// that the blocks above it keep their positional significance when the value is short.
func pad(value string, width int) string {
	for len(value) < width {
		value = "0" + value
	}
	return value
}
