//! One bounded snapshot of the local daemon log for an editable report.
use std::io::{self, Read, Seek, SeekFrom};

const MAX_BYTES: u64 = 128 * 1024;

fn tail(mut file: impl Read + Seek) -> io::Result<Vec<String>> {
    read_lines(&mut file, 50)
}

fn read_lines(mut file: impl Read + Seek, count: usize) -> io::Result<Vec<String>> {
    let size = file.seek(SeekFrom::End(0))?;
    let start = size.saturating_sub(MAX_BYTES);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(size - start).read_to_end(&mut bytes)?;
    // Don't include a partial first line: truncation might lose a token's
    // identifying prefix before the shared redactor sees it.
    let text = String::from_utf8_lossy(&bytes);
    let mut lines = text
        .lines()
        .skip(usize::from(start != 0))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    lines.drain(..lines.len().saturating_sub(count));
    Ok(lines.into_iter().map(str::to_owned).collect())
}

pub fn engine_lines() -> Result<String, String> {
    let file = std::fs::File::open(kaxd::paths::log_path(&super::resolve_state_dir(None)))
        .map_err(|e| e.to_string())?;
    let lines = read_lines(file, 200).map_err(|e| e.to_string())?;
    Ok(serde_json::json!(lines).to_string())
}

pub fn snapshot() -> Result<String, String> {
    let path = kaxd::paths::log_path(&super::resolve_state_dir(None));
    let lines = std::fs::File::open(path)
        .and_then(tail)
        .map_err(|e| e.kind().to_string())?;
    Ok(serde_json::json!({"home":super::home_dir(),"lines":lines}).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn diagnostics_omit_truncated_prefix_and_bound_the_tail() {
        let long = format!("token={}\r\nready", "z".repeat(MAX_BYTES as usize));
        assert_eq!(tail(Cursor::new(long)).unwrap(), ["ready"]);
        let log = (0..52)
            .map(|i| format!("line {i}\r\n\n"))
            .collect::<String>();
        let lines = tail(Cursor::new(log)).unwrap();
        assert_eq!(lines.len(), 50);
        assert_eq!(lines[0], "line 2");
        assert_eq!(lines[49], "line 51");
    }
}
