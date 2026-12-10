# Paperwork Bot Desktop

Clean-room Tauri v2 desktop tray shell that embeds `paperwork-bot-runtime` directly in Rust and serves a static Warm Paper UI (`ui/index.html`, `ui/app.js`) with zero Node build step or `package.json`.

## Architecture

- **Rust core (`src-tauri/src/main.rs`, `src-tauri/src/deep_link.rs`)**:
  - Embeds `paperwork-bot-runtime` (`endpoint_setup`, `endpoint_doctor`, `endpoint_pairing`, `service_install`) in-process.
  - Exposes Tauri v2 IPC commands (`toggle_pause`, `stage_pair_link`, `cancel_pair`, `confirm_pair`, `run_doctor`) and system tray menu actions (`Active / Pause`, `Doctor`, `Quit`) behind the optional `tauri-app` feature.
  - Compiles without GUI/WebView system libraries when built with default features, enabling fast headless unit tests and a smoke CLI (`--doctor-json`, `--validate-link`).
- **Static UI (`ui/index.html`, `ui/app.js`)**:
  - Plain HTML/CSS/vanilla JS loaded via `frontendDist: "../ui"` with `withGlobalTauri: true`.
  - Uses `textContent` and `document.createElement` exclusively (never `innerHTML`) to prevent XSS from untrusted URLs, codes, folder paths, or errors.

## Local Testing (Pure Rust)

Run the standalone crate tests (no Node toolchain or GUI runtime required):

```sh
cargo test --manifest-path apps/paperwork-bot-desktop/src-tauri/Cargo.toml
```

Run the default-feature smoke CLI:

```sh
cargo run --manifest-path apps/paperwork-bot-desktop/src-tauri/Cargo.toml -- --validate-link 'paperwork-bot://pair?server=https%3A%2F%2Fpaperwork.example.com&code=ABCDEF&name=My%20Device'
```

## Deep-Link Mandatory Confirmation Security Model

Opening a `paperwork-bot://pair?server=...&code=...[&name=...]` deep link **never** writes configuration or pairs automatically:

1. **Strict Parsing**: Only the `paperwork-bot` scheme and exact `pair` host are accepted. Fragments, whitespace, control characters, duplicate or unknown query keys, and any secret-like parameters (`token`, `secret`, `password`, `api_key`, etc.) are rejected. Non-local servers must use `https://` (loopback `http://` is permitted only for local development).
2. **Staged One-Time Gate**: Valid deep links are held in `PairingSessionGate` with a 5-minute TTL (`PAIR_CONFIRMATION_TTL_MS = 300_000`) and emitted to the UI via `pair-confirmation-requested`.
3. **Explicit User Approval**: The user reviews `server`, `code`, and `suggestedName`, edits explicit folder grants (`path:ro` / `path:rw`, validated against `..` traversal), and must click **Confirm & Pair** (or **Cancel**). Confirmations are consumed once and invalidated after use, cancellation, or expiry.

## Release Packaging (`bot-desktop/v*`)

`.github/workflows/release-bot-desktop.yml` triggers on `bot-desktop/v*` tags or manual `workflow_dispatch` (`tag`, `dry_run`):

- **4-Target Matrix**: `macos-14` (`aarch64-apple-darwin`, `x86_64-apple-darwin`), `windows-latest` (`x86_64-pc-windows-msvc`), and `windows-11-arm` (`aarch64-pc-windows-msvc`).
- **Pre-Package Test Gate**: Every macOS and Windows runner executes `cargo test --manifest-path apps/paperwork-bot-desktop/src-tauri/Cargo.toml` before `cargo tauri build --features tauri-app`.
- **Signed vs. Unsigned Fallback**:
  - **Signed**: Configure `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`, `WINDOWS_CERTIFICATE`, `WINDOWS_CERTIFICATE_PASSWORD`, and `TAURI_SIGNING_PRIVATE_KEY` (+ password) to produce signed/notarized installers and signed updater `.sig` files.
  - **Unsigned**: When signing secrets are unset, the workflow logs an unsigned fallback and still builds installers without failing.
- **Release Artifacts**: The `publish` job generates and verifies `SHA256SUMS.txt` plus a `latest.json` Tauri updater manifest, and publishes a GitHub Release unless `dry_run` is `true`.
