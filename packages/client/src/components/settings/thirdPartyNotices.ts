/**
 * The repository's `THIRD_PARTY_NOTICES`, as text, for the About box (#740, #753).
 *
 * The installer bundles the same file as a Tauri resource (`tauri.conf.json` `bundle.resources`),
 * and both copies come from the one file at the repository root in the same build, so what the
 * About box shows is what the installation carries. It is read into the page at build time rather
 * than off disk at run time because that also works in the browser build, which has no resource
 * directory, and needs no new command from the Rust shell.
 *
 * A dynamic import so the ~30 KB of text is its own chunk, fetched only when somebody asks.
 */
export async function loadThirdPartyNotices(): Promise<string> {
  return (await import("../../../../../THIRD_PARTY_NOTICES?raw")).default;
}
