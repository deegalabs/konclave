//! The randomness the box is given on every target, behind the `getrandom` feature.

use core::convert::Infallible;

use rand_core::{utils, TryCryptoRng, TryRng};

/// The operating system's randomness, through getrandom 0.2 (on wasm32 its `js` backend,
/// `crypto.getRandomValues`, which this crate's manifest enables for wasm32). An adapter to rand_core 0.10 rather than a
/// fourth `getrandom` version in the workspace. One adapter for every caller: the wasm32 module and
/// the native sealer take it from here, so the box has a single source of randomness.
///
/// A failure of the source panics: there is no randomness to fall back on, and a box sealed
/// without it must not exist.
pub struct OsRng;

impl TryRng for OsRng {
    type Error = Infallible;
    fn try_next_u32(&mut self) -> Result<u32, Infallible> {
        utils::next_word_via_fill(self)
    }
    fn try_next_u64(&mut self) -> Result<u64, Infallible> {
        utils::next_word_via_fill(self)
    }
    fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), Infallible> {
        getrandom::getrandom(dest).expect("the operating system's randomness source failed");
        Ok(())
    }
}
impl TryCryptoRng for OsRng {}
