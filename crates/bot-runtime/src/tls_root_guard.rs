// Portions adapted from facebookincubator/muse-gadget-sdk (linux/src/musegadget/tls.py @ 9375b45988fd) under Apache-2.0.
// Copyright (c) Meta Platforms, Inc. and affiliates. — see THIRD_PARTY_LICENSES.md §6 and licenses/Apache-2.0.txt.
// Modified for Paperwork Runtime (licensed derivative adaptation under Apache-2.0 §4(b)).
// SPDX-License-Identifier: AGPL-3.0-only AND Apache-2.0

//! Compromised / retired root CA gate for every trust store the runtime builds.
//!
//! A root matches when its certificate hash or its `SubjectPublicKeyInfo` hash is listed (the key
//! hash also catches a reissue). Compromised roots hard-fail a custom CA and are stripped from the
//! native store (an error under [`ENV_STRICT`]); retired roots only warn, once per process.
use crate::endpoint_doctor::{CheckStatus, DoctorCheck};
use crate::tls::{TlsConfig, ENV_CA_CERT};
use ring::digest::{digest, SHA256};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;
use std::sync::atomic::{AtomicBool, Ordering};

/// `1` makes the native store fail closed on any compromised or unparseable root.
pub const ENV_STRICT: &str = "PAPERWORK_BOT_STRICT_NATIVE_ROOTS";

/// One distrusted root: display name, certificate SHA-256 and SPKI SHA-256 (lowercase hex).
#[derive(Debug, Clone, Copy)]
pub struct RootEntry<'a> { pub name: &'a str, pub cert_sha256: &'a str, pub spki_sha256: &'a str }

/// Compromised roots (Mozilla Bug 2083449): intermediates' private keys became public.
pub const COMPROMISED_ROOTS: [RootEntry<'static>; 2] = [
    RootEntry { name: "emSign ECC Root CA - G3",
        cert_sha256: "86a1ecba089c4a8d3bbe2734c612ba341d813e043cf9e8a862cd5c57a36bbe6b",
        spki_sha256: "8d417db2dd8bf5e3084d1e3f196d583849d81bdd4c00c70b9d39369e96b8c782" },
    RootEntry { name: "Comodo AAA Services root",
        cert_sha256: "d7a7a0fb5d7e2731d771e9484ebcdef71d5f0c3e0a2948782bc83ee0ea699ef4",
        spki_sha256: "bd153ed7b0434f6886b17bce8bbe84ed340c7132d702a8f4fa318f756ecbd6f3" },
];
/// Retired roots (Mozilla Bugs 2018979, 2083709): removed at the CA's request, not compromised.
pub const RETIRED_ROOTS: [RootEntry<'static>; 2] = [
    RootEntry { name: "emSign Root CA - C1",
        cert_sha256: "125609aa301da0a249b97a8239cb6a34216f44dcac9f3954b14292f2e8c8608f",
        spki_sha256: "b7408b4d2be0238ba37004dd34e276c6019bd2f24c9db7d4980f5f6c359a4bcc" },
    RootEntry { name: "emSign ECC Root CA - C3",
        cert_sha256: "bc4d809b15189d78db3e1d8cf4f9726a795da1643ca5f1358e1ddb0edc0d7eb3",
        spki_sha256: "eabc185c4e82d942b1a5978ba3c0181487d6b3b9974e5c49f72f6d0bd9637150" },
];

/// The lists a root is matched against; tests inject synthetic ones.
#[derive(Debug, Clone, Copy)]
pub struct RootPolicy<'a> { pub compromised: &'a [RootEntry<'a>], pub retired: &'a [RootEntry<'a>] }
impl RootPolicy<'static> {
    pub const BUILTIN: Self = Self { compromised: &COMPROMISED_ROOTS, retired: &RETIRED_ROOTS };
}

/// Where a batch of roots came from; custom CAs always fail closed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootOrigin { Native, Custom }

/// Result of auditing a batch: usable roots plus what was dropped or flagged.
#[derive(Debug, Default)]
pub struct RootAudit<'a> {
    pub kept: Vec<CertificateDer<'static>>,
    pub stripped: Vec<&'a str>,
    pub retired: Vec<&'a str>,
    pub unparseable: usize,
}

/// Reads one DER TLV header: `(tag, header_len, content_len)`, rejecting indefinite or oversized forms.
fn tlv(buf: &[u8]) -> Option<(u8, usize, usize)> {
    let (&tag, rest) = buf.split_first()?;
    let (&first, rest) = rest.split_first()?;
    let (header, len) = if first < 0x80 {
        (2, usize::from(first))
    } else {
        let n = usize::from(first & 0x7f);
        if n == 0 || n > 4 || rest.len() < n { return None; }
        (2 + n, rest[..n].iter().fold(0usize, |acc, b| (acc << 8) | usize::from(*b)))
    };
    (header.checked_add(len)? <= buf.len()).then_some((tag, header, len))
}

/// Returns the exact `subjectPublicKeyInfo` DER slice (outer `0x30` tag and length included).
pub fn extract_spki_der(cert_der: &[u8]) -> Option<&[u8]> {
    let (tag, h, l) = tlv(cert_der)?;
    if tag != 0x30 { return None; }
    let outer = &cert_der[h..h + l];
    let (tag, h, l) = tlv(outer)?; // tbsCertificate
    if tag != 0x30 { return None; }
    let mut body = &outer[h..h + l];
    let (tag, h, l) = tlv(body)?;
    if tag == 0xA0 { body = &body[h + l..]; } // optional explicit version
    // serial, signature algorithm, issuer, validity, subject
    for expected in [0x02, 0x30, 0x30, 0x30, 0x30] {
        let (tag, h, l) = tlv(body)?;
        if tag != expected { return None; }
        body = &body[h + l..];
    }
    let (tag, h, l) = tlv(body)?;
    (tag == 0x30).then(|| &body[..h + l])
}

fn sha256_hex(bytes: &[u8]) -> String {
    digest(&SHA256, bytes).as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

fn find<'a>(table: &[RootEntry<'a>], cert: &str, spki: &str) -> Option<&'a str> {
    table.iter().find(|e| e.cert_sha256 == cert || e.spki_sha256 == spki).map(|e| e.name)
}

/// Whether an SPKI DER (outer tag included) belongs to a compromised root under `policy`.
pub fn spki_is_compromised(spki_der: &[u8], policy: &RootPolicy) -> bool {
    find(policy.compromised, "", &sha256_hex(spki_der)).is_some()
}

/// Pure policy core (no logging, no env). Custom CAs and `strict` fail closed on a compromised or
/// unparseable root; the default native mode strips them and fails closed only when nothing usable remains.
pub fn audit_roots<'a>(
    certs: Vec<CertificateDer<'static>>, origin: RootOrigin, strict: bool, policy: &RootPolicy<'a>,
) -> Result<RootAudit<'a>, String> {
    let fail_closed = origin == RootOrigin::Custom || strict;
    let mut audit = RootAudit::default();
    for der in certs {
        let Some(spki) = extract_spki_der(&der) else {
            if fail_closed { return Err("unparseable_root_spki".into()); }
            audit.unparseable += 1;
            continue;
        };
        let (cert_hash, spki_hash) = (sha256_hex(&der), sha256_hex(spki));
        if let Some(name) = find(policy.compromised, &cert_hash, &spki_hash) {
            if fail_closed { return Err(format!("compromised_root: {name}")); }
            audit.stripped.push(name);
            continue;
        }
        if let Some(name) = find(policy.retired, &cert_hash, &spki_hash) { audit.retired.push(name); }
        audit.kept.push(der);
    }
    if origin == RootOrigin::Native && audit.kept.is_empty() && audit.stripped.len() + audit.unparseable > 0 {
        return Err("no_usable_native_roots".into());
    }
    Ok(audit)
}

/// Prints `msg` to stderr the first time `flag` is claimed; returns whether it printed. Names only.
pub fn warn_once(flag: &AtomicBool, msg: &str) -> bool {
    let first = !flag.swap(true, Ordering::SeqCst);
    if first { eprintln!("warning: {msg}"); }
    first
}

static WARNED_STRIPPED: AtomicBool = AtomicBool::new(false);
static WARNED_RETIRED: AtomicBool = AtomicBool::new(false);
static WARNED_UNPARSEABLE: AtomicBool = AtomicBool::new(false);
static WARNED_EMPTY: AtomicBool = AtomicBool::new(false);

pub fn strict_native_roots() -> bool {
    std::env::var(ENV_STRICT).is_ok_and(|v| v == "1")
}

/// Audits `certs` against the built-in lists and returns the usable roots, warning once per condition.
pub fn filter_and_audit_roots(
    certs: Vec<CertificateDer<'static>>, origin: RootOrigin,
) -> Result<Vec<CertificateDer<'static>>, String> {
    let audit = audit_roots(certs, origin, strict_native_roots(), &RootPolicy::BUILTIN).inspect_err(|e| {
        if e == "no_usable_native_roots" {
            warn_once(&WARNED_EMPTY, "no usable native root certificates remain after the compromised-root gate");
        }
    })?;
    if !audit.stripped.is_empty() {
        warn_once(&WARNED_STRIPPED, &format!("excluded compromised native roots: {}", audit.stripped.join(", ")));
    }
    if audit.unparseable > 0 {
        warn_once(&WARNED_UNPARSEABLE, "excluded native roots whose public key could not be parsed");
    }
    if !audit.retired.is_empty() {
        warn_once(&WARNED_RETIRED, &format!("trusting retired roots: {}", audit.retired.join(", ")));
    }
    Ok(audit.kept)
}

fn check(status: CheckStatus, detail: impl Into<String>) -> DoctorCheck {
    DoctorCheck { id: "root_ca".into(), label: "Root CA trust".into(), status, detail: detail.into() }
}

/// Doctor verdict over already-loaded roots. `Fail` on a compromised custom CA or any strict/zero-usable
/// native failure; `Warn` on stripped compromised, unparseable or retired roots; `Pass` when clean.
pub fn evaluate_roots(
    native: Vec<CertificateDer<'static>>, custom: Option<Vec<CertificateDer<'static>>>, strict: bool, policy: &RootPolicy,
) -> DoctorCheck {
    let mut warnings = Vec::new();
    for (certs, origin) in [(custom.unwrap_or_default(), RootOrigin::Custom), (native, RootOrigin::Native)] {
        if certs.is_empty() { continue; }
        match audit_roots(certs, origin, strict, policy) {
            Err(e) => return check(CheckStatus::Fail, format!("{origin:?} roots rejected: {e}")),
            Ok(a) => {
                if !a.stripped.is_empty() { warnings.push(format!("stripped compromised native roots: {}", a.stripped.join(", "))); }
                if a.unparseable > 0 { warnings.push(format!("{} unparseable native roots excluded", a.unparseable)); }
                if !a.retired.is_empty() { warnings.push(format!("retired roots still trusted: {}", a.retired.join(", "))); }
            }
        }
    }
    if warnings.is_empty() { check(CheckStatus::Pass, "No compromised or retired root CAs in the configured trust stores") }
    else { check(CheckStatus::Warn, warnings.join("; ")) }
}

/// Doctor check over the live OS trust store plus the optional `PAPERWORK_BOT_CA_CERT` file.
pub fn root_ca_doctor_check(tls: &TlsConfig) -> DoctorCheck {
    let custom = match tls.ca_cert_path.as_deref() {
        None => None,
        Some(path) => match std::fs::read(path).map(|pem| CertificateDer::pem_slice_iter(&pem).collect::<Result<Vec<_>, _>>()) {
            Ok(Ok(certs)) => Some(certs),
            _ => return check(CheckStatus::Fail, format!("{ENV_CA_CERT} is unreadable or not valid PEM")),
        },
    };
    let native = rustls_native_certs::load_native_certs().certs;
    evaluate_roots(native, custom, strict_native_roots(), &RootPolicy::BUILTIN)
}
