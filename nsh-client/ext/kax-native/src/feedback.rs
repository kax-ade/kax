//! Screenshot selection for local feedback. Only decoded pixels enter the report.
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
use std::io::{Cursor, Read};

const MAX_BYTES: usize = 5 * 1024 * 1024;
const MAX_PIXELS: u64 = 16_000_000;

fn decode(bytes: &[u8]) -> Result<DynamicImage, String> {
    decode_bounded(bytes, MAX_BYTES, u32::MAX)
}

fn decode_bounded(bytes: &[u8], max_file: usize, axis: u32) -> Result<DynamicImage, String> {
    if bytes.len() > max_file || bytes.is_empty() {
        return Err("Invalid file size".into());
    }
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| e.to_string())?;
    if !matches!(
        reader.format(),
        Some(ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP)
    ) {
        return Err("Unsupported image".into());
    }
    let mut limits = Limits::default();
    limits.max_alloc = Some(192 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|e| e.to_string())?;
    let (w, h) = decoder.dimensions();
    let pixels = u64::from(w) * u64::from(h);
    if pixels == 0 || pixels > MAX_PIXELS || w.max(h) > axis {
        return Err("Invalid dimensions".into());
    }
    let orientation = decoder.orientation().map_err(|e| e.to_string())?;
    let decoded = DynamicImage::from_decoder(decoder).map_err(|e| e.to_string())?;
    let mut image = DynamicImage::ImageRgba8(decoded.into_rgba8());
    image.apply_orientation(orientation);
    Ok(image)
}

fn png(bytes: &[u8]) -> Result<(Vec<u8>, u32, u32), String> {
    let image = decode(bytes)?;
    encode_pixels(&image, MAX_BYTES)
}

fn encode_pixels(image: &DynamicImage, limit: usize) -> Result<(Vec<u8>, u32, u32), String> {
    let mut bytes = vec![0; limit];
    let mut output = Cursor::new(bytes.as_mut_slice());
    image
        .write_with_encoder(image::codecs::png::PngEncoder::new(&mut output))
        .map_err(|e| e.to_string())?;
    let len = output.position() as usize;
    bytes.truncate(len);
    Ok((bytes, image.width(), image.height()))
}

/// Review and stage a single immutable PNG, never a path read after approval.
pub fn image_evidence(payload: &str) -> Result<String, String> {
    let original = super::chat_attachment_bytes(payload)?;
    let mut image = decode_bounded(&original, super::MAX_CHAT_IMAGE, 8192)?;
    let mut edge = 2048;
    let (png, width, height) = loop {
        if image.width().max(image.height()) > edge {
            image = image.thumbnail(edge, edge);
        }
        match encode_pixels(&image, 4 * 1024 * 1024) {
            Ok(result) => break result,
            Err(_) if edge > 512 => edge /= 2,
            Err(error) => return Err(error),
        }
    };
    Ok(serde_json::json!({
        "width":width,"height":height,"byteLength":png.len(),
        "revision":kax_crypto::sha256_hex(&original),
        "sha256":kax_crypto::sha256_hex(&png),
        "payload":super::base64_encode(&png),
    }).to_string())
}

pub fn read_picture(path: &std::path::Path) -> Result<Vec<u8>, String> {
    if !path.is_file() {
        return Err("Choose an image file".into());
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(MAX_BYTES as u64 + 1).read_to_end(&mut bytes))
        .map_err(|e| e.to_string())?;
    Ok(bytes)
}

pub fn avatar(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let decoded = decode(bytes)?;
    let edge = decoded.width().min(decoded.height());
    let square = decoded.crop_imm(
        (decoded.width() - edge) / 2,
        (decoded.height() - edge) / 2,
        edge,
        edge,
    );
    let image = square.resize_exact(128, 128, image::imageops::FilterType::Lanczos3);
    let mut output = Cursor::new(Vec::new());
    image
        .write_to(&mut output, ImageFormat::Png)
        .map_err(|e| e.to_string())?;
    Ok(output.into_inner())
}

pub fn prepare(path: &std::path::Path) -> Result<String, String> {
    let (png, width, height) = png(&read_picture(path)?)?;
    Ok(serde_json::json!({
        "width":width,"height":height,"dataUrl":format!("data:image/png;base64,{}",super::base64_encode(&png))
    }).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn evidence_stages_the_reviewed_png_with_its_own_digest() {
        let mut file = Cursor::new(Vec::new());
        DynamicImage::new_rgb8(2400, 1200)
            .write_to(&mut file, ImageFormat::Jpeg)
            .unwrap();
        let input = file.into_inner();
        let output = image_evidence(&crate::base64_encode(&input)).unwrap();
        let record: serde_json::Value = serde_json::from_str(&output).unwrap();
        let png = crate::chat_attachment_bytes(record["payload"].as_str().unwrap()).unwrap();
        assert_eq!(record["revision"], kax_crypto::sha256_hex(&input));
        assert_eq!(record["sha256"], kax_crypto::sha256_hex(&png));
        assert_eq!(record["width"], 2048);
        assert_eq!(record["height"], 1024);
        assert_eq!(image::guess_format(&png).unwrap(), ImageFormat::Png);
        assert!(image_evidence("YWJj").is_err());
    }
    #[test]
    fn account_picture_crops_before_scaling_and_rejects_invalid_bytes() {
        let image = image::RgbaImage::from_fn(6, 2, |x, _| {
            if (2..4).contains(&x) {
                image::Rgba([100, 50, 10, 200])
            } else {
                image::Rgba([255, 0, 0, 255])
            }
        });
        let mut encoded = Cursor::new(Vec::new());
        image.write_to(&mut encoded, ImageFormat::Png).unwrap();
        let data = avatar(encoded.get_ref()).unwrap();
        let pixels = image::load_from_memory(&data).unwrap().into_rgba8();
        assert_eq!(pixels.dimensions(), (128, 128));
        assert_eq!(pixels.get_pixel(0, 0).0, [100, 50, 10, 200]);
        assert!(avatar(b"bad").is_err());
    }
    #[test]
    fn feedback_encodes_only_pixels_and_rejects_bad_input() {
        let mut encoded = Cursor::new(Vec::new());
        DynamicImage::new_rgb8(3, 2)
            .write_to(&mut encoded, ImageFormat::Jpeg)
            .unwrap();
        let mut source = encoded.into_inner();
        // JPEG COM segment immediately after SOI, inside the image stream.
        source.splice(2..2, *b"\xff\xfe\x00\x0eprivate-name");
        let (clean, w, h) = png(&source).unwrap();
        assert_eq!((w, h), (3, 2));
        assert_eq!(image::guess_format(&clean).unwrap(), ImageFormat::Png);
        assert!(!clean.windows(12).any(|w| w == b"private-name"));
        assert!(png(&source[..12]).is_err());
        source.resize(MAX_BYTES + 1, 0);
        assert!(png(&source).is_err());
    }
}
