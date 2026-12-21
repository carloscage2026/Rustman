//! PEM private keys (WebCrypto in the JS engine does not read PEM).

use rsa::RsaPrivateKey;
use rsa::pkcs1::DecodeRsaPrivateKey;
use rsa::pkcs8::DecodePrivateKey;

fn normalize(pem: &str) -> String {
    // Keys pasted into a single-line field arrive with literal "\n".
    pem.trim().replace("\\n", "\n")
}

/// An RSA private key in PKCS#8 (`BEGIN PRIVATE KEY`) or PKCS#1 (`BEGIN RSA PRIVATE KEY`) PEM.
pub fn parse_rsa_private_key(pem: &str) -> Result<RsaPrivateKey, String> {
    let pem = normalize(pem);
    if pem.is_empty() {
        return Err("An RSA private key (PEM) is required".into());
    }
    RsaPrivateKey::from_pkcs8_pem(&pem)
        .or_else(|_| RsaPrivateKey::from_pkcs1_pem(&pem))
        .map_err(|e| format!("Invalid RSA private key: {e}"))
}

pub fn parse_p256_key(pem: &str) -> Result<p256::ecdsa::SigningKey, String> {
    let pem = normalize(pem);
    p256::SecretKey::from_pkcs8_pem(&pem)
        .or_else(|_| p256::SecretKey::from_sec1_pem(&pem))
        .map(p256::ecdsa::SigningKey::from)
        .map_err(|e| format!("Invalid P-256 private key: {e}"))
}

pub fn parse_p384_key(pem: &str) -> Result<p384::ecdsa::SigningKey, String> {
    let pem = normalize(pem);
    p384::SecretKey::from_pkcs8_pem(&pem)
        .or_else(|_| p384::SecretKey::from_sec1_pem(&pem))
        .map(p384::ecdsa::SigningKey::from)
        .map_err(|e| format!("Invalid P-384 private key: {e}"))
}

pub fn parse_p521_key(pem: &str) -> Result<p521::ecdsa::SigningKey, String> {
    let pem = normalize(pem);
    p521::SecretKey::from_pkcs8_pem(&pem)
        .or_else(|_| p521::SecretKey::from_sec1_pem(&pem))
        .map_err(|e| format!("Invalid P-521 private key: {e}"))
        .and_then(|sk| {
            p521::ecdsa::SigningKey::from_bytes(&sk.to_bytes())
                .map_err(|e| format!("Invalid P-521 private key: {e}"))
        })
}
