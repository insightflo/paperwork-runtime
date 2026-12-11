//! Root CA gate: DER SPKI extraction, compromised/retired policy per origin, and doctor verdicts.
use paperwork_bot_runtime::endpoint_doctor::CheckStatus;
use paperwork_bot_runtime::tls_root_guard::{
    audit_roots, evaluate_roots, extract_spki_der, filter_and_audit_roots, spki_is_compromised, warn_once,
    RootEntry, RootOrigin, RootPolicy, COMPROMISED_ROOTS, RETIRED_ROOTS,
};
use ring::digest::{digest, SHA256};
use rustls::pki_types::CertificateDer;
use std::sync::atomic::AtomicBool;

fn hex(bytes: &[u8]) -> String {
    digest(&SHA256, bytes).as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

fn der(tag: u8, content: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    match content.len() {
        n if n < 0x80 => out.push(n as u8),
        n if n < 0x100 => out.extend([0x81, n as u8]),
        n => out.extend([0x82, (n >> 8) as u8, n as u8]),
    }
    out.extend(content);
    out
}

/// Minimal certificate skeleton: `[0] version, serial, sigAlg, issuer, validity, subject, spki`.
fn synthetic_cert(spki: &[u8], with_version: bool) -> Vec<u8> {
    let mut tbs = if with_version { der(0xA0, &der(0x02, &[2])) } else { vec![] };
    tbs.extend(der(0x02, &[1]));
    for _ in 0..4 { tbs.extend(der(0x30, &[0x05, 0x00])); }
    tbs.extend(spki);
    tbs.extend(der(0x30, &[])); // trailing extension-like noise must be ignored
    der(0x30, &der(0x30, &tbs))
}

fn self_signed() -> (CertificateDer<'static>, Vec<u8>) {
    let key = rcgen::generate_simple_self_signed(vec!["root-guard.test".to_string()]).expect("rcgen");
    (key.cert.der().clone().into_owned(), key.key_pair.public_key_der())
}

/// `(cert_sha256, spki_sha256)` for a synthetic table entry matching `der` by one hash only.
fn hashes(der: &CertificateDer<'_>, by_spki: bool) -> (String, String) {
    let (cert, spki) = (hex(der), hex(extract_spki_der(der).expect("spki")));
    if by_spki { ("0".repeat(64), spki) } else { (cert, "0".repeat(64)) }
}

fn entry<'a>(name: &'a str, c: &'a str, s: &'a str) -> RootEntry<'a> {
    RootEntry { name, cert_sha256: c, spki_sha256: s }
}

fn bad_der() -> CertificateDer<'static> {
    CertificateDer::from(der(0x30, &der(0x30, &[0x02, 0x01, 0x01])))
}

#[test]
fn spki_extraction_matches_rcgen_public_key_der() {
    let (cert, spki) = self_signed();
    assert_eq!(extract_spki_der(&cert), Some(spki.as_slice()));
    assert_eq!(extract_spki_der(&cert).unwrap()[0], 0x30, "outer tag and length are included");
}

#[test]
fn spki_extraction_walks_synthetic_der_with_and_without_version() {
    let spki = der(0x30, &[&der(0x30, &[0x05, 0x00])[..], &der(0x03, &[0, 1, 2, 3])[..]].concat());
    for with_version in [true, false] {
        let cert = synthetic_cert(&spki, with_version);
        assert_eq!(extract_spki_der(&cert), Some(spki.as_slice()), "version={with_version}");
    }
    let long = der(0x30, &vec![0x41; 300]); // two-byte long-form length
    assert_eq!(extract_spki_der(&synthetic_cert(&long, true)), Some(long.as_slice()));
}

#[test]
fn spki_extraction_rejects_malformed_der_without_panicking() {
    let (cert, _) = self_signed();
    let spki = der(0x30, &[0x05, 0x00]);
    let good = synthetic_cert(&spki, true);
    assert_eq!(extract_spki_der(&[]), None);
    assert_eq!(extract_spki_der(&[0x30]), None);
    assert_eq!(extract_spki_der(&[0x31, 0x00]), None);
    assert_eq!(extract_spki_der(&[0x30, 0x80, 0x00, 0x00]), None, "indefinite length");
    assert_eq!(extract_spki_der(&[0x30, 0x85, 1, 2, 3, 4, 5]), None, "oversized length-of-length");
    assert_eq!(extract_spki_der(&[0x30, 0x10, 0x30]), None, "length past the buffer");
    for cut in 0..good.len() { assert_eq!(extract_spki_der(&good[..cut]), None, "truncated at {cut}"); }
    for cut in (0..cert.len()).step_by(7) { assert_eq!(extract_spki_der(&cert[..cut]), None); }
    let no_serial = der(0x30, &der(0x30, &[der(0x30, &[0x05, 0x00]), spki.clone()].concat()));
    assert_eq!(extract_spki_der(&no_serial), None, "a structure without a serial is rejected");
}

#[test]
fn webpki_anchors_round_trip_and_none_is_compromised() {
    for anchor in webpki_roots::TLS_SERVER_ROOTS {
        let spki = der(0x30, anchor.subject_public_key_info.as_ref());
        assert_eq!(extract_spki_der(&synthetic_cert(&spki, true)), Some(spki.as_slice()));
        assert!(!spki_is_compromised(&spki, &RootPolicy::BUILTIN), "webpki anchor matches a compromised SPKI");
    }
}

#[test]
fn builtin_lists_carry_the_muse_roots_with_sha256_hex() {
    fn names<'a>(t: &[RootEntry<'a>]) -> Vec<&'a str> { t.iter().map(|e| e.name).collect() }
    assert_eq!(names(&COMPROMISED_ROOTS), ["emSign ECC Root CA - G3", "Comodo AAA Services root"]);
    assert_eq!(names(&RETIRED_ROOTS), ["emSign Root CA - C1", "emSign ECC Root CA - C3"]);
    for e in COMPROMISED_ROOTS.iter().chain(&RETIRED_ROOTS) {
        for h in [e.cert_sha256, e.spki_sha256] { assert!(h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())); }
    }
}

#[test]
fn clean_roots_pass_every_origin_under_the_builtin_policy() {
    let (cert, _) = self_signed();
    for (origin, strict) in [(RootOrigin::Custom, false), (RootOrigin::Native, false), (RootOrigin::Native, true)] {
        let audit = audit_roots(vec![cert.clone()], origin, strict, &RootPolicy::BUILTIN).expect("clean");
        assert_eq!((audit.kept.len(), audit.stripped.len(), audit.retired.len(), audit.unparseable), (1, 0, 0, 0));
    }
    assert_eq!(filter_and_audit_roots(vec![cert.clone()], RootOrigin::Custom).unwrap(), vec![cert]);
}

#[test]
fn compromised_cert_or_spki_hash_fails_custom_and_strict_but_is_stripped_by_default() {
    let (bad, _) = self_signed();
    let (good, _) = self_signed();
    for by_spki in [false, true] {
        let (c, s) = hashes(&bad, by_spki);
        let table = [entry("Synthetic Bad Root", &c, &s)];
        let policy = RootPolicy { compromised: &table, retired: &[] };
        let both = || vec![bad.clone(), good.clone()];
        for (origin, strict) in [(RootOrigin::Custom, false), (RootOrigin::Native, true)] {
            let err = audit_roots(both(), origin, strict, &policy).unwrap_err();
            assert_eq!(err, "compromised_root: Synthetic Bad Root", "by_spki={by_spki}");
        }
        let audit = audit_roots(both(), RootOrigin::Native, false, &policy).expect("default strips");
        assert_eq!((audit.kept, audit.stripped), (vec![good.clone()], vec!["Synthetic Bad Root"]));
    }
}

#[test]
fn unparseable_spki_fails_closed_for_custom_and_strict_but_is_excluded_by_default() {
    let (good, _) = self_signed();
    let mixed = || vec![bad_der(), good.clone()];
    for (origin, strict) in [(RootOrigin::Custom, false), (RootOrigin::Native, true)] {
        assert_eq!(audit_roots(mixed(), origin, strict, &RootPolicy::BUILTIN).unwrap_err(), "unparseable_root_spki");
    }
    let audit = audit_roots(mixed(), RootOrigin::Native, false, &RootPolicy::BUILTIN).unwrap();
    assert_eq!((audit.kept, audit.unparseable), (vec![good], 1));
}

#[test]
fn zero_usable_native_roots_fail_closed_in_default_mode() {
    let (bad, _) = self_signed();
    let (c, s) = hashes(&bad, false);
    let table = [entry("Only Root", &c, &s)];
    let policy = RootPolicy { compromised: &table, retired: &[] };
    assert_eq!(audit_roots(vec![bad], RootOrigin::Native, false, &policy).unwrap_err(), "no_usable_native_roots");
    assert_eq!(audit_roots(vec![bad_der()], RootOrigin::Native, false, &RootPolicy::BUILTIN).unwrap_err(), "no_usable_native_roots");
    assert!(audit_roots(vec![], RootOrigin::Native, false, &policy).unwrap().kept.is_empty(), "an empty store is not a gate failure");
}

#[test]
fn retired_roots_are_kept_flagged_and_warn_only_once() {
    let (old, _) = self_signed();
    let (c, s) = hashes(&old, false);
    let table = [entry("Retired Root", &c, &s)];
    let policy = RootPolicy { compromised: &[], retired: &table };
    for origin in [RootOrigin::Custom, RootOrigin::Native] {
        let audit = audit_roots(vec![old.clone()], origin, true, &policy).expect("retired never fails");
        assert_eq!((audit.kept.len(), audit.retired), (1, vec!["Retired Root"]));
    }
    let flag = AtomicBool::new(false);
    assert!(warn_once(&flag, "retired root trusted"));
    assert!(!warn_once(&flag, "retired root trusted"));
}

#[test]
fn doctor_verdicts_cover_pass_warn_and_fail() {
    let (clean, _) = self_signed();
    let (bad, _) = self_signed();
    let (old, _) = self_signed();
    let ((bc, bs), (oc, os)) = (hashes(&bad, false), hashes(&old, true));
    let (bad_t, old_t) = ([entry("Bad", &bc, &bs)], [entry("Old", &oc, &os)]);
    let policy = RootPolicy { compromised: &bad_t, retired: &old_t };
    let verdict = |native: Vec<CertificateDer<'static>>, custom: Option<Vec<CertificateDer<'static>>>, strict| {
        let check = evaluate_roots(native, custom, strict, &policy);
        assert_eq!(check.id, "root_ca");
        (check.status, check.detail)
    };
    assert_eq!(verdict(vec![clean.clone()], None, false).0, CheckStatus::Pass);
    assert_eq!(verdict(vec![clean.clone()], Some(vec![clean.clone()]), true).0, CheckStatus::Pass);
    let (status, detail) = verdict(vec![clean.clone(), bad.clone()], None, false);
    assert_eq!(status, CheckStatus::Warn);
    assert!(detail.contains("stripped compromised native roots: Bad"), "{detail}");
    let (status, detail) = verdict(vec![clean.clone(), old.clone()], None, false);
    assert_eq!((status, detail.contains("retired roots still trusted: Old")), (CheckStatus::Warn, true));
    assert_eq!(verdict(vec![clean.clone()], Some(vec![bad.clone()]), false).0, CheckStatus::Fail);
    assert_eq!(verdict(vec![clean.clone(), bad.clone()], None, true).0, CheckStatus::Fail);
    assert_eq!(verdict(vec![bad.clone()], None, false).0, CheckStatus::Fail, "zero usable roots");
    assert_eq!(verdict(vec![clean], Some(vec![bad_der()]), false).0, CheckStatus::Fail);
}
