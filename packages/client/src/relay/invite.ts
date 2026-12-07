/**
 * Reading an invite to a **server** — a link that says *where*, and nothing else.
 *
 * There is no server-level invite in the protocol. The relay mints invites for *workspaces*
 * (`POST /workspaces/:id/invites`, redeemed by `controller.joinWorkspace`); joining the server
 * itself is registration plus device enrolment, which is what `SignInDialog` walks through. So a
 * "server invite link" is a convenience for the one thing a person cannot be expected to know —
 * the address — and this function's whole job is to get an origin out of whatever they pasted.
 *
 * If a server-level token ever exists, it belongs here: the return type grows a field, the
 * dialog carries it into enrolment, and the accepted shapes below stay as they are.
 *
 * The *workspace* invite reader lives here too - {@link parseWorkspaceInvite} and
 * {@link workspaceInviteLink} - because both halves of one link belong in one file: the page that
 * mints `cadre://join?code=&relay=` and the box that reads it cannot be allowed to drift, and
 * `readJoinLink` is the single definition of what a join link is that both parsers share.
 *
 * Deliberately pure and `fetch`-free. Whether that origin is a CADRE relay is `probeRelay`'s
 * question, asked immediately afterwards and before any password is typed.
 */

export type ServerInvite = { relayUrl: string } | { problem: string };

/**
 * Accepts, in this order:
 *
 * - `cadre://join?relay=<url>` — the app's own link shape, and the only one that can carry more
 *   later without changing what the other shapes mean;
 * - any `https://host/...` URL, including a `/join/<code>` path a relay might hand out — the
 *   origin is taken and the rest dropped;
 * - a bare host (`relay.example.com`), which is what people type when told "the address".
 *
 * The result is an origin (`https://host:port`), because that is what a `relayUrl` is everywhere
 * else in the store, and what `probeRelay` reduces its answer to anyway.
 */
export function parseServerInvite(raw: string): ServerInvite {
  const trimmed = raw.trim();
  if (trimmed === "") return { problem: "Paste an invite link or a server address." };

  if (isJoinLinkAttempt(trimmed)) {
    const link = readJoinLink(trimmed, "That is not an invite link to a server.");
    if ("problem" in link) return link;
    const relay = link.params.get("relay")?.trim() ?? "";
    // A link with no `relay` is not a link to somewhere: there is nothing else in it that names a
    // server, and guessing an origin from the app's own scheme would guess wrong silently.
    if (relay === "") return { problem: "That invite link does not name a server." };
    return originOf(relay);
  }

  return originOf(trimmed);
}

/**
 * An invite to a **workspace**: the `code` the relay minted, and the server it is good on.
 *
 * `relayUrl` is optional because the thing a person is most often handed is the bare code - it is
 * what `POST /workspaces/:id/invites` returns and what fits in a chat message - and a bare code is
 * good on the server you are already signed in to. A `cadre://join` link carries both, which is what
 * lets a reader notice they are about to redeem it on the wrong server.
 */
export type WorkspaceInvite =
  | {
      code: string;
      relayUrl?: string;
      /**
       * Which kind of secret the *link* said this is, when a link said so at all.
       *
       * Absent for a bare paste, which carries no such claim and has to be guessed at by
       * {@link classifyWorkspaceSecret}. Present only for `cadre://join?code=` or `?key=`, and that is
       * the whole point of having two parameters: a caller that then re-guessed from 43 characters of
       * base64url would make `key=` buy nothing, and would send a workspace **bearer key** to the
       * invite-redeem endpoint as its fallback — a secret handed to a call nobody asked for.
       */
      kind?: Exclude<WorkspaceSecretShape, "unknown">;
    }
  | { problem: string };

/**
 * What a pasted workspace secret **looks like** — never what it is.
 *
 * Two things can be handed to someone joining a workspace, and only one of them existed here before:
 *
 * - an **invite code**, redeemed by `controller.joinWorkspace`. `inviteCode`
 *   (`services/api/internal/org/credentials.go`) is exactly 10 characters of Crockford-ish base32.
 * - a **workspace auth key**, redeemed by enrolling a machine. `newBearerToken`
 *   (`services/api/internal/server/accounts_writes.go`) is 32 random bytes base64url ⇒ 43 characters.
 *   Redeeming one with a user token both enrols the machine *and* joins the person to the workspace
 *   (`enrollMachine` calls `AddWorkspaceMemberIfAbsent`), which is why an admin can hand one to a
 *   member who cannot mint their own — the designed enrolment-as-onboarding path.
 *
 * **This chooses which call to try first. It never refuses.** The rest of this file's standing rule is
 * that codes are opaque relay-minted strings and a client validating their shape starts rejecting
 * secrets the relay considers valid; that rule is not suspended because there are now two kinds. So
 * `"unknown"` means "try the likelier one and then the other", and a caller that treated it as an
 * error would be the very bug this comment exists to prevent.
 */
export type WorkspaceSecretShape = "invite" | "authKey" | "unknown";

export function classifyWorkspaceSecret(raw: string): WorkspaceSecretShape {
  const trimmed = raw.trim();
  // Single-use invite codes are 10 chars of Crockford-ish base32; multi-use invite link codes are 16.
  if (/^[A-Z2-7]{10}$/.test(trimmed) || /^[A-Z2-7]{16}$/.test(trimmed)) return "invite";
  if (/^[A-Za-z0-9_-]{43}$/.test(trimmed)) return "authKey";
  return "unknown";
}

/**
 * Read whatever was pasted into the "invite code" box.
 *
 * Two shapes, and the second is why this exists: a `cadre://join?relay=<url>&code=<code>` link is
 * what the invite page hands out, and before this the box took only the raw code - so the link the
 * app itself generated was the one thing it could not accept. Anything that is not a `cadre:` link
 * is returned verbatim as a code, deliberately: invite codes are opaque relay-minted strings, and a
 * client that tried to validate their shape would start refusing codes the relay considers valid.
 *
 * Pure, like {@link parseServerInvite}. Whether the code is live, unexpired and unredeemed is
 * `POST /invites/workspace/consume`'s answer and nothing this side can know.
 */
export function parseWorkspaceInvite(raw: string): WorkspaceInvite {
  const trimmed = raw.trim();
  if (trimmed === "") return { problem: "Paste an invite code or link." };

  if (isWebJoinLinkAttempt(trimmed)) {
    return parseWebJoinLink(trimmed);
  }

  if (!isJoinLinkAttempt(trimmed)) return { code: trimmed };

  const link = readJoinLink(trimmed, "That is not an invite link.");
  if ("problem" in link) return link;
  /*
   * `code` or `key`, and the parameter is what disambiguates them rather than their shape.
   *
   * A link the app generated says which kind it carries, so `classifyWorkspaceSecret` - a guess - is
   * not consulted for one, and `kind` is what carries that claim out of here. Returning the secret
   * alone would throw the claim away and leave the caller guessing from 43 characters of base64url,
   * which is `key=`'s entire reason for existing. `code` wins when both are present: a link carrying
   * two secrets is not a shape this app mints, and picking the older meaning is the one choice that
   * cannot change what an existing link does.
   */
  const invite = link.params.get("code")?.trim() ?? "";
  const key = link.params.get("key")?.trim() ?? "";
  const code = invite !== "" ? invite : key;
  const kind: Exclude<WorkspaceSecretShape, "unknown"> = invite !== "" ? "invite" : "authKey";
  // A `cadre://join` link with a relay and no code is a *server* invite - `parseServerInvite`'s job,
  // and reached from "Join a server" rather than from this box. Saying so beats redeeming "".
  if (code === "") return { problem: "That link does not carry an invite code." };
  const relay = link.params.get("relay")?.trim() ?? "";
  if (relay === "") return { code, kind };
  const origin = originOf(relay);
  if ("problem" in origin) return origin;
  return { code, relayUrl: origin.relayUrl, kind };
}

/**
 * Is this even trying to be one of the app's links?
 *
 * Split from the reading so that a bare invite code is never mistaken for a malformed link: a code
 * containing a colon would otherwise be reported as "not readable" rather than tried as a code.
 */
function isJoinLinkAttempt(trimmed: string): boolean {
  return /^cadre:/i.test(trimmed);
}

function isWebJoinLinkAttempt(trimmed: string): boolean {
  return /^https?:\/\//i.test(trimmed);
}

function parseWebJoinLink(trimmed: string): WorkspaceInvite {
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { problem: "That invite link is not readable." };
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    return { problem: "An invite link must use https://." };
  }
  const pathname = url.pathname.replace(/\/+$/, "");
  if (pathname !== "/join") {
    return { problem: "That is not an invite link." };
  }
  if (url.username !== "" || url.password !== "") {
    return { problem: "Remove the username and password from the address." };
  }
  const invite = url.searchParams.get("code")?.trim() ?? "";
  const key = url.searchParams.get("key")?.trim() ?? "";
  const code = invite !== "" ? invite : key;
  const kind: Exclude<WorkspaceSecretShape, "unknown"> = invite !== "" ? "invite" : "authKey";
  if (code === "") return { problem: "That link does not carry an invite code." };
  return { code, relayUrl: `${url.protocol}//${url.host}`, kind };
}

/**
 * `cadre://join`, not any `cadre:` link that happens to carry the parameters we want.
 *
 * The app owns this scheme and will grow other links in it, so accepting every one of them here
 * would let an unrelated deep link - `cadre://open?relay=...` - be pasted into one of these boxes
 * and silently read as an invitation. This is where the shape is defined rather than a rule imposed
 * on existing ones.
 *
 * Both spellings count: `cadre://join?relay=` puts the word in the host and `cadre:join?relay=` puts
 * it in the path (a non-special scheme with no `//` has no authority at all), and someone pasting a
 * link cannot be expected to know which one they were handed.
 *
 * Shared by both parsers so the two can never come to disagree about what a join link is. What a
 * *wrong* link is told, though, is the caller's: the two boxes are reached from different questions
 * ("which server?" and "which workspace?"), so each supplies the sentence that answers its own.
 */
function readJoinLink(
  trimmed: string,
  notJoin: string,
): { params: URLSearchParams } | { problem: string } {
  let link: URL;
  try {
    link = new URL(trimmed);
  } catch {
    return { problem: "That invite link is not readable." };
  }
  const target = (link.hostname !== "" ? link.hostname : link.pathname.replace(/^\/+/, "")).toLowerCase();
  if (target !== "join") return { problem: notJoin };
  return { params: link.searchParams };
}

/**
 * The link the invite page hands out, and the only place its shape is written down.
 *
 * `code` first so the eye lands on the part that is secret and single-use; `relay` follows because
 * it is the part a reader can sanity-check against the server they are on. Both encoded, since a
 * relay url carries `:` and `/` and an invite code is whatever the relay minted.
 */
export function workspaceInviteLink(relayUrl: string, code: string): string {
  const params = new URLSearchParams({ code, relay: relayUrl });
  return `cadre://join?${params.toString()}`;
}

/**
 * Clickable HTTPS landing link served by `packages/web` at `/join?code=...` (#999 §2).
 * Works in any browser (including when CADRE is not installed yet) and can also be pasted
 * directly into the desktop app's `+ -> Join` box.
 */
export function workspaceWebInviteLink(relayUrl: string, code: string): string {
  const base = relayUrl.replace(/\/+$/, "");
  const params = new URLSearchParams({ code });
  return `${base}/join?${params.toString()}`;
}

/**
 * The same link for a workspace **auth key**, which onboards a member and enrols their machine in one
 * redemption.
 *
 * A separate parameter rather than reusing `code=` because the two are redeemed by different calls,
 * and a link that does not say which one it carries leaves the reader guessing from 43 characters of
 * base64url. `parseWorkspaceInvite` reads both, so a person only ever pastes what they were sent.
 */
export function workspaceKeyLink(relayUrl: string, key: string): string {
  const params = new URLSearchParams({ key, relay: relayUrl });
  return `cadre://join?${params.toString()}`;
}

function originOf(raw: string): ServerInvite {
  /*
   * A colon alone does not mean a scheme.
   *
   * `relay.example.com:8443` is what a self-hosted relay's address looks like, and every character
   * before that colon is legal in a scheme - so the obvious test (`/^[a-z][a-z0-9+.-]*:/`, which is
   * what `relay/version.ts` still uses) reads it as the scheme `relay.example.com:` and this
   * function then refuses it as not-http. A port is digits, so: a scheme is a colon followed by
   * `//`, or by something that cannot be a port.
   *
   * https, not http, when there is no scheme at all: the guess a person's typing invites is the one
   * that cannot leak their password. A dev relay on loopback is cleartext and has to say so - typing
   * `http://localhost:3000` is honoured, `localhost:3000` is not silently downgraded to it.
   */
  const withScheme = /^[a-z][a-z0-9+.-]*:(\/\/|[^0-9])/i.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return { problem: "That is not a valid address." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { problem: "A server address has to start with https://." };
  }
  if (url.hostname === "") return { problem: "That is not a valid address." };
  // Same refusal as `relay/version.ts`, for the same reason: credentials in the authority are sent
  // to whatever host follows them, and the host is the part a reader's eye skips.
  if (url.username !== "" || url.password !== "") {
    return { problem: "Remove the username and password from the address." };
  }
  return { relayUrl: `${url.protocol}//${url.host}` };
}
