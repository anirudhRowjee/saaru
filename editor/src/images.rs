// Image processing before upload: HEIC -> JPEG, apply EXIF rotation, shrink to
// fit `max_edge`, and re-encode. Re-encoding writes only pixels (plus the
// colour profile), so EXIF data such as GPS location never leaves the machine.
// GIFs (often animated) and SVGs (diagrams) are uploaded unchanged; neither
// carries EXIF.
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ImageDecoder, ImageEncoder, ImageFormat, ImageReader};
use std::io::Cursor;
use std::path::Path;

pub struct Processed {
    pub bytes: Vec<u8>,
    pub ext: &'static str,
    pub content_type: &'static str,
    pub width: u32,
    pub height: u32,
}

pub struct Options {
    pub max_edge: u32,
    pub jpeg_quality: u8,
}

pub fn process(input: &[u8], filename: &str, opts: &Options) -> Result<Processed, String> {
    if input.starts_with(b"GIF87a") || input.starts_with(b"GIF89a") {
        let (width, height) = ImageReader::with_format(Cursor::new(input), ImageFormat::Gif)
            .into_dimensions()
            .map_err(|e| format!("can't read GIF: {e}"))?;
        return Ok(Processed { bytes: input.to_vec(), ext: "gif", content_type: "image/gif", width, height });
    }
    if is_svg(input, filename) {
        return Ok(Processed { bytes: input.to_vec(), ext: "svg", content_type: "image/svg+xml", width: 0, height: 0 });
    }

    let converted;
    let input = if is_heic(input, filename) {
        converted = heic_to_jpeg(input)?;
        &converted[..]
    } else {
        input
    };

    let reader = ImageReader::new(Cursor::new(input))
        .with_guessed_format()
        .map_err(|e| e.to_string())?;
    let format = reader.format().ok_or("unrecognised image format")?;
    let mut decoder = reader.into_decoder().map_err(|e| format!("can't read image: {e}"))?;
    let orientation = decoder.orientation().map_err(|e| e.to_string())?;
    // Keep the colour profile (iPhone photos are Display P3); it holds no personal data.
    let icc = decoder.icc_profile().ok().flatten();
    let mut img = DynamicImage::from_decoder(decoder).map_err(|e| format!("can't decode image: {e}"))?;
    img.apply_orientation(orientation);

    if img.width().max(img.height()) > opts.max_edge {
        img = img.resize(opts.max_edge, opts.max_edge, FilterType::Lanczos3);
    }

    // Keep PNG as PNG (screenshots, graphics). Everything else, including WebP,
    // whose encoder here is lossless-only, becomes JPEG unless it needs alpha.
    let as_png = format == ImageFormat::Png || (format != ImageFormat::Jpeg && img.color().has_alpha());
    let mut bytes = Vec::new();
    if as_png {
        let mut enc = PngEncoder::new(&mut bytes);
        if let Some(icc) = icc {
            let _ = enc.set_icc_profile(icc);
        }
        img.write_with_encoder(enc).map_err(|e| e.to_string())?;
    } else {
        let rgb = DynamicImage::ImageRgb8(img.to_rgb8());
        let mut enc = JpegEncoder::new_with_quality(&mut bytes, opts.jpeg_quality);
        if let Some(icc) = icc {
            let _ = enc.set_icc_profile(icc);
        }
        rgb.write_with_encoder(enc).map_err(|e| e.to_string())?;
    }

    Ok(Processed {
        bytes,
        ext: if as_png { "png" } else { "jpg" },
        content_type: if as_png { "image/png" } else { "image/jpeg" },
        width: img.width(),
        height: img.height(),
    })
}

fn is_svg(bytes: &[u8], filename: &str) -> bool {
    let named_svg = filename.to_ascii_lowercase().ends_with(".svg");
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(1024)]).to_ascii_lowercase();
    let looks_svg = head.contains("<svg");
    // Trust the content, not just the name: a .svg must actually be SVG markup.
    looks_svg && (named_svg || head.trim_start().starts_with("<svg") || head.trim_start().starts_with("<?xml"))
}

fn is_heic(bytes: &[u8], filename: &str) -> bool {
    let ext = Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    if matches!(ext.as_deref(), Some("heic" | "heif")) {
        return true;
    }
    // ISO-BMFF `ftyp` box with a HEIF brand.
    bytes.len() > 12
        && &bytes[4..8] == b"ftyp"
        && matches!(&bytes[8..12], b"heic" | b"heix" | b"hevc" | b"heim" | b"heis" | b"mif1" | b"msf1")
}

/// Convert HEIC with macOS's built-in `sips`, which avoids building libheif.
fn heic_to_jpeg(input: &[u8]) -> Result<Vec<u8>, String> {
    if !cfg!(target_os = "macos") {
        return Err("HEIC photos can only be converted on macOS (via sips); export them as JPEG instead".into());
    }
    let dir = std::env::temp_dir().join(format!("saaru-edit-{}-{}", std::process::id(), unique()));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let result = (|| {
        let src = dir.join("in.heic");
        let dst = dir.join("out.jpg");
        std::fs::write(&src, input).map_err(|e| e.to_string())?;
        let out = std::process::Command::new("sips")
            .args(["-s", "format", "jpeg", "-s", "formatOptions", "best"])
            .arg(&src)
            .arg("--out")
            .arg(&dst)
            .output()
            .map_err(|e| format!("couldn't run sips: {e}"))?;
        if !out.status.success() {
            return Err(format!("sips failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }
        std::fs::read(&dst).map_err(|e| e.to_string())
    })();
    let _ = std::fs::remove_dir_all(&dir);
    result
}

fn unique() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    N.fetch_add(1, Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage};

    const OPTS: Options = Options { max_edge: 100, jpeg_quality: 85 };

    fn jpeg(w: u32, h: u32) -> Vec<u8> {
        let img = RgbImage::from_fn(w, h, |x, y| Rgb([(x % 256) as u8, (y % 256) as u8, 128]));
        let mut out = Vec::new();
        DynamicImage::ImageRgb8(img)
            .write_with_encoder(JpegEncoder::new_with_quality(&mut out, 90))
            .unwrap();
        out
    }

    /// Insert an APP1 EXIF segment (orientation + a GPS IFD) right after SOI.
    fn with_exif(jpeg: &[u8], orientation: u16) -> Vec<u8> {
        let mut tiff = b"MM\x00\x2a\x00\x00\x00\x08".to_vec();
        // IFD0: 2 entries: Orientation, GPSInfo pointer
        tiff.extend_from_slice(&2u16.to_be_bytes());
        tiff.extend_from_slice(&[0x01, 0x12, 0x00, 0x03, 0, 0, 0, 1]);
        tiff.extend_from_slice(&orientation.to_be_bytes());
        tiff.extend_from_slice(&[0, 0]);
        let gps_offset = 8 + 2 + 2 * 12 + 4;
        tiff.extend_from_slice(&[0x88, 0x25, 0x00, 0x04, 0, 0, 0, 1]);
        tiff.extend_from_slice(&(gps_offset as u32).to_be_bytes());
        tiff.extend_from_slice(&0u32.to_be_bytes());
        // GPS IFD: GPSLatitudeRef = "N"
        tiff.extend_from_slice(&1u16.to_be_bytes());
        tiff.extend_from_slice(&[0x00, 0x01, 0x00, 0x02, 0, 0, 0, 2, b'N', 0, 0, 0]);
        tiff.extend_from_slice(&0u32.to_be_bytes());

        let mut app1 = b"Exif\x00\x00".to_vec();
        app1.extend_from_slice(&tiff);
        let mut out = jpeg[..2].to_vec();
        out.extend_from_slice(&[0xFF, 0xE1]);
        out.extend_from_slice(&((app1.len() + 2) as u16).to_be_bytes());
        out.extend_from_slice(&app1);
        out.extend_from_slice(&jpeg[2..]);
        out
    }

    #[test]
    fn strips_exif_and_applies_rotation() {
        // Orientation 6 = rotate 90° clockwise: a 80x40 image displays as 40x80.
        let input = with_exif(&jpeg(80, 40), 6);
        assert!(input.windows(4).any(|w| w == b"Exif"));
        let out = process(&input, "photo.jpg", &OPTS).unwrap();
        assert_eq!((out.width, out.height), (40, 80));
        assert_eq!(out.ext, "jpg");
        assert!(!out.bytes.windows(4).any(|w| w == b"Exif"), "EXIF survived re-encoding");
    }

    #[test]
    fn shrinks_to_max_edge_keeping_aspect() {
        let out = process(&jpeg(400, 200), "big.jpg", &OPTS).unwrap();
        assert_eq!((out.width, out.height), (100, 50));
        let small = process(&jpeg(60, 30), "small.jpg", &OPTS).unwrap();
        assert_eq!((small.width, small.height), (60, 30));
    }

    #[test]
    fn keeps_png_as_png() {
        let mut png = Vec::new();
        DynamicImage::ImageRgba8(image::RgbaImage::new(10, 10))
            .write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
            .unwrap();
        let out = process(&png, "shot.png", &OPTS).unwrap();
        assert_eq!(out.content_type, "image/png");
    }

    #[test]
    fn passes_gif_and_svg_through() {
        let mut gif = Vec::new();
        DynamicImage::ImageRgba8(image::RgbaImage::new(7, 5))
            .write_to(&mut Cursor::new(&mut gif), ImageFormat::Gif)
            .unwrap();
        let out = process(&gif, "anim.gif", &OPTS).unwrap();
        assert_eq!((out.ext, out.width, out.height), ("gif", 7, 5));
        assert_eq!(out.bytes, gif);

        let svg = br#"<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>"#;
        let out = process(svg, "diagram.svg", &OPTS).unwrap();
        assert_eq!((out.ext, out.content_type), ("svg", "image/svg+xml"));
        assert!(process(b"not svg at all", "fake.svg", &OPTS).is_err());
    }

    #[test]
    fn rejects_non_images() {
        assert!(process(b"definitely not an image", "notes.jpg", &OPTS).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn converts_heic_with_sips() {
        // Make a HEIC with sips itself, then run it through the pipeline.
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("in.jpg");
        let heic = dir.path().join("in.heic");
        std::fs::write(&src, jpeg(300, 200)).unwrap();
        let ok = std::process::Command::new("sips")
            .args(["-s", "format", "heic"])
            .arg(&src)
            .arg("--out")
            .arg(&heic)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !ok {
            eprintln!("sips can't write HEIC on this machine; skipping");
            return;
        }
        let out = process(&std::fs::read(&heic).unwrap(), "IMG_0001.HEIC", &OPTS).unwrap();
        assert_eq!(out.ext, "jpg");
        assert_eq!((out.width, out.height), (100, 67));
    }
}
