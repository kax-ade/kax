//! Pixel Studio exports one bounded binary file to a location the user picks.
use tauri_plugin_dialog::DialogExt;

const MAX_BYTES: usize = 16 * 1024 * 1024;

fn checked_export(name: &str, bytes: &[u8]) -> Result<String, String> {
    // Check both path dialects even on POSIX: the suggestion must be a bare name on every OS.
    if name.chars().any(|c| matches!(c, '/' | '\\' | ':')) {
        return Err("an export name must not contain a path".into());
    }
    let name = crate::recovery::checked_file_name(name)?;
    let extension = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    if !matches!(extension.as_str(), "png" | "json" | "ase" | "aseprite") {
        return Err("unsupported Pixel Studio export format".into());
    }
    if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return Err("Pixel Studio exports must contain between 1 byte and 16 MiB".into());
    }
    Ok(name)
}

// The blocking pool is required: the native dialog dispatches back to the main thread.
#[tauri::command(async)]
pub fn save_aseprite_export(app: tauri::AppHandle, suggested_name: String, contents: Vec<u8>) -> Result<bool, String> {
    let name = checked_export(&suggested_name, &contents)?;
    let Some(picked) = app.dialog().file().set_file_name(name).blocking_save_file() else {
        return Ok(false);
    };
    let path = picked.into_path().map_err(|_| "that save location is not a file path")?;
    std::fs::write(path, contents).map_err(|_| "could not write the exported file")?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::{checked_export, MAX_BYTES};

    #[test]
    fn accepts_only_bounded_files_with_safe_names() {
        for name in ["sprite.png", "sprite.ase", "sprite.aseprite", "sprite.json"] {
            assert_eq!(checked_export(name, &[0, 1, 255]).unwrap(), name);
        }
        for name in ["", "../sprite.png", r"..\sprite.png", "C:sprite.png", "sprite\n.png", "run.sh"] {
            assert!(checked_export(name, &[1]).is_err(), "{name}");
        }
        assert!(checked_export("sprite.png", &[]).is_err());
        assert!(checked_export("sprite.png", &vec![0; MAX_BYTES + 1]).is_err());
    }
}
