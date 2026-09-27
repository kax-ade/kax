//! `open_external_url`: hand a URL to the user's default browser.
//!
//! ## Why this exists at all
//!
//! The device flow is the only way a human signs in from the desktop app, and it has to hand the
//! user to a browser to approve the code. The webview did that with `window.open(url, "_blank")`,
//! which a packaged WebView2 window **silently drops**: measured in the installed 0.1.0 app, the
//! call returns `null`, no HTTP request reaches the URL, no window appears and nothing is logged,
//! with and without a user gesture (issue #47). A dev build never sees it, because a browser tab
//! opening another tab is ordinary.
//!
//! ## Why a command of our own rather than the plugin's
//!
//! `tauri-plugin-opener` is the supported way to reach the default browser, but registering it
//! (`.plugin(tauri_plugin_opener::init())`) publishes three commands to the webview — `open_url`,
//! `open_path` and `reveal_item_in_dir` — and the narrowest useful grant for the first,
//! `opener:allow-open-url` scoped to `http`/`https`, still lets a caller pass `with`, naming the
//! program that opens it. `capabilities/default.json` is commented at length about keeping this
//! webview narrow (decisions doc 2026-08-08, D1); "open a path" and "open it with `<program>`" are
//! not capabilities the sign-in screen needs.
//!
//! So the crate is a Rust dependency only. `open_url` is a free function — it takes no `AppHandle`
//! and the plugin is never registered — and this module wraps it in the one verb the app actually
//! wants: *open this http(s) URL in whatever the user has set as their browser*. The capability
//! file is unchanged; app-defined commands are not subject to the ACL, exactly as `cadre_exec` and
//! `reveal_path` already are.
//!
//! ## What the check is for
//!
//! `open::that_detached` (which the plugin calls) asks Windows to launch the *default handler for
//! the scheme*. For `http`/`https` that is a browser. For anything else it is whatever program
//! claimed the scheme — `file:` runs an executable, `ms-msdt:`/`search-ms:` are the shapes local
//! privilege-escalation chains are built from, and a `javascript:` URL is not a navigation at all.
//! A relay hands us this URL and a compromised page can call the command directly, so neither is
//! trusted: only `http` and `https` ever reach the opener.
//!
//! ## What this still grants, stated plainly
//!
//! A script in the webview can now ask the OS to open **any** http(s) URL in the user's browser: a
//! cookie-bearing top-level GET, a loopback or intranet address the page's own CSP would refuse, a
//! tab it opens over and over. That is a real widening and it is not hidden here.
//!
//! It is also the minimum, because the destination genuinely cannot be enumerated in advance: the
//! same verb backs markdown links in an agent transcript (arbitrary URLs, by definition) and "Open
//! web dashboard" for a relay the user typed in, as well as the device-flow URL a relay chooses.
//! Narrowing to "the current verification URL" would mean deleting features that already exist.
//! What is bounded is the *class* of thing that can be launched — a browser, never a program.
//!
//! Desktop only, which is what this app builds. `open_url`'s desktop implementation needs no plugin
//! registration; a mobile target would need `tauri_plugin_opener::init()` and its native half.

/// The upper bound on a URL we will hand to the OS.
///
/// Not a security boundary — the target is passed to the opener out of band, not concatenated into
/// a command line — but an unbounded string from the network has no business becoming a process
/// argument, and 4 KiB is an order of magnitude above any real verification URL.
const MAX_URL_LEN: usize = 4096;

/// Parse `raw` and prove it is an ordinary web URL, returning it in normalised form.
///
/// The normalised string is what gets opened rather than the caller's bytes: `Url` percent-encodes
/// control characters and spaces, so the value handed to the OS cannot carry a newline or a NUL
/// that the original did.
pub fn checked_web_url(raw: &str) -> Result<String, String> {
    if raw.len() > MAX_URL_LEN {
        return Err(format!(
            "that URL is too long to open ({} characters)",
            raw.len()
        ));
    }
    let url = tauri::Url::parse(raw).map_err(|err| format!("not a valid URL: {err}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!(
            "refusing to open a {} URL: only http and https go to the browser",
            url.scheme(),
        ));
    }
    // No separate host check: `http` and `https` are *special* schemes in the URL standard, so the
    // parser has already refused an empty authority (`http://` is `EmptyHost`) - and `http:///x`
    // normalises to `http://x/` rather than sneaking an empty host through. `refuses_a_web_url_with
    // _no_host` is what keeps that claim honest if the dependency ever changes its mind.
    Ok(url.to_string())
}

/// Open `raw` in the user's default browser, or say why it could not be.
///
/// The error is deliberately a sentence rather than a code: it is rendered verbatim in the sign-in
/// panel next to the URL, and "the browser hop failed and here is the address" is the difference
/// between an inconvenience and a dead end.
pub fn open_external_url(raw: &str) -> Result<(), String> {
    let url = checked_web_url(raw)?;
    tauri_plugin_opener::open_url(&url, None::<&str>)
        .map_err(|err| format!("could not open your browser: {err}"))
}

#[cfg(test)]
mod tests {
    use super::{checked_web_url, MAX_URL_LEN};

    #[test]
    fn accepts_the_urls_a_relay_actually_sends() {
        for url in [
            "http://localhost:7878/device?user_code=ABCDEFGH",
            "http://127.0.0.1:7878/device",
            "https://relay.example.com/device?user_code=ABCD-EFGH",
            "HTTPS://Relay.Example.COM/device",
        ] {
            assert!(
                checked_web_url(url).is_ok(),
                "expected {url} to be accepted"
            );
        }
    }

    #[test]
    fn normalises_rather_than_forwarding_the_caller_s_bytes() {
        // The scheme and host are lowercased, and a control character is percent-encoded rather
        // than reaching the OS as-is.
        assert_eq!(
            checked_web_url("HTTP://Relay.Example.COM/device").unwrap(),
            "http://relay.example.com/device",
        );
        let encoded = checked_web_url("https://relay.test/a\nb").unwrap();
        assert!(
            !encoded.contains('\n'),
            "a newline survived normalisation: {encoded}"
        );
    }

    #[test]
    fn refuses_every_scheme_that_is_not_the_web() {
        // Each of these launches *something* through the OS handler, and none of them is a browser:
        // an executable on disk, a local protocol handler, script in the current page.
        for url in [
            "file:///C:/Windows/System32/calc.exe",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "vbscript:msgbox(1)",
            "ms-msdt:/id%20PCWDiagnostic",
            "search-ms:query=x",
            "data:text/html,<script>alert(1)</script>",
            "mailto:someone@example.com",
            "tel:+1234567890",
            "smb://server/share",
            "cadre://open",
        ] {
            assert!(
                checked_web_url(url).is_err(),
                "expected {url} to be refused"
            );
        }
    }

    #[test]
    fn refuses_what_is_not_a_url_at_all() {
        for url in [
            "",
            "   ",
            "relay.example.com/device",
            "C:\\Windows\\System32\\calc.exe",
            "\\\\server\\share\\evil.exe",
        ] {
            assert!(
                checked_web_url(url).is_err(),
                "expected {url:?} to be refused"
            );
        }
    }

    /// The claim `checked_web_url` leans on instead of a host check of its own.
    #[test]
    fn refuses_a_web_url_with_no_host() {
        assert!(checked_web_url("http://").is_err());
        assert!(checked_web_url("https://").is_err());
        // …and the shape that *looks* like an empty host is normalised into a real one rather than
        // reaching the opener as `http:///device`.
        assert_eq!(checked_web_url("http:///device").unwrap(), "http://device/");
    }

    #[test]
    fn refuses_a_url_longer_than_the_cap() {
        let long = format!("https://relay.test/{}", "a".repeat(MAX_URL_LEN));
        assert!(checked_web_url(&long).is_err());
        // And the cap is nowhere near a real one.
        let realistic = format!("https://relay.test/device?user_code={}", "A".repeat(64));
        assert!(checked_web_url(&realistic).is_ok());
    }
}
