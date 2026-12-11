//! Cross-language parity: the Rust `LineRedactor` must match `tests/fixtures/redaction-fingerprint-vectors.json`
//! (shared with `server/src/__tests__/line-redactor.test.ts`) byte for byte.
use paperwork_bot_runtime::line_redactor::{
    redact_output_bytes, redact_text_fingerprinted, secret_fingerprint, LineRedactor, MAX_LINE_BYTES, OVERFLOW_GUARD_TAIL,
    OVERFLOW_MARKER,
};
use serde_json::Value;

fn fixture() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fixtures/redaction-fingerprint-vectors.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("fixture readable")).expect("fixture parses")
}

fn str_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_else(|| panic!("missing string {key}"))
}

/// `input ?? inputParts.join("")`, requiring exactly one of the two.
fn resolve_input(v: &Value) -> String {
    match (v.get("input"), v.get("inputParts")) {
        (Some(input), None) => input.as_str().expect("input is a string").to_string(),
        (None, Some(parts)) => parts.as_array().expect("inputParts is an array").iter().map(|p| p.as_str().expect("part")).collect(),
        _ => panic!("vector {}: exactly one of input/inputParts required", v["id"]),
    }
}

fn streamed(input: &str, chunk_chars: usize) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut redactor = LineRedactor::new();
    let mut out = String::new();
    for chunk in chars.chunks(chunk_chars) {
        out.push_str(&redactor.push(&chunk.iter().collect::<String>()));
    }
    out + &redactor.flush()
}

fn overlong_line(spec: &Value) -> String {
    let (pad, start) = (str_of(spec, "padUnit"), spec["straddleStartByte"].as_u64().unwrap() as usize);
    let mut line = str_of(spec, "prefix").to_string();
    while line.len() + pad.len() <= start {
        line.push_str(pad);
    }
    line.push_str(&" ".repeat(start - line.len()));
    line.push_str(&format!("{} {}{} tail", str_of(spec, "straddleSecret"), pad.repeat(40), str_of(spec, "trailingSecret")));
    line
}

#[test]
fn pins_the_shared_fixture_contract() {
    let fx = fixture();
    let spec = &fx["overflowSpec"];
    assert_eq!(fx["version"], 1);
    assert_eq!(spec["maxLineBytes"].as_u64().unwrap() as usize, MAX_LINE_BYTES);
    assert_eq!(spec["guardTailBytes"].as_u64().unwrap() as usize, OVERFLOW_GUARD_TAIL);
    assert_eq!(str_of(spec, "marker"), OVERFLOW_MARKER);
    assert_eq!(MAX_LINE_BYTES, 65_536);
}

#[test]
fn every_text_vector_is_byte_identical_and_idempotent() {
    let fx = fixture();
    let vectors = fx["textVectors"].as_array().unwrap();
    assert!(vectors.len() == 26);
    for v in vectors {
        let expected = str_of(v, "expected");
        assert_eq!(redact_text_fingerprinted(&resolve_input(v)), expected, "text vector {}", v["id"]);
        assert_eq!(redact_text_fingerprinted(expected), expected, "idempotent {}", v["id"]);
    }
}

#[test]
fn every_stream_vector_matches_across_chunk_splits() {
    let fx = fixture();
    for v in fx["streamVectors"].as_array().unwrap() {
        let (input, expected) = (resolve_input(v), str_of(v, "expected"));
        let sizes: Vec<usize> = v["chunkSizes"].as_array().unwrap().iter().map(|n| n.as_u64().unwrap() as usize).collect();
        assert_eq!(sizes, [1, 7, 13]);
        for size in sizes.into_iter().chain([usize::MAX]) {
            assert_eq!(streamed(&input, size), expected, "stream vector {} chunk {size}", v["id"]);
        }
    }
}

#[test]
fn text_and_stream_agree_with_whole_line_redaction() {
    let fx = fixture();
    for v in fx["textVectors"].as_array().unwrap() {
        let input = resolve_input(v);
        if input.contains('\n') { continue; }
        assert_eq!(streamed(&input, 5), redact_text_fingerprinted(&input), "vector {}", v["id"]);
    }
}

#[test]
fn fingerprint_collapses_passwords_short_and_low_entropy_values() {
    assert_eq!(secret_fingerprint("Zx9Qm2Lp7Vt4Rk8Wn3Bc", true), "[REDACTED]");
    assert_eq!(secret_fingerprint("Ab3dEf6", false), "[REDACTED]");
    assert_eq!(secret_fingerprint("aaaaaaaaaaaaaaaaaaaa", false), "[REDACTED]");
    assert_eq!(secret_fingerprint("Zx9Qm2Lp7Vt4Rk8Wn3Bc", false), "<redacted: 20 chars, sha256 8a91722e>");
    assert_eq!(secret_fingerprint("Pässwörd1234567", false), "<redacted: 17 chars, sha256 93f3bc35>");
}

#[test]
fn overlong_line_straddling_the_limit_never_leaks_with_any_chunking() {
    let fx = fixture();
    let spec = &fx["overflowSpec"];
    let line = overlong_line(spec);
    let secret_start = line.find(str_of(spec, "straddleSecret")).unwrap();
    assert!(secret_start < MAX_LINE_BYTES);
    assert!(secret_start + str_of(spec, "straddleSecret").len() > MAX_LINE_BYTES);
    assert!(line.len() > MAX_LINE_BYTES);
    let input = format!("{line}\n");
    for size in [usize::MAX, 4096, 1000] {
        let out = streamed(&input, size);
        assert!(out.ends_with(&format!("{OVERFLOW_MARKER}\n")), "chunk {size}");
        assert_eq!(out.matches(OVERFLOW_MARKER).count(), 1);
        for fragment in ["SyntheticStraddle", "SyntheticTrailing", "pcp_term_Synthetic", "pwk_Synthetic"] {
            assert!(!out.contains(fragment), "leaked {fragment} with chunk {size}");
        }
        assert!(out.len() <= MAX_LINE_BYTES - OVERFLOW_GUARD_TAIL + OVERFLOW_MARKER.len() + 1);
    }
}

#[test]
fn overflow_discards_until_newline_then_resumes_and_flush_stays_silent() {
    let fx = fixture();
    let spec = &fx["overflowSpec"];
    let (resume, expected) = (str_of(spec, "resumeLine"), str_of(spec, "resumeExpected"));
    let mut redactor = LineRedactor::new();
    assert!(redactor.push(&overlong_line(spec)).ends_with(OVERFLOW_MARKER));
    assert_eq!(redactor.push(&format!(" more {}", str_of(spec, "trailingSecret"))), "");
    assert_eq!(redactor.push(&format!("\n{resume}\n")), format!("\n{expected}\n"));
    assert_eq!(redactor.flush(), "");

    let mut redactor = LineRedactor::new();
    redactor.push(&overlong_line(spec));
    assert_eq!(redactor.flush(), "", "flush must not emit the discarded tail");
    assert_eq!(redactor.push(&format!("{resume}\n")), format!("{expected}\n"));
}

#[test]
fn overflow_boundaries_match_the_typescript_contract() {
    let mut redactor = LineRedactor::new();
    assert_eq!(redactor.push(&"x".repeat(MAX_LINE_BYTES + 1)), OVERFLOW_MARKER, "no whitespace cuts at offset zero");
    let mut redactor = LineRedactor::new();
    let exact = "x".repeat(MAX_LINE_BYTES);
    assert_eq!(redactor.push(&format!("{exact}\n")), format!("{exact}\n"));
    let mut redactor = LineRedactor::new();
    assert_eq!(redactor.push("api_token=Zx9Qm2Lp7Vt4Rk8Wn3Bc"), "");
    assert_eq!(redactor.flush(), "api_token=<redacted: 20 chars, sha256 8a91722e>");
}

#[test]
fn redact_output_bytes_handles_split_secrets_and_invalid_utf8() {
    let out = redact_output_bytes(b"ok\npassword=HighEntropyPassw0rd!ForTesting\n\xff tail pwk_SyntheticWorkerKey0123456789");
    assert_eq!(out, "ok\npassword=[REDACTED]\n\u{fffd} tail <redacted: 32 chars, sha256 0b983411>");
}
