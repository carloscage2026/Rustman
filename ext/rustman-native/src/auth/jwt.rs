//! Signed JSON Web Tokens (JWS compact serialization, RFC 7515 / 7518).

use rsa::signature::{RandomizedSigner, SignatureEncoding, Signer};
use serde_json::{Map, Value};

use super::keys::{parse_p256_key, parse_p384_key, parse_p521_key, parse_rsa_private_key};
use super::util::{b64_decode_any, b64url, hex, hmac_sha256, hmac_sha384, hmac_sha512, now_unix, random_bytes};

#[derive(Debug, Clone, Default)]
pub struct JwtConfig {
    /// `HS256`, `HS384`, `HS512`, `RS256`, `RS384`, `RS512`, `PS256`, `PS384`, `PS512`, `ES256`, `ES384`, `ES512`.
    pub algorithm: String,
    pub secret: String,
    pub secret_base64: bool,
    /// PEM, for RS, PS and ES.
    pub private_key: String,
    /// Extra header members (JSON object text; `alg` and `typ` are set here).
    pub header: String,
    /// Claims (JSON object text).
    pub payload: String,
    /// Add `iat` when the payload has none.
    pub auto_iat: bool,
    /// Add `exp` this many seconds ahead when the payload has none (0: no).
    pub expires_in: u64,
    /// Add a random `jti` when the payload has none.
    pub auto_jti: bool,
    /// Unix time to use (0: now).
    pub now: u64,
}

fn parse_object(text: &str, what: &str) -> Result<Map<String, Value>, String> {
    if text.trim().is_empty() {
        return Ok(Map::new());
    }
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Object(map)) => Ok(map),
        Ok(_) => Err(format!("The JWT {what} must be a JSON object")),
        Err(e) => Err(format!("The JWT {what} is not valid JSON: {e}")),
    }
}

/// Signs `header_b64.payload_b64` and returns the base64url signature.
pub fn sign_input(cfg: &JwtConfig, signing_input: &str) -> Result<String, String> {
    let data = signing_input.as_bytes();
    let alg = cfg.algorithm.trim().to_ascii_uppercase();
    let hmac_key = || -> Result<Vec<u8>, String> {
        if cfg.secret_base64 { b64_decode_any(&cfg.secret) } else { Ok(cfg.secret.as_bytes().to_vec()) }
    };
    let sig: Vec<u8> = match alg.as_str() {
        "HS256" => hmac_sha256(&hmac_key()?, data),
        "HS384" => hmac_sha384(&hmac_key()?, data),
        "HS512" => hmac_sha512(&hmac_key()?, data),
        "RS256" => rsa::pkcs1v15::SigningKey::<sha2::Sha256>::new(parse_rsa_private_key(&cfg.private_key)?).sign(data).to_vec(),
        "RS384" => rsa::pkcs1v15::SigningKey::<sha2::Sha384>::new(parse_rsa_private_key(&cfg.private_key)?).sign(data).to_vec(),
        "RS512" => rsa::pkcs1v15::SigningKey::<sha2::Sha512>::new(parse_rsa_private_key(&cfg.private_key)?).sign(data).to_vec(),
        "PS256" | "PS384" | "PS512" => {
            let key = parse_rsa_private_key(&cfg.private_key)?;
            let mut rng = getrandom::SysRng;
            let signed = match alg.as_str() {
                "PS256" => rsa::pss::SigningKey::<sha2::Sha256>::new(key).try_sign_with_rng(&mut rng, data).map(|s| s.to_vec()),
                "PS384" => rsa::pss::SigningKey::<sha2::Sha384>::new(key).try_sign_with_rng(&mut rng, data).map(|s| s.to_vec()),
                _ => rsa::pss::SigningKey::<sha2::Sha512>::new(key).try_sign_with_rng(&mut rng, data).map(|s| s.to_vec()),
            };
            signed.map_err(|e| format!("RSA-PSS signing failed: {e}"))?
        }
        "ES256" => {
            let sig: p256::ecdsa::Signature = parse_p256_key(&cfg.private_key)?.sign(data);
            sig.to_bytes().to_vec()
        }
        "ES384" => {
            let sig: p384::ecdsa::Signature = parse_p384_key(&cfg.private_key)?.sign(data);
            sig.to_bytes().to_vec()
        }
        "ES512" => {
            let sig: p521::ecdsa::Signature = parse_p521_key(&cfg.private_key)?.sign(data);
            sig.to_bytes().to_vec()
        }
        other => return Err(format!("Unsupported JWT algorithm \"{other}\"")),
    };
    Ok(b64url(&sig))
}

/// A signed token with the configured header, claims and automatic claims.
pub fn token(cfg: &JwtConfig) -> Result<String, String> {
    let alg = cfg.algorithm.trim().to_ascii_uppercase();
    let mut header = parse_object(&cfg.header, "header")?;
    header.insert("alg".into(), Value::String(alg.clone()));
    header.entry("typ").or_insert_with(|| Value::String("JWT".into()));

    let mut claims = parse_object(&cfg.payload, "payload")?;
    let now = if cfg.now > 0 { cfg.now } else { now_unix() };
    if cfg.auto_iat && !claims.contains_key("iat") {
        claims.insert("iat".into(), Value::from(now));
    }
    if cfg.expires_in > 0 && !claims.contains_key("exp") {
        claims.insert("exp".into(), Value::from(now + cfg.expires_in));
    }
    if cfg.auto_jti && !claims.contains_key("jti") {
        claims.insert("jti".into(), Value::String(hex(&random_bytes(16))));
    }

    let header_b64 = b64url(serde_json::to_string(&Value::Object(header)).map_err(|e| e.to_string())?.as_bytes());
    let payload_b64 = b64url(serde_json::to_string(&Value::Object(claims)).map_err(|e| e.to_string())?.as_bytes());
    let signing_input = format!("{header_b64}.{payload_b64}");
    let signature = sign_input(&JwtConfig { algorithm: alg, ..cfg.clone() }, &signing_input)?;
    Ok(format!("{signing_input}.{signature}"))
}
