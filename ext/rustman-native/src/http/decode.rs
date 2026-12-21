//! `Content-Encoding` decoding with a size cap (a small compressed body can
//! expand without bound).

use std::io::Read;

#[derive(Debug, PartialEq, Eq)]
pub enum DecodeError {
    /// The decoded body would exceed the cap.
    TooLarge,
}

/// Decodes `raw` by `content_encoding`, a list of codings applied in order
/// (so decoded in reverse). Returns the bytes as received when a coding is
/// unknown or the data does not decode: the response keeps its
/// `Content-Encoding` header, so the user can tell. The bool says whether the
/// bytes were decoded.
pub fn decode_body(
    raw: Vec<u8>,
    content_encoding: Option<&str>,
    max: usize,
) -> Result<(Vec<u8>, bool), DecodeError> {
    let Some(header) = content_encoding else {
        return Ok((raw, false));
    };
    if raw.is_empty() {
        return Ok((raw, false));
    }
    let codings: Vec<String> = header
        .split(',')
        .map(|c| c.trim().to_ascii_lowercase())
        .filter(|c| !c.is_empty() && c != "identity")
        .collect();
    if codings.is_empty()
        || codings
            .iter()
            .any(|c| !matches!(c.as_str(), "gzip" | "x-gzip" | "deflate" | "br"))
    {
        return Ok((raw, false));
    }

    let mut data = raw.clone();
    for coding in codings.iter().rev() {
        let decoded = match coding.as_str() {
            "gzip" | "x-gzip" => read_limited(flate2::read::MultiGzDecoder::new(&data[..]), max),
            // `deflate` is meant to be zlib-wrapped; some servers send raw deflate.
            "deflate" => match read_limited(flate2::read::ZlibDecoder::new(&data[..]), max) {
                Err(Failure::Invalid) => read_limited(flate2::read::DeflateDecoder::new(&data[..]), max),
                other => other,
            },
            "br" => read_limited(brotli_decompressor::Decompressor::new(&data[..], 64 * 1024), max),
            _ => return Ok((raw, false)),
        };
        data = match decoded {
            Ok(bytes) => bytes,
            Err(Failure::TooLarge) => return Err(DecodeError::TooLarge),
            Err(Failure::Invalid) => return Ok((raw, false)),
        };
    }
    Ok((data, true))
}

enum Failure {
    TooLarge,
    Invalid,
}

fn read_limited<R: Read>(reader: R, max: usize) -> Result<Vec<u8>, Failure> {
    let mut out = Vec::new();
    reader
        .take(max as u64 + 1)
        .read_to_end(&mut out)
        .map_err(|_| Failure::Invalid)?;
    if out.len() > max {
        return Err(Failure::TooLarge);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn gzip(data: &[u8]) -> Vec<u8> {
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(data).unwrap();
        enc.finish().unwrap()
    }

    #[test]
    fn decodes_gzip_and_stacked_codings() {
        let body = b"{\"ok\":true}".repeat(50);
        let (out, decoded) = decode_body(gzip(&body), Some("gzip"), 1 << 20).unwrap();
        assert!(decoded);
        assert_eq!(out, body);

        let mut zlib = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        zlib.write_all(&gzip(&body)).unwrap();
        let stacked = zlib.finish().unwrap();
        let (out, decoded) = decode_body(stacked, Some("gzip, deflate"), 1 << 20).unwrap();
        assert!(decoded);
        assert_eq!(out, body);
    }

    #[test]
    fn caps_decoded_size_and_keeps_unknown_or_broken_bodies() {
        let bomb = gzip(&vec![0u8; 1 << 20]);
        assert_eq!(decode_body(bomb, Some("gzip"), 1024), Err(DecodeError::TooLarge));

        let (out, decoded) = decode_body(b"plain".to_vec(), Some("zstd"), 1024).unwrap();
        assert!(!decoded);
        assert_eq!(out, b"plain");

        let (out, decoded) = decode_body(b"not gzip".to_vec(), Some("gzip"), 1024).unwrap();
        assert!(!decoded);
        assert_eq!(out, b"not gzip");
    }
}
