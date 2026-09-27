/**
 * The three decisions the Plugin Store has to make *before* a `machine.plugins.install` leaves — and
 * none of which need React, a store or a daemon.
 *
 * Pure on purpose. Everything here is either a sentence to draw ({@link describeSource}), a refusal
 * to draw instead of sending ({@link parseInstallUrl}), or whether to draw a button at all
 * ({@link canInstallFromFile}); putting them behind a component would mean rendering a page to
 * check whether `ftp://` is admitted, so they live here and the page reads their answers.
 */

import type { PluginInstallRequestMsg } from "@cadre/protocol";

/** How one source reads to a person: the thing being added, and where it comes from. */
export interface SourceDescription {
  /** What is being added — an archive's file name, a URL's file name, a registry id. */
  label: string;
  /** Where it comes from — the whole path, the whole URL, the registry's base. */
  detail: string;
}

/** The last `/`- or `\`-separated segment of `path`, or the whole string when it has none. */
function lastSegment(path: string): string {
  const segments = path.split(/[/\\]/).filter((segment) => segment.length > 0);
  return segments.at(-1) ?? path;
}

/**
 * Name a source for the confirmation dialog.
 *
 * Two fields rather than one sentence because the dialog draws them differently and at different
 * sizes: the `label` is what a person recognises ("asset-studio-1.2.0.tgz"), the `detail` is the
 * whole thing they should be able to check before pressing Add. Never truncated here — a helper that
 * shortened a path would be deciding, invisibly, how much of it the reader is allowed to verify.
 *
 * Both fields are always non-empty: a source with nothing recognisable in it (a URL that is only a
 * host, a path that is only separators) falls back to the host, or to the raw string.
 */
export function describeSource(source: PluginInstallRequestMsg): SourceDescription {
  if (source.kind === "path") {
    return { label: lastSegment(source.path), detail: source.path };
  }
  if (source.kind === "url") {
    let label = lastSegment(source.url);
    try {
      const parsed = new URL(source.url);
      const named = lastSegment(parsed.pathname);
      label = named.length > 0 && named !== "/" ? named : parsed.host;
    } catch {
      // Unparsable here means the caller skipped `parseInstallUrl`; the raw string is still the
      // honest thing to show, and the daemon is what refuses it.
    }
    return { label, detail: source.url };
  }
  return { label: `${source.pluginId}@${source.version}`, detail: source.registry };
}

/** Why {@link parseInstallUrl} refused, as a code the page maps to a sentence. */
export type InstallUrlRefusal = "empty" | "unparsable" | "scheme" | "tooLong";

export type ParsedInstallUrl =
  | { ok: true; url: string }
  | { ok: false; reason: InstallUrlRefusal };

/**
 * The longest URL `PluginInstallSourceUrl` admits. Checked here so an over-long paste is refused
 * inline, where the person can shorten it, rather than by the daemon's parser after a round trip.
 */
const MAX_URL_LENGTH = 2048;

/**
 * Turn what somebody typed into a URL the daemon will accept, or a reason not to send it.
 *
 * **`http`/`https` only**, which is the same guard `PluginInstallSourceUrl` carries and for the same
 * reason: the daemon *fetches* this, so a scheme its fetch stack might resolve locally (`file:`, and
 * whatever else a URL parser admits) turns "download this package" into "read the daemon's own
 * disk". Refusing here is a convenience; the schema and the daemon are the enforcement.
 *
 * **Trimmed, and otherwise untouched.** In particular the userinfo and query are *kept*, unlike the
 * daemon's `installed.json` record — that file is pasted into bug reports, so the daemon strips a
 * token out of what it writes down. Stripping them *here* would send a URL that does not fetch, so
 * the client sends the working one and lets the daemon decide what to remember.
 */
export function parseInstallUrl(text: string): ParsedInstallUrl {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { ok: false, reason: "empty" };
  if (trimmed.length > MAX_URL_LENGTH) return { ok: false, reason: "tooLong" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "unparsable" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: "scheme" };
  }
  return { ok: true, url: trimmed };
}

/**
 * Whether *Add from file…* means anything right now.
 *
 * A path names a file on the machine that will read it, so both halves are load-bearing and neither
 * is a proxy for the other: `machineIsLocal` because the daemon resolves the path on *its* disk, and
 * a path picked here does not exist on a machine across a relay; `inTauri` because a plain browser
 * tab has no native dialog to open and nothing honest to put in the field instead.
 */
export function canInstallFromFile(machineIsLocal: boolean, inTauri: boolean): boolean {
  return machineIsLocal && inTauri;
}
