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

  if (/^cadre:/i.test(trimmed)) {
    let link: URL;
    try {
      link = new URL(trimmed);
    } catch {
      return { problem: "That invite link is not readable." };
    }
    /*
     * `cadre://join`, not any `cadre:` link that happens to carry a `relay=`.
     *
     * The app owns this scheme and will grow other links in it, so accepting every one of them here
     * would let an unrelated deep link - `cadre://open?relay=...` - be pasted into this box and
     * silently read as an invitation to a server. Nothing mints these links yet, so this is where
     * the shape is defined rather than a rule imposed on existing ones.
     *
     * Both spellings count: `cadre://join?relay=` puts the word in the host and `cadre:join?relay=`
     * puts it in the path (a non-special scheme with no `//` has no authority at all), and someone
     * pasting a link cannot be expected to know which one they were handed.
     */
    const target = (link.hostname !== "" ? link.hostname : link.pathname.replace(/^\/+/, "")).toLowerCase();
    if (target !== "join") return { problem: "That is not an invite link to a server." };
    const relay = link.searchParams.get("relay")?.trim() ?? "";
    // A link with no `relay` is not a link to somewhere: there is nothing else in it that names a
    // server, and guessing an origin from the app's own scheme would guess wrong silently.
    if (relay === "") return { problem: "That invite link does not name a server." };
    return originOf(relay);
  }

  return originOf(trimmed);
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
