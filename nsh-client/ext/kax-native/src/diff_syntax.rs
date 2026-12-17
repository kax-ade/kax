//! Keep the grammar stack between the visible lines of a unified diff. The
//! native TextViews are separate to preserve sticky gutters and row labels.
use std::sync::LazyLock;
use syntect::easy::ScopeRegionIterator;
use syntect::parsing::{ParseState, Scope, ScopeStack, SyntaxSet};

static SYNTAXES: LazyLock<SyntaxSet> = LazyLock::new(two_face::syntax::extra_newlines);

fn kind(stack: &ScopeStack) -> &'static str {
    static KINDS: LazyLock<Vec<(Scope, &str)>> = LazyLock::new(|| {
        [
            ("source", "plain"),
            ("meta.embedded", "plain"),
            ("meta.interpolation", "plain"),
            ("comment", "comment"),
            ("string", "string"),
            ("constant.numeric", "number"),
            ("keyword.control", "keyword"),
            ("keyword.declaration", "keyword"),
            ("storage.type", "keyword"),
            ("storage.modifier", "keyword"),
            ("constant.language", "keyword"),
            ("entity.name", "title"),
            ("entity.other.attribute-name", "attr"),
            ("support", "built"),
        ]
        .map(|(key, name)| (Scope::new(key).unwrap(), name))
        .into()
    });
    stack
        .as_slice()
        .iter()
        .rev()
        .find_map(|scope| {
            KINDS
                .iter()
                .find_map(|(prefix, name)| prefix.is_prefix_of(*scope).then_some(*name))
        })
        .unwrap_or("plain")
}

pub fn highlight(language: &str, lines: &[String]) -> Option<String> {
    // Keep the normal per-line renderer for oversized or unsupported input.
    if lines.len() < 2
        || lines.len() > 4096
        || lines.iter().any(|s| s.len() > 8192)
        || lines.iter().map(String::len).sum::<usize>() > 256 * 1024
    {
        return None;
    }
    let token = match language {
        "typescriptreact" | "javascriptreact" => "tsx",
        "shellscript" => "sh",
        "csharp" => "cs",
        "jsonc" => "json",
        other => other,
    };
    let syntax = SYNTAXES.find_syntax_by_token(token)?;
    let mut parser = ParseState::new(syntax);
    let mut scopes = ScopeStack::new();
    let mut rows = Vec::with_capacity(lines.len());
    for text in lines {
        let line = format!("{text}\n");
        let ops = parser.parse_line(&line, &SYNTAXES).ok()?;
        let mut parts: Vec<(&str, String)> = Vec::new();
        for (region, op) in ScopeRegionIterator::new(&ops, &line) {
            scopes.apply(op).ok()?;
            let region = region.strip_suffix('\n').unwrap_or(region);
            if region.is_empty() {
                continue;
            }
            let token = kind(&scopes);
            match parts.last_mut() {
                Some((last, value)) if *last == token => value.push_str(region),
                _ => parts.push((token, region.into())),
            }
        }
        rows.push(parts);
    }
    serde_json::to_string(&rows).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interpolation_switches_back_to_code() {
        let lines = ["const msg = `start", "value: ${foo + 1}`;"].map(String::from);
        let json = highlight("typescript", &lines).unwrap();
        let rows: Vec<Vec<(String, String)>> = serde_json::from_str(&json).unwrap();
        let (kind, _) = rows[1]
            .iter()
            .find(|(_, text)| text.contains("foo"))
            .unwrap();
        assert_eq!(kind, "plain", "{json}");
    }

    #[test]
    fn keeps_unicode_and_literal_markup_inside_a_multiline_string() {
        let lines = ["s = \"\"\"start", "🧪 <tag> & 中文", "\"\"\""].map(String::from);
        let json = highlight("python", &lines).unwrap();
        let rows: Vec<Vec<(String, String)>> = serde_json::from_str(&json).unwrap();
        assert_eq!(rows[1], [("string".into(), lines[1].clone())]);
    }

    #[test]
    fn keeps_comment_context_until_the_closing_delimiter() {
        let lines =
            ["/* start", "const inside = 1;", "end */ const outside = 2;"].map(String::from);
        let json = highlight("typescript", &lines).expect("multiline annotations");
        let result: Vec<Vec<(String, String)>> = serde_json::from_str(&json).unwrap();
        for (line, parts) in lines.iter().zip(&result) {
            assert_eq!(
                parts.iter().map(|(_, s)| s.as_str()).collect::<String>(),
                *line
            );
        }
        assert_eq!(result[1], [("comment".into(), lines[1].clone())]);
        assert!(result[2].contains(&("keyword".into(), "const".into())));
        assert!(result[2].contains(&("number".into(), "2".into())));
    }
}
