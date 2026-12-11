// Portions adapted from get-bb/bb (apps/server/src/services/access/dpop.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

//! DPoP signer: key persistence, thumbprint, ES256 verification, URL normalization.
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use paperwork_bot_runtime::dpop_signer::{normalize_htu, DpopKeyPair};
use ring::digest::{digest, SHA256};
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED};
use serde_json::Value;
use std::path::PathBuf;

fn temp_key_path(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("pw-dpop-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir.join("dpop-key.pk8")
}

fn decode(part: &str) -> Vec<u8> {
    URL_SAFE_NO_PAD.decode(part).expect("base64url part")
}

fn split_jwt(jwt: &str) -> (Value, Value, Vec<u8>, String) {
    let parts: Vec<&str> = jwt.split('.').collect();
    assert_eq!(parts.len(), 3, "JWT must have three parts");
    let header = serde_json::from_slice(&decode(parts[0])).expect("header json");
    let payload = serde_json::from_slice(&decode(parts[1])).expect("payload json");
    (header, payload, decode(parts[2]), format!("{}.{}", parts[0], parts[1]))
}

#[test]
fn keygen_persists_and_reload_keeps_identical_jkt() {
    let path = temp_key_path("reload");
    let created = DpopKeyPair::load_or_create(&path).expect("create");
    let jkt = created.jkt();
    assert_eq!(jkt.len(), 43, "SHA-256 thumbprint is 43 base64url chars");
    assert!(jkt.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    let reloaded = DpopKeyPair::load_or_create(&path).expect("reload");
    assert_eq!(reloaded.jkt(), jkt);
    assert_eq!(DpopKeyPair::load(&path).expect("load").jkt(), jkt);
    let jwk = created.public_jwk();
    assert_eq!((jwk["kty"].as_str(), jwk["crv"].as_str()), (Some("EC"), Some("P-256")));
    assert_eq!(decode(jwk["x"].as_str().unwrap()).len(), 32);
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[cfg(unix)]
#[test]
fn saved_key_is_mode_0600_and_leaves_no_temp_files() {
    use std::os::unix::fs::PermissionsExt;
    let path = temp_key_path("mode");
    DpopKeyPair::generate().unwrap().save(&path).expect("save");
    let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
    let leftovers = std::fs::read_dir(path.parent().unwrap()).unwrap().count();
    assert_eq!(leftovers, 1, "only the key file remains after atomic rename");
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}

#[test]
fn proof_verifies_as_es256_with_ath_and_normalized_htu() {
    let pair = DpopKeyPair::generate().unwrap();
    let jwt = pair
        .sign_proof("post", "wss://Example.com/ws/path?token=1#frag", Some("secret-access-token"), 1_700_000_000, "jti-1")
        .expect("sign");
    let (header, payload, sig, signing_input) = split_jwt(&jwt);
    assert_eq!(header["typ"], "dpop+jwt");
    assert_eq!(header["alg"], "ES256");
    assert_eq!(header["jwk"], pair.public_jwk());
    assert_eq!(payload["htm"], "POST");
    assert_eq!(payload["htu"], "https://example.com/ws/path");
    assert_eq!(payload["iat"], 1_700_000_000u64);
    assert_eq!(payload["jti"], "jti-1");
    let ath = URL_SAFE_NO_PAD.encode(digest(&SHA256, b"secret-access-token").as_ref());
    assert_eq!(payload["ath"], ath.as_str());
    assert_eq!(sig.len(), 64, "IEEE P1363 raw r||s");
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, pair.public_key_bytes())
        .verify(signing_input.as_bytes(), &sig)
        .expect("signature verifies");
    let other = DpopKeyPair::generate().unwrap();
    assert!(UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, other.public_key_bytes())
        .verify(signing_input.as_bytes(), &sig)
        .is_err());
}

#[test]
fn ws_schemes_map_to_http_and_query_is_stripped() {
    assert_eq!(normalize_htu("ws://127.0.0.1:3100/a?b=1").unwrap(), "http://127.0.0.1:3100/a");
    assert_eq!(normalize_htu("wss://h.example/x#f").unwrap(), "https://h.example/x");
    assert_eq!(normalize_htu("https://h.example").unwrap(), "https://h.example");
    assert!(normalize_htu("ftp://h.example/").is_err());
    assert!(normalize_htu("no-scheme").is_err());
    assert!(normalize_htu("https://user@h.example/").is_err());
}

#[test]
fn proof_without_token_has_no_ath_and_jti_is_unique() {
    let pair = DpopKeyPair::generate().unwrap();
    let a = pair.sign_proof_now("GET", "https://h.example/x", None).unwrap();
    let b = pair.sign_proof_now("GET", "https://h.example/x", None).unwrap();
    let (_, pa, _, _) = split_jwt(&a);
    let (_, pb, _, _) = split_jwt(&b);
    assert!(pa.get("ath").is_none());
    assert_ne!(pa["jti"], pb["jti"]);
}

#[test]
fn debug_never_prints_private_key_material() {
    let pair = DpopKeyPair::generate().unwrap();
    let rendered = format!("{pair:?}");
    assert!(rendered.contains(&pair.jkt()));
    let path = temp_key_path("debug");
    pair.save(&path).unwrap();
    let der = std::fs::read(&path).unwrap();
    for needle in [URL_SAFE_NO_PAD.encode(&der), format!("{:?}", &der[..16])] {
        assert!(!rendered.contains(&needle), "Debug leaked key material");
    }
    assert!(DpopKeyPair::from_pkcs8(vec![1, 2, 3]).is_err());
    let _ = std::fs::remove_dir_all(path.parent().unwrap());
}
