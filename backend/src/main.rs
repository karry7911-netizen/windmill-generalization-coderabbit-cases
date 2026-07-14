//! Thin binary entry point.
//!
//! All of the real startup logic lives in the `windmill` *library* (`src/lib.rs`)
//! so it can also be driven in-process — e.g. embedded by minimill via
//! `windmill::run_standalone_embedded(...)` instead of spawning this binary as a
//! subprocess. This bin just calls the library entry point.
fn main() -> anyhow::Result<()> {
    windmill::run()
}
