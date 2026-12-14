//! Windows' media engine cannot read a blob URL from the JS VM. Each
//! preview owns one temporary file; the UI never supplies a path.
use kax_transport::base64_decode;
use nsh_core::{element::Instance, prelude::*};
use std::io::Write;
use tempfile::{Builder, TempPath};

/// One local video preview, independent of the target chat machine.
#[class]
pub struct VideoPreview {
    path: Option<TempPath>,
    closed: bool,
}

#[class]
impl VideoPreview {
    /// Creates an empty preview.
    pub fn new() -> Self {
        Self {
            path: None,
            closed: false,
        }
    }

    /// Materializes picked bytes once, returning a local media source.
    pub async fn prepare(
        this: Instance<Self>,
        payload: String,
        extension: String,
    ) -> Result<String, String> {
        if this.with(|preview| preview.closed) {
            return Err("Preview no longer available".into());
        }
        let path = tokio::task::spawn_blocking(move || write_video(&payload, &extension))
            .await
            .map_err(|_| "Video preview failed".to_string())??;
        this.with_mut(|preview| preview.install(path))
    }

    /// Releases the file and discards any pending result.
    pub fn close(&mut self) {
        self.closed = true;
        if let Some(path) = self.path.take() {
            release(path);
        }
    }
}

// Windows may still have the decoder handle open when the component unmounts.
// Retain ownership only while the file is locked, then let TempPath clean up.
fn release(mut path: TempPath) {
    match std::fs::remove_file(&path) {
        Ok(()) => path.disable_cleanup(true),
        Err(e)
            if e.kind() == std::io::ErrorKind::PermissionDenied || e.raw_os_error() == Some(32) =>
        {
            let _ = std::thread::Builder::new().spawn(move || {
                for delay in [50, 150, 500, 1500] {
                    std::thread::sleep(std::time::Duration::from_millis(delay));
                    if std::fs::remove_file(&path).is_ok() {
                        path.disable_cleanup(true);
                        return;
                    }
                }
            });
        }
        Err(_) => {}
    }
}

impl VideoPreview {
    fn install(&mut self, path: TempPath) -> Result<String, String> {
        if self.closed || self.path.is_some() {
            return Err("Preview no longer available".into());
        }
        let source = path.to_str().ok_or("Invalid preview path")?.to_owned();
        self.path = Some(path);
        Ok(source)
    }
}

fn write_video(payload: &str, extension: &str) -> Result<TempPath, String> {
    const LIMIT: usize = crate::MAX_CHAT_VIDEO;
    if payload.is_empty() || payload.len() > LIMIT.div_ceil(3) * 4 {
        return Err("Invalid preview size".into());
    }
    let bytes = base64_decode(payload)
        .filter(|b| b.len() <= LIMIT)
        .ok_or("Invalid video bytes")?;
    let suffix = match extension {
        "webm" | "mov" | "m4v" | "avi" | "mkv" | "ogv" | "mpeg" | "3gp" => extension,
        _ => "mp4",
    };
    let mut file = Builder::new()
        .prefix("kax-preview-")
        .suffix(&format!(".{suffix}"))
        .tempfile()
        .map_err(|e| e.to_string())?;
    file.write_all(&bytes).map_err(|e| e.to_string())?;
    Ok(file.into_temp_path())
}

#[test]
fn preview_only_owns_its_temporary_file_even_if_closed_during_prepare() {
    let mut preview = VideoPreview::new();
    let source = preview
        .install(write_video("YQ==", "../x.exe").unwrap())
        .unwrap();
    assert!(source.ends_with(".mp4"));
    assert_eq!(std::fs::read(&source).unwrap(), b"a");
    preview.close();
    assert!(!std::path::Path::new(&source).exists());
    let late = write_video("Yg==", "mov").unwrap();
    let path = late.to_path_buf();
    assert!(preview.install(late).is_err());
    assert!(!path.exists());
    assert!(write_video("!", "mp4").is_err());
}

#[cfg(windows)]
#[test]
fn releases_after_decoder_unlocks_the_file() {
    use std::os::windows::fs::OpenOptionsExt;
    let mut preview = VideoPreview::new();
    let source = preview
        .install(write_video("YQ==", "webm").unwrap())
        .unwrap();
    let decoder = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&source)
        .unwrap();
    preview.close();
    drop(decoder);
    for _ in 0..50 {
        if !std::path::Path::new(&source).exists() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(60));
    }
    panic!("video file still present after releasing decoder");
}
