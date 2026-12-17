//! Only rasterized pixels cross into the view. Neither an image URL nor an
//! arbitrary file name comes from a manifest.
use kax_protocol::generated::{ClientCommand, MachinePluginsAssetReadCmd};
use kax_transport::SessionTransport;
use kaxd::http::{DaemonHttpTransport, DownloadLimits};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

const LIMIT: usize = 4 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(10);
static CATALOG: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
static LOCAL: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
static REMOTE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

fn valid(id: &str) -> bool {
    id.split('.').count() <= 2
        && id.split('.').all(|s| {
            !s.is_empty()
                && s.len() <= 64
                && !s.starts_with('-')
                && s.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

fn pixels(bytes: &[u8], expected: Option<&str>) -> Option<String> {
    if bytes.len() > LIMIT || bytes.is_empty() {
        return None;
    }
    let png = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        if expected == Some("icon.svg") {
            return None;
        }
        let mut reader =
            image::ImageReader::with_format(std::io::Cursor::new(bytes), image::ImageFormat::Png);
        let mut limits = image::Limits::default();
        limits.max_alloc = Some(32 * 1024 * 1024);
        limits.max_image_width = Some(2048);
        limits.max_image_height = Some(2048);
        reader.limits(limits);
        let image = reader.decode().ok()?.thumbnail(128, 128);
        let mut square = image::RgbaImage::new(128, 128);
        image::imageops::overlay(
            &mut square,
            &image,
            ((128 - image.width()) / 2).into(),
            ((128 - image.height()) / 2).into(),
        );
        let mut out = std::io::Cursor::new(Vec::new());
        square.write_to(&mut out, image::ImageFormat::Png).ok()?;
        out.into_inner()
    } else {
        if expected == Some("icon.png") || bytes.len() > 512 * 1024 {
            return None;
        }
        let options = resvg::usvg::Options {
            image_href_resolver: resvg::usvg::ImageHrefResolver {
                resolve_data: Box::new(|_, _, _| None),
                resolve_string: Box::new(|_, _| None),
            },
            ..Default::default()
        };
        let xml = std::str::from_utf8(bytes).ok()?;
        // Reject DTDs, deep nesting and constructs that can multiply drawing
        // work or allocate large intermediate buffers even on a tiny canvas.
        let doc = resvg::usvg::roxmltree::Document::parse(xml).ok()?;
        if doc.descendants().count() > 4096
            || doc.descendants().any(|n| {
                n.ancestors().count() > 48
                    || matches!(
                        n.tag_name().name(),
                        "use" | "filter" | "pattern" | "marker" | "image"
                    )
            })
        {
            return None;
        }
        let tree = resvg::usvg::Tree::from_xmltree(&doc, &options).ok()?;
        if tree.root().children().is_empty() {
            return None;
        }
        let mut bitmap = resvg::tiny_skia::Pixmap::new(128, 128)?;
        let size = tree.size();
        let scale = 128.0 / size.width().max(size.height());
        if !scale.is_finite() {
            return None;
        }
        let transform = resvg::tiny_skia::Transform::from_scale(scale, scale).post_translate(
            (128. - scale * size.width()) / 2.,
            (128. - scale * size.height()) / 2.,
        );
        resvg::render(&tree, transform, &mut bitmap.as_mut());
        bitmap.encode_png().ok()?
    };
    Some(format!(
        "data:image/png;base64,{}",
        kax_transport::base64_encode(&png)
    ))
}

pub(crate) async fn catalog(base: &str, id: &str) -> Option<String> {
    if !valid(id) {
        return None;
    }
    let url = format!("{}/{id}/icon", super::catalog_url(base).ok()?);
    let _slot = CATALOG.acquire().await.ok()?;
    let bytes = DaemonHttpTransport::new()
        .download_following_redirects(
            &url,
            DownloadLimits {
                max_bytes: LIMIT,
                timeout: TIMEOUT,
            },
        )
        .await
        .ok()?;
    tokio::task::spawn_blocking(move || pixels(&bytes, None))
        .await
        .ok()?
}

pub(crate) async fn package(
    client: &dyn SessionTransport,
    remote: bool,
    machine_id: String,
    plugin_id: String,
    path: String,
) -> Option<String> {
    if !valid(&plugin_id) || !matches!(path.as_str(), "icon.png" | "icon.svg") {
        return None;
    }
    let bytes = read_asset(client, remote, machine_id, plugin_id, path.clone()).await?;
    tokio::task::spawn_blocking(move || pixels(&bytes, Some(&path)))
        .await
        .ok()?
}

// Desktop Pet ships its sheet inside a self-contained frame. The NSH widget
// only consumes pixels, never the package's scripts, markup or external URLs.
fn pet_pixels(bytes: &[u8]) -> Option<String> {
    let (_, data) = std::str::from_utf8(bytes)
        .ok()?
        .split_once("data:image/webp;base64,")?;
    let end = data.find(['"', '\'', '`', ')'])?;
    let webp = kax_transport::base64_decode(&data[..end])?;
    let mut reader =
        image::ImageReader::with_format(std::io::Cursor::new(webp), image::ImageFormat::WebP);
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(32 * 1024 * 1024);
    limits.max_image_width = Some(1584);
    limits.max_image_height = Some(1024);
    reader.limits(limits);
    let sheet = reader.decode().ok()?;
    if (sheet.width(), sheet.height()) != (1584, 1024) {
        return None;
    }
    let mut out = std::io::Cursor::new(Vec::new());
    sheet.write_to(&mut out, image::ImageFormat::Png).ok()?;
    Some(format!(
        "data:image/png;base64,{}",
        kax_transport::base64_encode(&out.into_inner())
    ))
}

pub(crate) async fn pet_sheet(
    client: &dyn SessionTransport,
    remote: bool,
    machine_id: String,
) -> Option<String> {
    let bytes = read_asset(
        client,
        remote,
        machine_id,
        "kax.desktop-pet".into(),
        "frame/desktop-pet.widget.html".into(),
    )
    .await?;
    tokio::task::spawn_blocking(move || pet_pixels(&bytes))
        .await
        .ok()?
}

pub(super) async fn read_asset(
    client: &dyn SessionTransport,
    remote: bool,
    machine_id: String,
    plugin_id: String,
    path: String,
) -> Option<Vec<u8>> {
    let slots = if remote { &REMOTE } else { &LOCAL };
    let _slot = tokio::time::timeout(TIMEOUT, slots.acquire())
        .await
        .ok()?
        .ok()?;
    let request_id = format!("icon-{}", uuid::Uuid::new_v4());
    let key = request_id.clone();
    let host = machine_id.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    let pending = Arc::new(Mutex::new((Some(tx), 0i64, Vec::new())));
    let sub = client.on_binary(Arc::new(move |chunk| {
        let h = &chunk.header;
        if h.r#type != "plugin.asset.chunk" || h.request_id != key {
            return;
        }
        let Ok(mut state) = pending.lock() else {
            return;
        };
        let (sender, seq, bytes) = &mut *state;
        let Some(tx) = sender.take() else { return };
        if h.machine_id.as_ref() != Some(&host)
            || h.seq != Some(*seq)
            || h.error.is_some()
            || h.truncated == Some(true)
            || bytes.len() + chunk.payload.len() > LIMIT
            || chunk.payload.is_empty()
        {
            return;
        }
        bytes.extend_from_slice(&chunk.payload);
        *seq += 1;
        if h.r#final == Some(true) {
            let _ = tx.send(std::mem::take(bytes));
        } else {
            *sender = Some(tx);
        }
    }))?;
    client.send(&ClientCommand::MachinePluginsAssetReadCmd(
        MachinePluginsAssetReadCmd {
            r#type: MachinePluginsAssetReadCmd::TYPE.into(),
            machine_id,
            plugin_id,
            request_id,
            path,
        },
    ));
    let bytes = tokio::time::timeout(TIMEOUT, rx).await.ok()?.ok()?;
    drop(sub);
    Some(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pet_sheet_is_only_pixels_at_the_contract_size() {
        let document = |width| {
            let image = image::RgbaImage::new(width, 1024);
            let mut out = std::io::Cursor::new(Vec::new());
            image.write_to(&mut out, image::ImageFormat::WebP).unwrap();
            format!(
                "<script>throw 0</script>\"data:image/webp;base64,{}\"",
                kax_transport::base64_encode(&out.into_inner())
            )
        };
        assert!(pet_pixels(b"data:image/webp;base64,VGhpcyBpcyB0ZXh0").is_none());
        assert!(pet_pixels(document(512).as_bytes()).is_none());
        let pixels = pet_pixels(document(1584).as_bytes()).unwrap();
        let png =
            kax_transport::base64_decode(pixels.strip_prefix("data:image/png;base64,").unwrap())
                .unwrap();
        let decoded = image::load_from_memory(&png).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (1584, 1024));
    }
    #[test]
    fn only_decoded_icon_pixels_cross_the_bridge() {
        assert!(!valid("../icon"));
        assert!(valid("demo.paint"));
        let svg=br#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="5"/></svg>"#;
        let raster = pixels(svg, Some("icon.svg")).unwrap();
        assert!(raster.starts_with("data:image/png;base64,"));
        assert!(pixels(svg, Some("icon.png")).is_none());
        assert!(pixels(b"<html/>", None).is_none());
        assert!(pixels(br#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/><pattern width="100000" height="100000"/></svg>"#,None).is_none());
        assert!(pixels(br#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="file:///missing.png" width="10" height="10"/></svg>"#,None).is_none());
    }
}
