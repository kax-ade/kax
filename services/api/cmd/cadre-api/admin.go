package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"
	"text/tabwriter"
	"time"
	"unicode"

	"github.com/AlayaGear/gear-cadre/services/api/internal/accounts"
	"github.com/AlayaGear/gear-cadre/services/api/internal/clerk"
	"github.com/AlayaGear/gear-cadre/services/api/internal/config"
	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
	"github.com/AlayaGear/gear-cadre/services/api/internal/orgsink"
	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
	"github.com/AlayaGear/gear-cadre/services/api/internal/server"
)

// `cadre-api admin` -- the operator's abuse-response tool (#747).
//
// A subcommand of the service binary rather than a route, because the access it needs is the
// operator's: whoever can run it already holds DATABASE_URL, the same way `cadre-relay
// archive-audit` works. There is no network surface to secure and no admin account to steal. It
// runs where the service runs:
//
//	docker compose exec cadre-api /cadre-api admin signups
//	docker compose exec cadre-api /cadre-api admin suspend -reason "spam" someone@example.com
//	docker compose exec cadre-api /cadre-api admin unsuspend someone@example.com
//	docker compose exec cadre-api /cadre-api admin delete -yes someone@example.com
//
// It reads DATABASE_URL and CADRE_API_DB_SCHEMA, and CADRE_RELAY_REDIS_URL/_PREFIX to tell the
// relay what changed -- not the service's whole configuration: an operator responding to abuse
// should not need the signing key to hand. It does not migrate; it refuses a schema older than
// the suspension table rather than failing on a missing relation.

const adminCommand = "admin"

// adminBudget bounds one command. A deletion of an account with many machines is a few hundred
// statements; a minute is generous and still fails rather than hanging a shell.
const adminBudget = time.Minute

// adminMinimumMigration is the schema version whose tables this tool needs (00015, the suspension
// table).
const adminMinimumMigration = 15

// exitPartial is the exit code for "done, but the relay was not told". Distinct from 1 so a
// script can tell a deletion that did not happen from one whose notices did not arrive -- running
// the command again would only answer "no such account".
const exitPartial = 2

const adminUsage = `usage: cadre-api admin <command> [flags] [account]

commands:
  signups   [-since 168h] [-limit 50] [-json]   list recent sign-ups, newest first
  suspend   [-reason text] <id|email>           stop an account: no new tokens; issued tokens,
                                                credentials and relay sockets are revoked now
  unsuspend <id|email>                          lift a suspension (the account signs in again)
  link-clerk -issuer <url> -subject <sub> <id|email> link a verified Clerk identity to an existing account
  delete    -yes <id|email>                     delete the account and everything it owns
  machines  [-json] <id|email>                  list the machines an account owns, oldest first
  remove-machine -yes <machine id>              delete one machine (sessions, shares, grants) and
                                                revoke its token -- the remedy for an account at
                                                its machine quota

Flags go before the account. <account> is an account id or its exact email address.
Reads DATABASE_URL and CADRE_API_DB_SCHEMA, and CADRE_RELAY_REDIS_URL to notify the relay.
Exit status: 0 done, 1 refused or failed, 2 done but the relay was not (fully) notified.
`

// partialError is a command that did its database work but could not tell the relay.
type partialError struct{ message string }

func (e *partialError) Error() string { return e.message }

// adminExitCode maps runAdmin's error to the process exit status.
func adminExitCode(err error) int {
	var partial *partialError
	if errors.As(err, &partial) {
		return exitPartial
	}
	return 1
}

// runAdmin is the whole subcommand, with its environment and output injected for the tests.
func runAdmin(args []string, env config.Env, out io.Writer) error {
	if len(args) == 0 {
		_, _ = io.WriteString(out, adminUsage)
		return errors.New("admin: no command given")
	}
	command, rest := args[0], args[1:]

	// One flag set per command, so a flag that belongs to another command is an error rather than
	// silently accepted.
	flags := flag.NewFlagSet("cadre-api admin "+command, flag.ContinueOnError)
	flags.SetOutput(out)
	var since *time.Duration
	var limit *int
	var asJSON, yes *bool
	var reason *string
	var clerkIssuer, clerkSubject *string
	switch command {
	case "link-clerk":
		clerkIssuer = flags.String("issuer", "", "Clerk issuer origin")
		clerkSubject = flags.String("subject", "", "verified Clerk user subject")
	case "signups":
		since = flags.Duration("since", 7*24*time.Hour, "how far back to list sign-ups")
		limit = flags.Int("limit", 50, "the most sign-ups to list")
		asJSON = flags.Bool("json", false, "print JSON rather than a table")
	case "suspend":
		reason = flags.String("reason", "", "why the account is suspended (operator-only; empty keeps the recorded one)")
	case "unsuspend":
	case "delete", "remove-machine":
		yes = flags.Bool("yes", false, "confirm an irreversible deletion")
	case "machines":
		asJSON = flags.Bool("json", false, "print JSON rather than a table")
	case "help", "-h", "--help":
		_, _ = io.WriteString(out, adminUsage)
		return nil
	default:
		_, _ = io.WriteString(out, adminUsage)
		return fmt.Errorf("admin: unknown command %q", command)
	}
	if err := flags.Parse(rest); err != nil {
		return err
	}
	if command == "link-clerk" && (!clerk.ValidIssuer(*clerkIssuer) || *clerkSubject == "" || len(*clerkSubject) > 255) {
		return errors.New("admin link-clerk requires -issuer <https origin> and -subject <verified Clerk user id>")
	}

	var account string
	if command == "signups" {
		switch {
		case flags.NArg() != 0:
			return errors.New("admin signups takes no account")
		case *limit < 1:
			return errors.New("admin signups: -limit must be positive")
		case *since <= 0:
			return errors.New("admin signups: -since must be positive")
		}
	} else {
		for _, extra := range flags.Args()[min(1, flags.NArg()):] {
			if strings.HasPrefix(extra, "-") {
				return fmt.Errorf("admin %s: flags go before the account (%q came after it)", command, extra)
			}
		}
		if flags.NArg() != 1 {
			if command == "remove-machine" {
				return errors.New("admin remove-machine needs exactly one machine id (see `admin machines <account>`)")
			}
			return fmt.Errorf("admin %s needs exactly one account (an id or an email address)", command)
		}
		account = strings.TrimSpace(flags.Arg(0))
	}
	if command == "delete" && !*yes {
		return errors.New("admin delete is irreversible: pass -yes to confirm (suspend is the reversible answer)")
	}
	if command == "remove-machine" && !*yes {
		return errors.New("admin remove-machine is irreversible: pass -yes to confirm")
	}

	url := strings.TrimSpace(env(config.EnvDatabaseURL))
	schemaName := strings.TrimSpace(env(config.EnvDatabaseSchema))
	if url == "" || schemaName == "" {
		return fmt.Errorf("admin: %s and %s must be set (the service's own values)",
			config.EnvDatabaseURL, config.EnvDatabaseSchema)
	}
	ctx, cancel := context.WithTimeout(context.Background(), adminBudget)
	defer cancel()
	database, err := db.Open(ctx, db.Config{URL: url, Schema: schemaName})
	if err != nil {
		return err
	}
	defer func() { _ = database.Close() }()
	minimumMigration := int64(adminMinimumMigration)
	if command == "link-clerk" {
		minimumMigration = 23
	}
	if version, err := database.MigrationVersion(ctx); err != nil {
		return fmt.Errorf("admin: cannot read the schema version: %w", err)
	} else if version < minimumMigration {
		return fmt.Errorf("admin: the %q schema is at migration %d and this tool needs %d; "+
			"start cadre-api from this build once so it migrates", schemaName, version, minimumMigration)
	}
	store := lifecycle.NewStore(schemaName)
	writer := org.NewWriter(database.Writer)

	if command == "signups" {
		signups, err := org.RecentSignups(ctx, database.Reader, store, time.Now().Add(-*since), *limit)
		if err != nil {
			return err
		}
		return printSignups(out, signups, *asJSON)
	}

	if command == "remove-machine" {
		machineID := account
		err := writer.Do(ctx, func(ctx context.Context, s *org.Session) error {
			return s.RemoveMachine(ctx, store, machineID)
		})
		if errors.Is(err, org.ErrNotFound) {
			return fmt.Errorf("admin remove-machine: no machine %q", machineID)
		}
		if err != nil {
			return err
		}
		_, err = fmt.Fprintf(out, "removed machine %s: its sessions, shares and key grants are gone and its "+
			"token is revoked; its owner can enrol it again\n", machineID)
		return err
	}

	userID, err := org.ResolveAccount(ctx, database.Reader, account)
	if err != nil {
		return err
	}
	switch command {
	case "link-clerk":
		err := accounts.NewWriter(database.Writer).Do(ctx, func(ctx context.Context, s *accounts.Session) error {
			return s.LinkClerk(ctx, userID, strings.TrimRight(*clerkIssuer, "/"), *clerkSubject)
		})
		if err != nil {
			return err
		}
		_, err = fmt.Fprintf(out, "linked account %s to Clerk subject %s at %s\n", userID, *clerkSubject, *clerkIssuer)
		return err
	case "machines":
		machines, err := org.MachinesOf(ctx, database.Reader, userID)
		if err != nil {
			return err
		}
		return printMachines(out, machines, *asJSON)
	case "suspend":
		var fresh bool
		var notices org.AccountNotices
		err = writer.Do(ctx, func(ctx context.Context, s *org.Session) error {
			var err error
			fresh, notices, err = s.SuspendAccount(ctx, store, userID, *reason, "")
			return err
		})
		if err != nil {
			return err
		}
		verb := "suspended"
		if !fresh {
			verb = "was already suspended; revoked again"
		}
		if _, err := fmt.Fprintf(out, "%s %s: no new tokens; issued tokens, refresh tokens, auth keys "+
			"and relay sockets are revoked\n", userID, verb); err != nil {
			return err
		}
		return notify(ctx, env, out, userID, notices)
	case "unsuspend":
		var lifted bool
		err = writer.Do(ctx, func(ctx context.Context, s *org.Session) error {
			var err error
			lifted, err = s.UnsuspendAccount(ctx, store, userID)
			return err
		})
		if err != nil {
			return err
		}
		if !lifted {
			_, err = fmt.Fprintf(out, "%s was not suspended\n", userID)
			return err
		}
		_, err = fmt.Fprintf(out, "%s unsuspended: it can sign in again; tokens from before stay revoked, "+
			"and its shares on other people's machines return when those daemons next reconnect\n", userID)
		return err
	default: // delete
		var report org.AccountDeletion
		err = writer.Do(ctx, func(ctx context.Context, s *org.Session) error {
			var err error
			report, err = s.DeleteAccount(ctx, store, userID, "")
			return err
		})
		var sole *org.SoleOwnerError
		if errors.As(err, &sole) {
			names := make([]string, 0, len(sole.Workspaces))
			for _, workspace := range sole.Workspaces {
				names = append(names, fmt.Sprintf("%s (%s): %s", printable(workspace.Name), workspace.ID, workspace.Reason))
			}
			return fmt.Errorf("admin delete refused, nothing was changed: %s. Deleting would destroy or orphan "+
				"another person's data -- suspend the account instead", strings.Join(names, "; "))
		}
		if err != nil {
			return err
		}
		if _, err := fmt.Fprintf(out, "deleted %s: %d device(s), %d machine(s), %d membership(s) removed, %d workspace(s) deleted\n",
			report.UserID, report.Devices, report.Machines, report.MembershipsRemoved, len(report.WorkspacesDeleted)); err != nil {
			return err
		}
		return notify(ctx, env, out, userID, report.Notices)
	}
}

// adminNotifyBudget bounds how long a command waits for its notices to reach Redis.
const adminNotifyBudget = 10 * time.Second

// notify sends a suspension's or a deletion's notices over the org bus, exactly as the route does
// (server.NotifyAccountDeletion), and waits for them to be published: this process exits as soon as
// it returns, and a queued message dies with it. Every failure here is a partialError -- the
// database work is done -- and lists what was not sent, so it can be acted on.
func notify(ctx context.Context, env config.Env, out io.Writer, userID string, notices org.AccountNotices) error {
	expected := len(notices.ChangedWorkspaces) + len(notices.RevokedMachines)
	if expected == 0 {
		return nil
	}
	unsent := func(why string) error {
		workspaces := make([]string, 0, len(notices.ChangedWorkspaces))
		for _, workspace := range notices.ChangedWorkspaces {
			workspaces = append(workspaces, workspace.WorkspaceID)
		}
		return &partialError{message: fmt.Sprintf("admin: done, but %d notice(s) were not sent (%s). "+
			"Machines whose daemons keep %s in their share lists until they reconnect: [%s]. "+
			"Workspaces whose members were not told: [%s]",
			expected, why, userID, strings.Join(notices.RevokedMachines, ", "), strings.Join(workspaces, ", "))}
	}
	redisURL := strings.TrimSpace(env(config.EnvRedisURL))
	if redisURL == "" {
		return unsent(config.EnvRedisURL + " is not set")
	}
	carrier, err := relay.NewRedis(ctx, relay.RedisConfig{
		URL: redisURL, Prefix: strings.TrimSpace(env(config.EnvRedisPrefix)), NodeID: "api-admin-" + relay.NewNodeID(),
	})
	if err != nil {
		return unsent(err.Error())
	}
	publisher := relay.NewOrgPublisher(relay.OrgPublisherConfig{Bus: carrier, NodeID: carrier.NodeID()})
	defer func() { _ = publisher.Close() }()
	runCtx, stop := context.WithCancel(ctx)
	defer stop()
	go publisher.Run(runCtx)

	server.NotifyAccountDeletion(ctx, orgsink.New(publisher), userID, notices)
	deadline := time.Now().Add(adminNotifyBudget)
	for {
		status := publisher.Status()
		if done := status.Published + status.Failed + status.Dropped; done >= uint64(expected) {
			if status.Published < uint64(expected) {
				return unsent(fmt.Sprintf("only %d reached Redis", status.Published))
			}
			_, err := fmt.Fprintf(out, "sent %d notice(s) to the relay\n", expected)
			return err
		}
		if time.Now().After(deadline) {
			return unsent("still queued after " + adminNotifyBudget.String())
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// printable drops control characters, so a stored value cannot write terminal escape sequences
// into the operator's shell.
func printable(value string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, value)
}

func printSignups(out io.Writer, signups []org.Signup, asJSON bool) error {
	if asJSON {
		encoder := json.NewEncoder(out)
		encoder.SetIndent("", "  ")
		return encoder.Encode(signups)
	}
	table := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(table, "CREATED\tID\tEMAIL\tVERIFIED\tDEVICES\tMACHINES\tSUSPENDED")
	for _, signup := range signups {
		suspended := "-"
		if signup.Suspended {
			suspended = "yes"
			if signup.SuspendReason != "" {
				suspended += " (" + printable(signup.SuspendReason) + ")"
			}
		}
		verified := "no"
		if signup.EmailVerified {
			verified = "yes"
		}
		_, _ = fmt.Fprintf(table, "%s\t%s\t%s\t%s\t%d\t%d\t%s\n",
			signup.CreatedAt.UTC().Format(time.RFC3339), signup.ID, printable(signup.Email), verified,
			signup.Devices, signup.Machines, suspended)
	}
	if err := table.Flush(); err != nil {
		return err
	}
	_, err := fmt.Fprintf(out, "%d account(s)\n", len(signups))
	return err
}

func printMachines(out io.Writer, machines []org.OwnedMachine, asJSON bool) error {
	if asJSON {
		encoder := json.NewEncoder(out)
		encoder.SetIndent("", "  ")
		return encoder.Encode(machines)
	}
	table := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(table, "CREATED\tID\tNAME\tWORKSPACE\tSESSIONS")
	for _, machine := range machines {
		workspace := machine.WorkspaceID
		if workspace == "" {
			workspace = "-"
		}
		_, _ = fmt.Fprintf(table, "%s\t%s\t%s\t%s\t%d\n", machine.CreatedAt.UTC().Format(time.RFC3339),
			machine.ID, printable(machine.Name), workspace, machine.Sessions)
	}
	if err := table.Flush(); err != nil {
		return err
	}
	_, err := fmt.Fprintf(out, "%d machine(s)\n", len(machines))
	return err
}
