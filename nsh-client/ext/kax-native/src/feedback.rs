//! Screenshot selection for local feedback. Only decoded pixels enter the report.
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
use std::io::{Cursor, Read};

const MAX_BYTES: usize = 5 * 1024 * 1024;
const MAX_PIXELS: u64 = 16_000_000;

fn png(bytes: &[u8]) -> Result<(Vec<u8>, u32, u32), String> {
    if bytes.len() > MAX_BYTES || bytes.is_empty() {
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
    if pixels == 0 || pixels > MAX_PIXELS {
        return Err("Invalid dimensions".into());
    }
    let orientation = decoder.orientation().map_err(|e| e.to_string())?;
    let decoded = DynamicImage::from_decoder(decoder).map_err(|e| e.to_string())?;
    let mut image = DynamicImage::ImageRgba8(decoded.into_rgba8());
    image.apply_orientation(orientation);
    let mut bytes = vec![0; MAX_BYTES];
    let mut output = Cursor::new(bytes.as_mut_slice());
    image
        .write_with_encoder(image::codecs::png::PngEncoder::new(&mut output))
        .map_err(|e| e.to_string())?;
    let len = output.position() as usize;
    bytes.truncate(len);
    Ok((bytes, image.width(), image.height()))
}

pub fn prepare(path: &std::path::Path) -> Result<String, String> {
    if !path.is_file() {
        return Err("Choose an image file".into());
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(MAX_BYTES as u64 + 1).read_to_end(&mut bytes))
        .map_err(|e| e.to_string())?;
    let (png, width, height) = png(&bytes)?;
    Ok(serde_json::json!({
        "width":width,"height":height,"dataUrl":format!("data:image/png;base64,{}",super::base64_encode(&png))
    }).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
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
