package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/relay"
)

// `cadre-relay archive-audit`: the orphaned-object report issue #157 asks for.
//
// # Why it is a subcommand of the relay rather than a binary of its own
//
// It needs exactly the relay's configuration -- the same bucket, the same credentials, the same
// database -- so the deployment shape that already has all of it is the relay's own container:
//
//	docker compose exec cadre-relay /cadre-relay archive-audit
//	docker compose exec cadre-relay /cadre-relay archive-audit -keys
//
// A second image would need the S3 secret and the database password copied into it, which is a
// worse answer than a flag on a binary that already holds both. LoadConfig is reused rather than
// re-read for the same reason: one place decides what a valid object-store configuration is.
//
// # It reports and does not delete
//
// There is no `-delete`. The audit's whole design (internal/relay/archive_orphans.go) is a diff
// handed to a human, because a `ListObjects` sweep that deletes what it cannot find a row for is
// one bug away from destroying ciphertext no read path can reconstruct. `-keys` prints the list an
// operator can act on, with the caveat printed above it.
const archiveAuditCommand = "archive-audit"

// archiveAuditBudget bounds the whole audit.
//
// Generous: a bucket of a million keys is a thousand listing round trips, and an audit that gave
// up halfway would report a partial bucket against a complete row set -- which understates the
// leak rather than overstating it, but is still an answer nobody should act on.
const archiveAuditBudget = 30 * time.Minute

func runArchiveAudit(args []string, out io.Writer) error {
	flags := flag.NewFlagSet("cadre-relay "+archiveAuditCommand, flag.ContinueOnError)
	flags.SetOutput(out)
	withKeys := flags.Bool("keys", false,
		"print every unreferenced key, not just the totals")
	minAge := flags.Duration("min-age", relay.DefaultArchiveOrphanMinAge,
		"never name an object younger than this, whatever the rows say")
	prefix := flags.String("prefix", relay.ArchiveObjectPrefix,
		"the bucket prefix to enumerate")
	if err := flags.Parse(args); err != nil {
		return err
	}

	cfg, err := relay.LoadConfig(relay.OSEnv)
	if err != nil {
		return err
	}
	if cfg.Archive == nil {
		return errors.New("this deployment has no object store, so there is no bucket to audit: set " +
			relay.EnvS3AccessKey + ", " + relay.EnvS3Secret + " and " + relay.EnvS3Bucket)
	}
	if cfg.FixturePath != "" {
		// A fixture relay has no `ArchiveChunk` table, so every object in the bucket would come
		// back unreferenced. Refused rather than reported.
		return errors.New("this relay is running on a fixture store, so no chunk rows can be read; " +
			"the audit would report the entire bucket as unreferenced")
	}

	storage, err := relay.NewS3ArchiveStorage(*cfg.Archive)
	if err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(context.Background(), archiveAuditBudget)
	defer cancel()

	database, err := db.Open(ctx, db.Config{URL: cfg.DatabaseURL, Schema: cfg.Schema})
	if err != nil {
		return err
	}
	defer func() { _ = database.Close() }()

	report, err := relay.AuditArchiveOrphans(ctx, relay.ArchiveOrphanAuditConfig{
		Objects: storage,
		Chunks:  relay.NewPostgresArchiveStore(database),
		Prefix:  *prefix,
		MinAge:  *minAge,
	})
	if err != nil {
		return err
	}
	_, err = fmt.Fprint(out, relay.FormatArchiveOrphanReport(report, *withKeys))
	return err
}
