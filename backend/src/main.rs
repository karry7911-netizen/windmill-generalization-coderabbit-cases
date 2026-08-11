//! Thin binary entry point.
//!
//! All of the real startup logic lives in the `windmill` *library* (`src/lib.rs`)
//! so it can also be driven in-process — e.g. embedded by minimill, which calls
//! `windmill::windmill_main()` on its own tokio runtime (or `windmill::run()`,
//! this same CLI entry) instead of spawning this binary as a subprocess. This bin
//! just calls `windmill::run()`.
fn main() -> anyhow::Result<()> {
    windmill::run()
}
