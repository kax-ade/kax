//! Bounded 2D exports. Only the native save dialog chooses a path; partial files never replace it.
use std::{
    collections::HashMap,
    fs::{File, OpenOptions},
    io::Write,
    path::PathBuf,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use tauri_plugin_dialog::DialogExt;
const LIMIT: usize = 160 * 1024 * 1024;
const CHUNK: usize = 8 * 1024 * 1024;
struct Export {
    target: PathBuf,
    temporary: PathBuf,
    file: Option<File>,
    total: usize,
    received: usize,
    touched: Instant,
}
impl Drop for Export {
    fn drop(&mut self) {
        self.file.take();
        let _ = std::fs::remove_file(&self.temporary);
    }
}
static EXPORTS: OnceLock<Mutex<HashMap<String, Export>>> = OnceLock::new();
fn exports() -> &'static Mutex<HashMap<String, Export>> {
    EXPORTS.get_or_init(|| {
        std::thread::spawn(|| loop {
            std::thread::sleep(Duration::from_secs(30));
            if let Ok(mut pending) = exports().lock() {
                pending.retain(|_, item| item.touched.elapsed() < Duration::from_secs(120));
            }
        });
        Mutex::new(HashMap::new())
    })
}
fn check_name(name: &str, total: usize) -> Result<String, String> {
    if name.contains(['/', '\\', ':']) || total == 0 || total > LIMIT {
        return Err("Invalid export name or file size.".into());
    }
    let name = crate::recovery::checked_file_name(name)?;
    if !matches!(
        name.rsplit('.')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "ase" | "aseprite" | "json" | "zip"
    ) {
        return Err("Unsupported 2D export format.".into());
    }
    Ok(name)
}
#[tauri::command(async)]
pub fn studio_export_begin(
    app: tauri::AppHandle,
    name: String,
    total: usize,
) -> Result<Option<String>, String> {
    let name = check_name(&name, total)?;
    let Some(chosen) = app.dialog().file().set_file_name(name).blocking_save_file() else {
        return Ok(None);
    };
    let target = chosen
        .into_path()
        .map_err(|_| "The export location is not a file.")?;
    let mut pending = exports()
        .lock()
        .map_err(|_| "Export storage is unavailable.")?;
    pending.retain(|_, item| item.touched.elapsed() < Duration::from_secs(120));
    if pending.len() >= 4 {
        return Err("Too many exports are in progress.".into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    let temporary = target.with_file_name(format!(".cadre-export-{id}.tmp"));
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|_| "Cannot create the export file.")?;
    pending.insert(
        id.clone(),
        Export {
            target,
            temporary,
            file: Some(file),
            total,
            received: 0,
            touched: Instant::now(),
        },
    );
    Ok(Some(id))
}
#[tauri::command(async)]
pub fn studio_export_chunk(id: String, offset: usize, bytes: Vec<u8>) -> Result<bool, String> {
    let mut pending = exports()
        .lock()
        .map_err(|_| "Export storage is unavailable.")?;
    let mut item = pending.remove(&id).ok_or("Export expired.")?;
    if item.touched.elapsed() > Duration::from_secs(120)
        || bytes.is_empty()
        || bytes.len() > CHUNK
        || offset != item.received
        || offset + bytes.len() > item.total
    {
        return Err("Invalid or incomplete export segment.".into());
    }
    item.file
        .as_mut()
        .ok_or("Export is closed.")?
        .write_all(&bytes)
        .map_err(|_| "Could not write the export. The original is unchanged.")?;
    item.received += bytes.len();
    item.touched = Instant::now();
    if item.received == item.total {
        item.file
            .as_ref()
            .ok_or("Export is closed.")?
            .sync_all()
            .map_err(|_| "Could not flush the export.")?;
        item.file.take();
        std::fs::rename(&item.temporary, &item.target)
            .map_err(|_| "Could not replace the export file.")?;
        Ok(true)
    } else {
        pending.insert(id, item);
        Ok(false)
    }
}
#[tauri::command]
pub fn studio_export_cancel(id: String) {
    if let Ok(mut pending) = exports().lock() {
        pending.remove(&id);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_names() {
        for name in ["hero.png", "sprite.aseprite", "pack.zip"] {
            assert!(check_name(name, 1).is_ok());
        }
        for name in ["../bad.png", "C:bad.png", "x.sh", ""] {
            assert!(check_name(name, 1).is_err());
        }
        assert!(check_name("x.png", LIMIT + 1).is_err());
    }
    #[test]
    fn interrupted_exports_preserve_the_original_and_completed_exports_replace_it() {
        let dir =
            std::env::temp_dir().join(format!("cadre-studio-export-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let target = dir.join("image.png");
        std::fs::write(&target, b"original").unwrap();
        let start = || {
            let id = uuid::Uuid::new_v4().to_string();
            let temporary = dir.join(format!("{id}.tmp"));
            let file = File::create(&temporary).unwrap();
            exports().lock().unwrap().insert(
                id.clone(),
                Export {
                    target: target.clone(),
                    temporary: temporary.clone(),
                    file: Some(file),
                    total: 4,
                    received: 0,
                    touched: Instant::now(),
                },
            );
            (id, temporary)
        };
        let (id, temp) = start();
        assert!(!studio_export_chunk(id.clone(), 0, vec![1, 2]).unwrap());
        assert!(studio_export_chunk(id, 1, vec![3, 4]).is_err());
        assert!(!temp.exists());
        assert_eq!(std::fs::read(&target).unwrap(), b"original");
        let (id, temp) = start();
        assert!(studio_export_chunk(id, 0, vec![1, 2, 3, 4]).unwrap());
        assert!(!temp.exists());
        assert_eq!(std::fs::read(&target).unwrap(), [1, 2, 3, 4]);
        let (id, temp) = start();
        studio_export_cancel(id);
        assert!(!temp.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
