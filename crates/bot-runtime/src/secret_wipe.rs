// Portions adapted from facebookincubator/muse-gadget-sdk (xplat/mg_link_setup/src/mg_token_proof.c @ 9375b45988fd) under Apache-2.0.
// Copyright (c) Meta Platforms, Inc. and affiliates. — see THIRD_PARTY_LICENSES.md §6 and licenses/Apache-2.0.txt.
// Modified for Paperwork Runtime (licensed derivative adaptation under Apache-2.0 §4(b)).
// SPDX-License-Identifier: AGPL-3.0-only AND Apache-2.0

//! Volatile secret memory wipe (`mglsc_wipe`-style) for Rust.
//!
//! Byte-wise `write_volatile` plus a `compiler_fence(SeqCst)` so optimizing
//! compilers (including `--release` with LTO) cannot elide the scrub.

use std::ptr::write_volatile;
use std::sync::atomic::{compiler_fence, Ordering};

/// Overwrites every byte of `buf` with zero using volatile writes.
pub fn wipe_bytes(buf: &mut [u8]) {
    for b in buf.iter_mut() {
        unsafe { write_volatile(b, 0u8) };
    }
    compiler_fence(Ordering::SeqCst);
}

/// Zeroes the live buffer of `v`; capacity beyond `len()` is left to the allocator.
pub fn wipe_vec(v: &mut Vec<u8>) {
    wipe_bytes(v.as_mut_slice());
}

/// Wipes a `String`'s bytes and truncates it to an empty string.
pub fn wipe_string(s: &mut String) {
    let bytes = unsafe { s.as_bytes_mut() };
    wipe_bytes(bytes);
    s.clear();
}

/// Owning wrapper that wipes its buffer on drop and never prints its content.
#[derive(Clone, PartialEq, Eq)]
pub struct SecretBytes(pub Vec<u8>);

impl std::fmt::Debug for SecretBytes {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl Drop for SecretBytes {
    fn drop(&mut self) {
        wipe_vec(&mut self.0);
    }
}

impl SecretBytes {
    /// Borrows the secret bytes without copying.
    pub fn expose(&self) -> &[u8] {
        &self.0
    }
}

/// Owning wrapper that wipes its contents on drop and redacts `Debug`.
#[derive(Clone, PartialEq, Eq)]
pub struct SecretString(pub String);

impl std::fmt::Debug for SecretString {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl Drop for SecretString {
    fn drop(&mut self) {
        wipe_string(&mut self.0);
    }
}

impl SecretString {
    /// Borrows the secret string without copying.
    pub fn expose(&self) -> &str {
        &self.0
    }
}
