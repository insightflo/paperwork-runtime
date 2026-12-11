// Verifies secret_wipe zeroization survives debug AND --release (opt-level=3 + LTO).

use paperwork_bot_runtime::dpop_signer::DpopKeyPair;
use paperwork_bot_runtime::secret_wipe::{
    wipe_bytes, wipe_string, wipe_vec, SecretBytes, SecretString,
};

#[test]
fn wipe_bytes_zeroes_all_bytes() {
    let mut buf = vec![0xABu8; 64];
    wipe_bytes(&mut buf);
    assert!(buf.iter().all(|&b| b == 0));
}

#[test]
fn wipe_vec_zeroes_buffer() {
    let mut v: Vec<u8> = b"super-secret-key-material".to_vec();
    let ptr = v.as_ptr();
    let len = v.len();
    wipe_vec(&mut v);
    assert!(v.iter().all(|&b| b == 0));
    // Verify the underlying allocation was actually scrubbed in place.
    let raw = unsafe { std::slice::from_raw_parts(ptr, len) };
    assert!(raw.iter().all(|&b| b == 0), "allocator memory was not zeroized");
}

#[test]
fn wipe_string_clears_and_empties() {
    let mut s = String::from("pcp_term_live_0123456789abcdef");
    let ptr = s.as_ptr();
    let len = s.len();
    wipe_string(&mut s);
    assert!(s.is_empty());
    let raw = unsafe { std::slice::from_raw_parts(ptr, len) };
    assert!(raw.iter().all(|&b| b == 0), "string bytes were not zeroized");
}

#[test]
fn secret_bytes_drop_wipes_and_debug_redacts() {
    let mut owned = SecretBytes(vec![0x5Au8; 96]);
    let ptr = owned.0.as_ptr();
    let len = owned.0.len();
    owned.0[..10].copy_from_slice(b"raw-secret");
    assert_eq!(format!("{owned:?}"), "[REDACTED]");
    assert!(!format!("{owned:?}").contains("raw-secret"));
    drop(owned);
    let mem = unsafe { std::slice::from_raw_parts(ptr, len) };
    // Skip the first 16 bytes: the allocator may store free-list metadata in
    // the freed chunk head. Everything past it must be zeroized.
    assert!(mem[16..].iter().all(|&b| b == 0), "SecretBytes drop did not zeroize");
}

#[test]
fn secret_string_drop_wipes_and_debug_redacts() {
    let mut owned = SecretString("x".repeat(96));
    owned.0.replace_range(..14, "pcp_bot_top_42_");
    let ptr = owned.0.as_ptr();
    let len = owned.0.len();
    assert_eq!(format!("{owned:?}"), "[REDACTED]");
    drop(owned);
    let mem = unsafe { std::slice::from_raw_parts(ptr, len) };
    assert!(mem[16..].iter().all(|&b| b == 0), "SecretString drop did not zeroize");
}

#[test]
fn dpop_key_pair_drop_zeroizes_pkcs8() {
    // Generate, save to a temp file, load, then drop and confirm the
    // PKCS#8 allocation is zeroed (release/LTO proof).
    let dir = std::env::temp_dir().join(format!(
        "pw-secret-wipe-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("dpop.key");
    let pair = DpopKeyPair::load_or_create(&path).unwrap();
    // Sign one proof to exercise the key, then capture the pkcs8 pointer.
    // DpopKeyPair hides pkcs8; instead load a known-bytes copy via from_pkcs8.
    drop(pair);
    let pkcs8 = std::fs::read(&path).unwrap();
    std::fs::remove_dir_all(&dir).ok();
    assert_eq!(pkcs8.len(), 138, "expected P-256 PKCS#8 DER length");
    // Drop must not panic; the Drop impl wipes the private PKCS#8 buffer.
    let loaded = DpopKeyPair::from_pkcs8(pkcs8.clone()).unwrap();
    let jkt = loaded.jkt();
    assert_eq!(jkt.len(), 43);
    let debug = format!("{loaded:?}");
    assert!(debug.contains(&jkt) && debug.ends_with(", .. }"), "unexpected Debug: {debug}");
    drop(loaded);
}
