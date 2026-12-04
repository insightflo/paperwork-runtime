# Shared Rust `CARGO_TARGET_DIR` Cache Across Git Worktrees

Linked `git worktree` checkouts historically defaulted `cargo` to a separate
`<worktree>/target` directory (~6.6 GB per worktree when building all 23 workspace
crates in `--release`). Sharing a single `CARGO_TARGET_DIR` at the primary
repository root eliminates duplicate Rust build trees across worktrees while
preserving full CI and per-user override compatibility.

## How Resolution Works

`scripts/resolve-shared-cargo-target.sh` prints the effective target directory:

1. **Explicit override preserved**: If `CARGO_TARGET_DIR` is already set and
   non-empty in the environment, it is printed unchanged.
2. **Git common-dir resolution**: Otherwise it queries
   `git rev-parse --path-format=absolute --git-common-dir` (with a portable
   `cd "$(git rev-parse --git-common-dir)" && pwd -P` fallback for older Git) and
   returns `$(dirname "$COMMON_GIT_DIR")/target`:
   - Primary clone (`/repo/.git`) -> `/repo/target`
   - Linked worktree (`/repo-wt/feat-x` sharing `/repo/.git`) -> `/repo/target`
3. **Non-Git fallback**: Outside a Git checkout, it resolves `<repo-root>/target`.

## Automatic Wiring in `build-rust-workspace.sh`

`scripts/build-rust-workspace.sh` resolves and exports `CARGO_TARGET_DIR` via
`scripts/resolve-shared-cargo-target.sh` before running
`cargo build --release --workspace --locked`, then stages binaries from
`"$CARGO_TARGET_DIR/release/<artifact>"` into each crate's
`crates/<crate>/target/release/<artifact>` directory.

## Local Shell / IDE Usage

For direct `cargo test`, `cargo clippy`, or IDE (`rust-analyzer`) invocations
inside a linked worktree, export the resolved path in your shell profile or
project direnv:

```sh
export CARGO_TARGET_DIR="$(bash scripts/resolve-shared-cargo-target.sh)"
```

Optional compiler caching across clean target rebuilds can be layered on top
with `sccache` (when installed locally):

```sh
export RUSTC_WRAPPER=sccache
```

Note: Cargo coordinates concurrent builds sharing one `CARGO_TARGET_DIR` via its
directory lock; parallel builds in two worktrees will serialize on the lock
rather than corrupting artifacts. If isolated parallel Rust builds are ever
needed, set `CARGO_TARGET_DIR=/tmp/custom-target` explicitly.

## CI Behavior

GitHub Actions jobs (`verify-rust`, `rust-build`) run in a standard single
checkout where `--git-common-dir` is `.git` at the repo root, so
`resolve-shared-cargo-target.sh` resolves to `<repo-root>/target` and remains
compatible with `Swatinem/rust-cache@v2` and explicit `CARGO_TARGET_DIR`
overrides.
