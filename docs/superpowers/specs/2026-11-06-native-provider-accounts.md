# Native coding-provider accounts

G06 adds several local Claude/Codex login accounts, separately from CADRE relay accounts and
the existing endpoint/API-token profiles. It uses vendor-supported isolated account homes;
CADRE never copies a vendor credential, reads its token, or implements another OAuth flow.

## Vendor contract checked on 2026-11-06

- [Claude authentication](https://code.claude.com/docs/en/authentication) explicitly supports
  multiple accounts using `CLAUDE_CONFIG_DIR`. On macOS its Keychain entry is scoped to this
  directory; file fallback uses that directory. `settingSources: []` remains mandatory.
- [Codex authentication](https://learn.chatgpt.com/docs/auth) supports `CODEX_HOME` and
  `cli_auth_credentials_store = "file"`. Managed launches force file custody so an OS keyring
  cannot alias another home. Admin restrictions remain authoritative; failure does not fall back.
- Measured without credentials: Claude 2.1.280 reports logged out with a temporary config
  directory; Codex 0.164.0 app-server `account/read` with `refreshToken: false` returns no account
  with a temporary `CODEX_HOME`. Neither probe logs in or changes a user's configuration.

## Custody and identity

`<state>/provider-accounts/` is owner-only (0700 on Unix, protected owner/SYSTEM DACL on
Windows). Its versioned metadata has a maximum of 32 profiles per vendor. Identifiers are
generated canonical UUIDs, never user paths. Names are short display labels. A selected account
is a default for future new CLI-auth conversations; existing endpoint-profile and settings-file
modes retain their meaning. Native-account controls say explicitly that relay accounts are separate.

The vendor owns credentials inside an account's private home. CADRE creates its own home and forces
Codex file custody with a launch override; it never writes the user's ambient vendor files. No credentials
appear in metadata, commands, logs, summaries, or RPC frames. Account metadata updates and pins
use private atomic files and a cross-process lock; malformed/version-unknown/symlink state fails
closed instead of resetting the store. Account identifiers and names are validated on reads too.

The first start pins the CADRE session to the selected account or the ambient home. In the local prerequisite, managed starts/resumes
require the existing trusted `owner_local` context; owner-only provider probes carry a separate
internal native-account permit and a synthetic custody id without receiving session tools. Prompt
enhancement has no owner-specific permit yet and refuses a managed selection. A native id by itself
grants no access. A native
resume/fork inherits the source native id's pin; an unknown legacy source remains ambient even
after a managed default was selected. Native aliases are registered after handshake and on later native-id corrections, before returning
the started handle/id or exposing the corresponding event. Changing
the selection cannot change a running or dormant session. A conflicting native alias fails and
stops the newly launched child. Missing homes or corrupt pins fail instead of falling back.

Once a profile has been used, it is sealed against manual re-login through CADRE. This prevents
a login changing the credentials underneath a running or resumable session. Vendor-managed
token refresh continues normally. For another identity, create another profile. Retiring hides
the profile from future selection and clears its default; it preserves its home and session pins.
Credential erasure/logout is deliberately a separate future lifecycle, not a misleading delete.

Managed launches remove inherited provider auth, cloud-selection and endpoint variables before
injecting their isolated home. A binding with explicit provider credentials, endpoint or home
conflicts with a managed account and is refused. They never blend two identities. No daemon
process environment is changed. Vendor agents' own shell children inherit the vendor credentials,
as they already do for ordinary CLI logins; CADRE's independent terminal environment is unchanged.

Transcript lookup and Claude restoration use the persisted account home, including after daemon
restart, retirement and a changed selection. Existing Codex restoration remains unavailable because
its filename includes a creation timestamp. Managed history is not silently sought in the ambient
account. A missing/corrupt binding returns no transcript rather than another account's transcript.

## Delivery

The first independently useful PR provides local `cadre provider-accounts` create/list/select/
retire/login commands, native routing and persistent pins. Login runs the vendor's own interactive
login command while holding the custody lock, and only before first use. A durable in-progress
reservation is published before that command: an interrupted CADRE process leaves the account
quarantined against launch/re-login because its vendor child may survive. Retire and replace it;
no PID-based automatic recovery can silently remove that reservation. It does not consume a
prompt or switch a real account during development. It explicitly documents the local CLI scope.

The follow-up exposes the same store through owner-only correlated local/relay commands and the
Providers page. It offers explicit selection for future new chats, retirement, and local vendor
login guidance. Provider quota/reset data comes from G08's session-native RPCs; unavailable or
stale data stays labelled, and selecting an alternate account requires a deliberate action.
There is no automatic retry under another account, no live credential switch, and no GearZero
OAuth surface. G06 stays partial until that follow-up and its acceptance checks are complete.

## Verification

Tests must fail without pinning: select A, start/pin a chat, select B, resume and fork the chat,
and verify A remains its home after recreating the store. Test unknown legacy resumes, ambient
pins, cross-vendor aliases, retirement, login sealing, corrupted/oversized metadata, path traversal,
symlinks, private modes and concurrent writers. Child-process tests verify removal of inherited
auth and preservation of ordinary environment, without real credentials or inference. Transcript
tests put identical native ids in two homes and verify the pinned root and Claude restore path.
CLI tests exercise create/select/list and isolated vendor invocation with fake binaries.

Run the repository local suites/lints, independently review the finished artifact, triage every
finding, and open reviewed PRs without merging. GUI follow-up additionally needs viewed screenshots
and browser tests. No tests read or change real provider credentials or vendor configuration.

## Independent spec review disposition

Claude CLI was unavailable (HTTP 503); a fresh Codex CLI session reviewed the inline artifact.

1. Credential access by a session controller: rejected as a new defect. This is the existing
   explicit session-sharing trust boundary, documented in `providers.rs`'s module and
   `ProvidersStore::session_env` contract. A vendor agent executes user commands with its own
   credentials. A protected home excludes other OS users and CADRE filesystem RPCs, not the
   machine owner or an agent deliberately granted control of that owner's session.
2. Machine-wide default: rejected as a caller-scoped requirement. Provider settings already belong
   to the machine (`BridgedAdapter::start`); controls explicitly name future new chats on that
   machine. The prerequisite additionally restricts managed starts to trusted local owner context.
3. Native source authorization: confirmed. A native id alone must not authorize adoption of an
   isolated account. The local prerequisite checks `owner_local` before sealing/writing a managed
   pin. A later remote surface needs verified owner/source authorization, not request correlation.
4. Enforceable environment/settings isolation: confirmed as a verification requirement. Claude's
   host keeps `settingSources: []`; managed login also uses `--setting-sources ''` in its own cwd.
   The shared auth-variable filter is exercised with synthetic inherited auth in a subprocess,
   and Codex forces file storage on every managed app-server/login launch. Binding CLI argument
   overrides are refused for managed accounts because they could reintroduce auth/settings.
5. Out-of-band same-user login: rejected as an OS security claim. The guarantee explicitly covers
   CADRE selection and login operations. The OS account owner can modify its own files or run a
   vendor CLI; protection from that owner is neither provided nor claimed. No token is copied or
   fingerprinted in an attempt to prevent the vendor's legitimate refresh.
6. Retirement must revoke/erase: rejected as a change to the specified operation. Retirement is
   explicitly removal from future selection, retaining resumable history and credentials. The
   command prints that fact; it does not claim logout, revocation or credential erasure.
7. Alias atomicity/namespace: confirmed as a documentation requirement, satisfied by immutable
   vendor-scoped hashed pins under the same cross-process lock. Registration occurs before
   exposing the started child/events; collision stops that child and discards the stream.

## First code review disposition

A fresh Codex CLI session reviewed the inline diff (Claude's earlier HTTP 503 required fallback).

1. Missing session identity bypasses native selection: confirmed, fixed by refusing a selected
   managed account when no custody identity exists. Owner-only probes now mint an internal id and
   carry a separate trusted permit; prompt enhancement stays fail-closed pending owner routing.
2. Required adapter option may omit a struct literal: verification hypothesis, not a demonstrated
   defect. The workspace build checks all construction sites; the bridge explicitly initializes it.
3. `&PathBuf` cannot satisfy `Into<PathBuf>`: rejected; the standard library implements this
   conversion, and the native compile accepts the call sites.
4. Binding native ids after child startup breaks before-exposure: rejected as phrased. The native
   id is available only after vendor handshake, and no handle/events are returned until registration
   succeeds. A collision stops the child before any prompt is sent. Self-review also caught that
   Claude may correct the id later; the event stream and id getter now register corrected aliases
   before exposing them, covered by a dedicated regression test.

## Final independent code review disposition

Claude's final retry returned HTTP 503 (`No available accounts`). A fresh Codex CLI session reviewed
all changed code inline. Both reported findings were confirmed against the implementation:

1. P1 ambient-home authorization bypass: fixed by rejecting homes under the protected account
   tree, including canonical symlink aliases and missing descendants. The bridge performs the
   check even without a session id, resolves case-insensitive home keys and rejects duplicates.
   Persisted ambient pins are checked too. Store and bridge regressions cover these paths.
2. P2 orphaned vendor login after parent death: fixed with a durable `loginPending` reservation
   written before the subprocess. Preparation, selection and re-login fail closed while reserved.
   An orderly vendor return clears the reservation; an interrupted parent leaves it quarantined.
   The regression releases the process lock via panic and verifies neither launch nor re-login
   proceeds. Both new store regressions were observed failing against the reviewed implementation.

The full workspace additionally caught its console-policy source guard: interactive vendor login
intentionally inherits the caller's console, now allow-listed with that reason. No hidden console
flag was added to a command whose prompts must remain visible.

The fresh follow-up review of both fixes reported one additional P2: missing migration for the new
`loginPending` field. Rejected as inapplicable: the account store is new in this uncommitted PR,
has never shipped, and has no existing user indexes. The compared pre-fix representation existed
only inside this development/review turn and disposable synthetic test directories. Defaulting an
unknown reservation to false would weaken fail-closed custody without a compatibility requirement.

## Legacy ambient-state compatibility correction

The browser rerun exposed a real regression in Asset Studio's real-daemon fixture: an existing
state directory pre-populated with plugin settings has no CADRE ownership notice, so hardening
refuses it. That refusal has always been advisory for ordinary sessions, but account preparation
was making every ambient spawn require a protected store. A dedicated real-daemon regression was
observed failing with that exact refusal. Preparation now allows an unpersisted ambient launch
only when no account tree exists and the state directory is unclaimed. It validates the ambient
home first, never creates or changes account metadata in that case, and native aliases stay
unpersisted too. Creating/selecting managed accounts still refuses that directory; any existing
account tree continues to require the full protected custody path.

A fresh Codex session reviewed this correction inline (Claude again returned HTTP 503).

1. Broad advisory-refusal predicate: rejected as a managed-account bypass. The branch requires
   the account tree to be absent, validates the ambient home before entering it and writes
   nothing. Applying the same ambient compatibility to a mistyped home/root state path does not
   authorize any protected account or claim that directory. Protected account management keeps
   the existing hardening refusal.
2. Concurrent account creation: rejected as stated. CADRE account-store creation refuses this
   unclaimed directory; it cannot concurrently create a managed selection under the same state.
   Changing the directory's ownership state is a separate owner action, and native resumes/forks
   without a known managed pin already deliberately resolve to ambient, irrespective of a newly
   selected default. New CADRE launches receive fresh custody identities.
3. Removing the entire account tree and the state ownership evidence: rejected as an external
   metadata-deletion scenario outside the custody guarantee. Erasing all pins is indistinguishable
   from a legacy installation even without this correction. A present tree with corrupted pins,
   missing managed homes or missing account entries still fails closed; the compatibility branch
   cannot run while that tree is present.
4. One-shot session assertion could race the fake start observation: confirmed, fixed before
   receiving the finding by waiting for the actual session count. The observation is only a
   settlement hint; the assertion independently waits for the session and reports daemon events.
