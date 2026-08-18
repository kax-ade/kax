//! Shared by `tests/contract.rs` and `tests/live.rs`.
//!
//! In a `common/` subdirectory rather than as a sibling `.rs` file, which is what keeps cargo from
//! compiling it as a third test binary of its own.

/// `"2.1.234"` -> `Some((2, 1, 234))`; anything that is not exactly three dot-separated integers
/// -> `None`.
///
/// Strict on purpose, and the strictness is what makes `None` meaningful. The alternative — a
/// lenient parser that reads `"2.1"` as `(2, 1, 0)`, or trims a suffix it does not understand —
/// invents an ordering for a string it did not really parse, and the *first* thing that ordering
/// would do is decide whether a missing capability is a vendor removal or an old build. A version
/// this returns `None` for is a version nothing may be concluded from, which is what both callers
/// do with it: they require rather than excuse.
pub fn version_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    let mut parts = raw.split('.');
    let mut next = || -> Option<u64> { parts.next()?.parse::<u64>().ok() };
    let tuple = (next()?, next()?, next()?);
    // A fourth component is not a version this function claims to understand.
    if parts.next().is_some() {
        return None;
    }
    Some(tuple)
}

/// The bare `x.y.z` inside a version *string* such as `"claude 2.1.218 (Claude Code)"`.
///
/// Whitespace-separated tokens, first one that parses. Written rather than reached for with
/// `contains`, because substring matching on a version is wrong in a way that bites: `"2.1.21"` is
/// a substring of `"claude 2.1.218 (Claude Code)"`, so a capability first observed on 2.1.21 would
/// be read as "first observed on the build the fixtures came from". Parsing then comparing
/// numerically is the only form that orders builds rather than spellings.
pub fn version_in(text: &str) -> Option<(u64, u64, u64)> {
    text.split_whitespace().find_map(version_tuple)
}
