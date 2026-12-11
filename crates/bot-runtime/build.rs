// Release builds must never ship test-only hooks: fail the build script when the
// `test-hooks` feature is enabled together with the release profile.
fn main() {
    println!("cargo:rerun-if-env-changed=PROFILE");
    println!("cargo:rerun-if-env-changed=CARGO_FEATURE_TEST_HOOKS");
    let release = std::env::var("PROFILE").as_deref() == Ok("release");
    let test_hooks = std::env::var_os("CARGO_FEATURE_TEST_HOOKS").is_some();
    if release && test_hooks {
        panic!("paperwork-bot-runtime: feature 'test-hooks' is forbidden in release builds");
    }
}
