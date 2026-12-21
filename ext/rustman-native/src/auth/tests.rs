//! Published test vectors where they exist; sign-and-verify round trips for
//! the randomized algorithms.

use url::Url;

use super::digest::{Challenge, authorization, parse_challenge};
use super::hawk::{HawkCredentials, HawkOptions, payload_hash};
use super::jwt::{JwtConfig, sign_input, token};
use super::oauth1::{OAuth1Config, base_string, header_value, protocol_params, signature};
use super::sigv4::{Credentials, SignInput, sign};
use super::util::{amz_date, b64url_decode};

// Throwaway keys generated for these tests only.
const RSA_PKCS8: &str = "-----BEGIN PRIVATE KEY-----
MIICdgIBADANBgkqhkiG9w0BAQEFAASCAmAwggJcAgEAAoGBAMonVESVnHHqnC2+
91EdWarMOqPTBaO2oSlupHTZyYm0HQssW+hOOgWtJCoE0NlaazAxDE6S4VNYnzoo
SY04b5jnQm5Ws8VkIXUHm6u8k/7RXs40ZA4LhbksQvurxtPqIXixzWfdOr8shS1L
m63AcL9YqevDO01Ve9jlWjAq8JXbAgMBAAECgYAhUc4v58D7fcH0QE+fTQkkf7kC
m5uIWmfB3ny4zdTMH6XR26PibFJf8SPO0TBjQuX78Xmn0cnV5PuJqG5HGpA6BolR
mC1rmALcUOeFpzBarF2/Xmz7X1SqrqI1JKp+0Jj14lJlCHV/PpASlWBcAPy7gTvr
L+JGjq/A7y/Nq5chMQJBAOvwSixGuo9U7opYQgfzYQHboQHkJN429GaCB/wvzmVN
O4fPf6VLz5F8n4h047y0Nlry+G8WwhJhZtjE1sOTD3UCQQDbV6Lr7jWA5IBVQ0Hr
2L1caybXfGh7d5QcVHYzdiOjdDKolkL3dWmz+zUj0odvXH5sBmFwvKK/wRuqo+19
0DYPAkB2PboublPYuSvC0XBmI6aeE7+g/wErDEd3h/sQe7ToN8h5y5eg81lXBCm/
bTUkwPvsoI+4vKMOKxor0JoA8ZZxAkBN9iJEdZCy1YT/yT4fFBSKStOtd9yzNdeB
EkxJEk6shFqVLYNz7Vm6zSkgKG5XGKsevk3YAlRej8bDqix5sY3lAkEArwf/Bjl3
jhIwI7R0GBHtDcjDa8R88kcGncXSFZRtPflRdaGF8fB2MmMPZCTRMpKKIXMZAm2r
HglK0HWGlUvE+w==
-----END PRIVATE KEY-----";
const RSA_PKCS1: &str = "-----BEGIN RSA PRIVATE KEY-----
MIICXAIBAAKBgQDKJ1RElZxx6pwtvvdRHVmqzDqj0wWjtqEpbqR02cmJtB0LLFvo
TjoFrSQqBNDZWmswMQxOkuFTWJ86KEmNOG+Y50JuVrPFZCF1B5urvJP+0V7ONGQO
C4W5LEL7q8bT6iF4sc1n3Tq/LIUtS5utwHC/WKnrwztNVXvY5VowKvCV2wIDAQAB
AoGAIVHOL+fA+33B9EBPn00JJH+5ApubiFpnwd58uM3UzB+l0duj4mxSX/EjztEw
Y0Ll+/F5p9HJ1eT7iahuRxqQOgaJUZgta5gC3FDnhacwWqxdv15s+19Uqq6iNSSq
ftCY9eJSZQh1fz6QEpVgXAD8u4E76y/iRo6vwO8vzauXITECQQDr8EosRrqPVO6K
WEIH82EB26EB5CTeNvRmggf8L85lTTuHz3+lS8+RfJ+IdOO8tDZa8vhvFsISYWbY
xNbDkw91AkEA21ei6+41gOSAVUNB69i9XGsm13xoe3eUHFR2M3Yjo3QyqJZC93Vp
s/s1I9KHb1x+bAZhcLyiv8EbqqPtfdA2DwJAdj26Lm5T2LkrwtFwZiOmnhO/oP8B
KwxHd4f7EHu06DfIecuXoPNZVwQpv201JMD77KCPuLyjDisaK9CaAPGWcQJATfYi
RHWQstWE/8k+HxQUikrTrXfcszXXgRJMSRJOrIRalS2Dc+1Zus0pIChuVxirHr5N
2AJUXo/Gw6osebGN5QJBAK8H/wY5d44SMCO0dBgR7Q3Iw2vEfPJHBp3F0hWUbT35
UXWhhfHwdjJjD2Qk0TKSiiFzGQJtqx4JStB1hpVLxPs=
-----END RSA PRIVATE KEY-----";
const RSA_PUBLIC: &str = "-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDKJ1RElZxx6pwtvvdRHVmqzDqj
0wWjtqEpbqR02cmJtB0LLFvoTjoFrSQqBNDZWmswMQxOkuFTWJ86KEmNOG+Y50Ju
VrPFZCF1B5urvJP+0V7ONGQOC4W5LEL7q8bT6iF4sc1n3Tq/LIUtS5utwHC/WKnr
wztNVXvY5VowKvCV2wIDAQAB
-----END PUBLIC KEY-----";
const EC256_SEC1: &str = "-----BEGIN EC PRIVATE KEY-----
MHcCAQEEIJjRJH1CL8OGkjW5Nyk69L4bfRCkPqbJNbXHPOh49Zj6oAoGCCqGSM49
AwEHoUQDQgAEySLu4/P8iw4IgkQBir6L9+wgf6V1Rjkpk2JL4cFNEGL8cXAU5V6k
0MndFJI5qLVW9yd1+xNelr3N5K8PVDo6AQ==
-----END EC PRIVATE KEY-----";
const EC256_PKCS8: &str = "-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgmNEkfUIvw4aSNbk3
KTr0vht9EKQ+psk1tcc86Hj1mPqhRANCAATJIu7j8/yLDgiCRAGKvov37CB/pXVG
OSmTYkvhwU0QYvxxcBTlXqTQyd0UkjmotVb3J3X7E16Wvc3krw9UOjoB
-----END PRIVATE KEY-----";
const EC256_PUBLIC: &str = "-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEySLu4/P8iw4IgkQBir6L9+wgf6V1
Rjkpk2JL4cFNEGL8cXAU5V6k0MndFJI5qLVW9yd1+xNelr3N5K8PVDo6AQ==
-----END PUBLIC KEY-----";

#[test]
fn utc_dates_format_like_aws() {
    assert_eq!(amz_date(1_440_938_160), "20150830T123600Z");
    assert_eq!(amz_date(951_782_400), "20000229T000000Z");
    assert_eq!(amz_date(0), "19700101T000000Z");
}

// RFC 7616 §3.9.1.
#[test]
fn digest_matches_rfc7616_examples() {
    let header = r#"Digest realm="http-auth@example.org", qop="auth, auth-int", algorithm=SHA-256, nonce="7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v", opaque="FQhe/qaU925kfnzjCev0ciny7QMkPqMAFRtzCUYo5tdS", Digest realm="http-auth@example.org", qop="auth, auth-int", algorithm=MD5, nonce="7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v", opaque="FQhe/qaU925kfnzjCev0ciny7QMkPqMAFRtzCUYo5tdS""#;
    let sha = parse_challenge(&[header.to_string()]).unwrap();
    assert_eq!(sha.algorithm, "SHA-256");
    assert_eq!(sha.qop, vec!["auth", "auth-int"]);
    let cnonce = "f2/wE4q74E6zIJEtWaHKaf5wv/H5QzzpXusqGemxURZJ";
    let value = authorization(&sha, "Mufasa", "Circle of Life", "GET", "/dir/index.html", b"", 1, cnonce);
    assert!(value.contains(r#"response="753927fa0e85d155564e2e272a28d1802ca10daf4496794697cf8db5856cb6c1""#), "{value}");
    assert!(value.contains("qop=auth, nc=00000001"));
    assert!(value.contains(r#"opaque="FQhe/qaU925kfnzjCev0ciny7QMkPqMAFRtzCUYo5tdS""#));

    let md5 = Challenge { algorithm: "MD5".into(), ..sha.clone() };
    let value = authorization(&md5, "Mufasa", "Circle of Life", "GET", "/dir/index.html", b"", 1, cnonce);
    assert!(value.contains(r#"response="8ca523f5e9506fed4657c9700eebdbec""#), "{value}");

    // RFC 2617 §3.5 (MD5, no algorithm parameter given).
    let legacy = parse_challenge(&[r#"Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41""#.to_string()]).unwrap();
    let value = authorization(&legacy, "Mufasa", "Circle Of Life", "GET", "/dir/index.html", b"", 1, "0a4f113b");
    assert!(value.contains(r#"response="6629fae49393a05397450978507c4ef1""#), "{value}");
    assert!(parse_challenge(&["Basic realm=\"x\"".to_string()]).is_none());
}

fn aws_creds() -> Credentials {
    Credentials {
        access_key: "AKIDEXAMPLE".into(),
        secret_key: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY".into(),
        session_token: None,
    }
}

fn authorization_of(headers: &[(String, String)]) -> &str {
    &headers.iter().find(|(n, _)| n == "Authorization").unwrap().1
}

// AWS SigV4 test suite (get-vanilla, post-vanilla, get-vanilla-query-order-key-case)
// and the IAM ListUsers example of the SigV4 documentation.
#[test]
fn sigv4_matches_the_aws_test_suite() {
    let t = 1_440_938_160; // 20150830T123600Z
    let cases = [
        ("GET", "https://example.amazonaws.com/", "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"),
        ("POST", "https://example.amazonaws.com/", "5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b"),
        ("GET", "https://example.amazonaws.com/?Param2=value2&Param1=value1", "b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500"),
    ];
    for (method, url, expected) in cases {
        let url = Url::parse(url).unwrap();
        let out = sign(
            &SignInput { method, url: &url, headers: &[], body: Some(b""), region: "us-east-1", service: "service", unix_time: t },
            &aws_creds(),
        );
        let auth = authorization_of(&out);
        assert!(auth.ends_with(&format!("Signature={expected}")), "{method} {url}: {auth}");
        assert!(auth.contains("Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date,"));
    }

    let url = Url::parse("https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08").unwrap();
    let headers = [("Content-Type".to_string(), "application/x-www-form-urlencoded; charset=utf-8".to_string())];
    let out = sign(
        &SignInput { method: "GET", url: &url, headers: &headers, body: Some(b""), region: "us-east-1", service: "iam", unix_time: t },
        &aws_creds(),
    );
    assert!(authorization_of(&out).ends_with("SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7"));

    // Session tokens and unsigned payloads are signed headers.
    let creds = Credentials { session_token: Some("tok".into()), ..aws_creds() };
    let out = sign(
        &SignInput { method: "PUT", url: &url, headers: &[], body: None, region: "us-east-1", service: "s3", unix_time: t },
        &creds,
    );
    assert!(out.iter().any(|(n, v)| n == "X-Amz-Content-Sha256" && v == "UNSIGNED-PAYLOAD"));
    assert!(authorization_of(&out).contains("SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token,"));
}

// The examples of the Hawk README.
#[test]
fn hawk_matches_the_reference_examples() {
    let creds = HawkCredentials {
        id: "dh37fgj492je".into(),
        key: "werxhqb98rpaxn39848xrunpaw3489ruxnpa98w4rxn".into(),
        algorithm: "sha256".into(),
    };
    let url = Url::parse("http://example.com:8000/resource/1?b=1&a=2").unwrap();
    let opts = HawkOptions {
        ext: Some("some-app-ext-data".into()),
        timestamp: 1_353_832_234,
        nonce: "j4h3g2".into(),
        ..Default::default()
    };
    let header = super::hawk::authorization(&creds, "GET", &url, &opts);
    assert_eq!(
        header,
        r#"Hawk id="dh37fgj492je", ts="1353832234", nonce="j4h3g2", ext="some-app-ext-data", mac="6R4rV5iE+NPoym+WwjeHzjAGXUtLNIxmo1vpMofpLAE=""#
    );

    let hash = payload_hash("sha256", "text/plain", b"Thank you for flying Hawk");
    assert_eq!(hash, "Yi9LfIIFRtBEPt74PVmbTF/xVAwPn7ub15ePICfgnuY=");
    let header = super::hawk::authorization(&creds, "POST", &url, &HawkOptions { hash: Some(hash), ..opts });
    assert!(header.ends_with(r#"mac="aSe1DERmZuRl3pI36/9BdZmnErTw3sNzOOAUlfeKjVw=""#), "{header}");
}

// RFC 5849 §1.2. The RFC prints "MdpQcU8iPSUjWoN5UDK8R/vJ8Uk=", a misprint
// noted in its errata; the correct value shares the first 15 characters.
#[test]
fn oauth1_matches_rfc5849() {
    let cfg = OAuth1Config {
        consumer_key: "dpf43f3p2l4k3l03".into(),
        consumer_secret: "kd94hf93k423kf44".into(),
        token: "nnch734d00sl2jdk".into(),
        token_secret: "pfkkdhi9sl3r4s00".into(),
        signature_method: "HMAC-SHA1".into(),
        realm: "Photos".into(),
        timestamp: 137_131_202,
        nonce: "chapoH".into(),
        ..Default::default()
    };
    let url = Url::parse("http://photos.example.net/photos?file=vacation.jpg&size=original").unwrap();
    let mut params = protocol_params(&cfg, None);
    let base = base_string("GET", &url, &[], &params);
    assert_eq!(
        base,
        "GET&http%3A%2F%2Fphotos.example.net%2Fphotos&file%3Dvacation.jpg%26oauth_consumer_key%3Ddpf43f3p2l4k3l03%26oauth_nonce%3DchapoH%26oauth_signature_method%3DHMAC-SHA1%26oauth_timestamp%3D137131202%26oauth_token%3Dnnch734d00sl2jdk%26size%3Doriginal"
    );
    let sig = signature(&cfg, &base).unwrap();
    assert_eq!(sig, "MdpQcU8iPSUjWoN/UDMsK2sui9I=");
    params.push(("oauth_signature".into(), sig));
    let header = header_value(&cfg, &params);
    assert!(header.starts_with(r#"OAuth realm="Photos", oauth_consumer_key="dpf43f3p2l4k3l03""#));
    assert!(header.contains(r#"oauth_signature="MdpQcU8iPSUjWoN%2FUDMsK2sui9I%3D""#));

    let versioned = OAuth1Config { version: "1.0".into(), ..cfg.clone() };
    assert!(base_string("GET", &url, &[], &protocol_params(&versioned, None)).contains("oauth_version%3D1.0"));

    let plain = OAuth1Config { signature_method: "PLAINTEXT".into(), ..cfg.clone() };
    assert_eq!(signature(&plain, &base).unwrap(), "kd94hf93k423kf44&pfkkdhi9sl3r4s00");

    use rsa::pkcs8::DecodePublicKey;
    use rsa::signature::Verifier;
    let rsa = OAuth1Config { signature_method: "RSA-SHA256".into(), private_key: RSA_PKCS1.into(), ..cfg };
    let sig = signature(&rsa, &base).unwrap();
    let public = rsa::RsaPublicKey::from_public_key_pem(RSA_PUBLIC).unwrap();
    let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, sig).unwrap();
    let signature = rsa::pkcs1v15::Signature::try_from(bytes.as_slice()).unwrap();
    rsa::pkcs1v15::VerifyingKey::<sha2::Sha256>::new(public).verify(base.as_bytes(), &signature).unwrap();
}

// RFC 7515 Appendix A.1.
#[test]
fn jwt_hs256_matches_rfc7515() {
    let cfg = JwtConfig {
        algorithm: "HS256".into(),
        secret: "AyM1SysPpbyDfgZld3umj1qzKObwVMkoqQ-EstJQLr_T-1qS0gZH75aKtMN3Yj0iPS4hcgUuTwjAzZr1Z9CAow".into(),
        secret_base64: true,
        ..Default::default()
    };
    let input = "eyJ0eXAiOiJKV1QiLA0KICJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJqb2UiLA0KICJleHAiOjEzMDA4MTkzODAsDQogImh0dHA6Ly9leGFtcGxlLmNvbS9pc19yb290Ijp0cnVlfQ";
    assert_eq!(sign_input(&cfg, input).unwrap(), "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
}

fn decode_part(part: &str) -> serde_json::Value {
    serde_json::from_slice(&b64url_decode(part).unwrap()).unwrap()
}

#[test]
fn jwt_tokens_add_claims_and_verify_with_public_keys() {
    let cfg = JwtConfig {
        algorithm: "RS256".into(),
        private_key: RSA_PKCS8.into(),
        header: r#"{"kid":"k1"}"#.into(),
        payload: r#"{"sub":"42"}"#.into(),
        auto_iat: true,
        expires_in: 300,
        auto_jti: true,
        now: 1_700_000_000,
        ..Default::default()
    };
    let jwt = token(&cfg).unwrap();
    let parts: Vec<&str> = jwt.split('.').collect();
    assert_eq!(decode_part(parts[0]), serde_json::json!({"alg": "RS256", "kid": "k1", "typ": "JWT"}));
    let claims = decode_part(parts[1]);
    assert_eq!(claims["sub"], "42");
    assert_eq!(claims["iat"], 1_700_000_000);
    assert_eq!(claims["exp"], 1_700_000_300);
    assert_eq!(claims["jti"].as_str().unwrap().len(), 32);

    use rsa::pkcs8::DecodePublicKey;
    use rsa::signature::Verifier;
    let signing_input = format!("{}.{}", parts[0], parts[1]);
    let public = rsa::RsaPublicKey::from_public_key_pem(RSA_PUBLIC).unwrap();
    let sig = rsa::pkcs1v15::Signature::try_from(b64url_decode(parts[2]).unwrap().as_slice()).unwrap();
    rsa::pkcs1v15::VerifyingKey::<sha2::Sha256>::new(public.clone()).verify(signing_input.as_bytes(), &sig).unwrap();

    let ps = token(&JwtConfig { algorithm: "PS256".into(), ..cfg.clone() }).unwrap();
    let parts: Vec<&str> = ps.split('.').collect();
    let sig = rsa::pss::Signature::try_from(b64url_decode(parts[2]).unwrap().as_slice()).unwrap();
    rsa::pss::VerifyingKey::<sha2::Sha256>::new(public)
        .verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &sig)
        .unwrap();

    for pem in [EC256_SEC1, EC256_PKCS8] {
        let es = token(&JwtConfig { algorithm: "ES256".into(), private_key: pem.into(), ..cfg.clone() }).unwrap();
        let parts: Vec<&str> = es.split('.').collect();
        let raw = b64url_decode(parts[2]).unwrap();
        assert_eq!(raw.len(), 64, "ES256 signatures are r||s");
        let sig = p256::ecdsa::Signature::from_slice(&raw).unwrap();
        let public = <p256::ecdsa::VerifyingKey as p256::pkcs8::DecodePublicKey>::from_public_key_pem(EC256_PUBLIC).unwrap();
        public.verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &sig).unwrap();
    }

    assert!(token(&JwtConfig { algorithm: "RS256".into(), private_key: "nope".into(), ..cfg.clone() }).unwrap_err().contains("Invalid RSA private key"));
    assert!(token(&JwtConfig { payload: "[1]".into(), ..cfg }).unwrap_err().contains("JSON object"));
}
