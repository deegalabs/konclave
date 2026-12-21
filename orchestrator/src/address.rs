//! Authoritative Zcash address validation (audit M2).
//!
//! The domain layer ([`crate::validation::AddressKind`]) keeps a fast, dependency-free
//! prefix heuristic that drives the "this destination is public" UX warning. It is
//! deliberately NON-authoritative: `starts_with("u1")` happily accepts `u1recipientxxx`,
//! a testnet `utest…` re-typed as `u1…`, or a Sapling-only address - any of which the
//! transaction builder would then try to pay, locking the funds (destructive-suite §8:
//! "Sapling address instead of Orchard → risk of locked funds").
//!
//! This module reads the one verdict on a destination, `konclave_seal::destination::verdict`, which
//! the screen (through the wasm) and the device read too (#1187, #1292). It decodes for real
//! (bech32m / base58 + checksum), reads the receivers of any unified revision, and checks the network.
//! It keeps its own shape for the callers that already use it; it does not decide anything itself.

use std::fmt;

use konclave_seal::destination::verdict;
pub use konclave_seal::destination::{Refusal, Verdict};
use zcash_protocol::consensus::NetworkType;

/// Why a destination is rejected outright (before any pool-capability policy).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddressError {
    /// Not a valid Zcash address: unknown encoding, bad checksum, wrong length.
    Malformed,
    /// A valid address, but not on mainnet (testnet / regtest).
    WrongNetwork,
}

impl AddressError {
    /// A human-readable, actionable message for the UI (principle §6.11).
    pub fn human(self) -> &'static str {
        match self {
            AddressError::Malformed => "this is not a valid Zcash address",
            AddressError::WrongNetwork => "this is a testnet address, not mainnet",
        }
    }
}

impl fmt::Display for AddressError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.human())
    }
}

impl std::error::Error for AddressError {}

/// The verdict for a destination that decodes on the vault's network, in the shape its callers read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AddressReport {
    /// Has an Orchard receiver (the shielded default this vault sends, into Ironwood). Preferred.
    pub orchard: bool,
    /// Every receiver is transparent: paying it is PUBLIC (warned exception).
    pub transparent_only: bool,
    /// Can carry an encrypted memo: only a destination the vault pays shielded.
    pub memo: bool,
    /// Why a valid address of this network is not payable (Sapling, no Orchard receiver, TEX,
    /// Sprout); `None` when it is.
    pub refused: Option<Refusal>,
}

impl AddressReport {
    /// Whether an Orchard-funded vault can pay this destination without locking funds: an Orchard
    /// receiver (shielded) or transparent receivers only (public, warned). A Sapling-only,
    /// unknown-only, TEX (#1292) or Sprout address is NOT payable (§8).
    pub fn is_payable(self) -> bool {
        self.refused.is_none() && (self.orchard || self.transparent_only)
    }

    /// Whether paying this destination reveals the payment on-chain (transparent-only).
    pub fn is_public(self) -> bool {
        self.transparent_only
    }
}

/// Decode and validate a destination for a mainnet send.
///
/// Returns [`AddressError::Malformed`] for anything that is not a real Zcash address, and
/// [`AddressError::WrongNetwork`] for a valid but non-mainnet address. Otherwise returns
/// the [`AddressReport`]; the caller applies the pool policy via [`AddressReport::is_payable`].
pub fn validate_recipient(addr: &str) -> Result<AddressReport, AddressError> {
    validate_recipient_on(addr, NetworkType::Main)
}

/// Decode and validate a destination for a send on a specific network: the verdict of
/// `konclave_seal::destination`, mapped to this module's shape.
pub fn validate_recipient_on(
    addr: &str,
    network: NetworkType,
) -> Result<AddressReport, AddressError> {
    let none = AddressReport {
        orchard: false,
        transparent_only: false,
        memo: false,
        refused: None,
    };
    match verdict(addr, network) {
        Verdict::Shielded => Ok(AddressReport {
            orchard: true,
            memo: true,
            ..none
        }),
        Verdict::Transparent => Ok(AddressReport {
            transparent_only: true,
            ..none
        }),
        Verdict::Refused(Refusal::Malformed) => Err(AddressError::Malformed),
        Verdict::Refused(Refusal::WrongNetwork) => Err(AddressError::WrongNetwork),
        Verdict::Refused(r) => Ok(AddressReport {
            refused: Some(r),
            ..none
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // A real 2-of-3 vault Orchard address from the mainnet slice (has an Orchard receiver).
    const ORCHARD_UA: &str = "u1vjgxlvz4ewnt43rkq6fzexpl639745spx369tc4j9n9l0qnt9rufxdt2pxe3jtku7lqv4gtzfqafxtf7gal5y9gmz84nkza6z5d406dr";
    // Real mainnet transparent P2PKH (t1…) and Sapling (zs1…) test vectors.
    const TRANSPARENT: &str = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
    const SAPLING: &str =
        "zs1qqqqqqqqqqqqqqqqqqcguyvaw2vjk4sdyeg0lc970u659lvhqq7t0np6hlup5lusxle75c8v35z";
    // A valid but TESTNET unified address.
    const TESTNET_UA: &str = "utest10c5kutapazdnf8ztl3pu43nkfsjx89fy3uuff8tsmxm6s86j37pe7uz94z5jhkl49pqe8yz75rlsaygexk6jpaxwx0esjr8wm5ut7d5s";

    #[test]
    fn orchard_unified_is_payable_shielded() {
        let r = validate_recipient(ORCHARD_UA).expect("valid mainnet UA");
        assert!(r.orchard, "UA carries an Orchard receiver");
        assert!(r.is_payable());
        assert!(!r.is_public(), "shielded, not public");
        assert!(r.memo, "Orchard supports memos");
    }

    #[test]
    fn transparent_is_payable_but_public() {
        let r = validate_recipient(TRANSPARENT).expect("valid t-addr");
        assert!(!r.orchard);
        assert!(r.transparent_only);
        assert!(r.is_payable(), "transparent is payable (public, warned)");
        assert!(r.is_public());
        assert!(!r.memo, "transparent carries no memo");
    }

    #[test]
    fn sapling_only_is_not_payable_lock_risk() {
        // §8: a Sapling address handed to an Orchard vault would lock the funds.
        let r = validate_recipient(SAPLING).expect("valid mainnet zs-addr");
        assert!(!r.orchard);
        assert!(!r.transparent_only, "has a shielded (Sapling) receiver");
        assert!(
            !r.is_payable(),
            "Sapling-only must be refused before the builder"
        );
    }

    #[test]
    fn testnet_address_is_wrong_network() {
        assert_eq!(
            validate_recipient(TESTNET_UA),
            Err(AddressError::WrongNetwork)
        );
    }

    #[test]
    fn testnet_validation_flips_the_network_gate() {
        // Readiness for a testnet run (Ironwood/NU6.3): the same authoritative decode,
        // network-parameterized. The network gate is the mirror image of the mainnet default
        // - on Test a utest… UA is accepted while a mainnet UA is the wrong network. (The pool
        // capability checks are network-independent, proven by the mainnet cases above.)
        assert!(
            validate_recipient_on(TESTNET_UA, NetworkType::Test).is_ok(),
            "a testnet UA is accepted when validating on testnet"
        );
        assert_eq!(
            validate_recipient_on(ORCHARD_UA, NetworkType::Test),
            Err(AddressError::WrongNetwork),
            "a mainnet UA is wrong-network when validating on testnet"
        );
        // And the mainnet default still rejects the testnet UA - production is unchanged.
        assert_eq!(
            validate_recipient(TESTNET_UA),
            Err(AddressError::WrongNetwork)
        );
    }

    #[test]
    fn mainnet_default_matches_explicit_main() {
        // The production default is exactly validate_recipient_on(.., Main): unchanged behavior.
        assert_eq!(
            validate_recipient(ORCHARD_UA),
            validate_recipient_on(ORCHARD_UA, NetworkType::Main)
        );
        assert_eq!(
            validate_recipient(TESTNET_UA),
            validate_recipient_on(TESTNET_UA, NetworkType::Main)
        );
    }

    #[test]
    fn prefix_looks_valid_but_decode_rejects() {
        // These pass the domain prefix heuristic (`starts_with("u1")`) yet are not real
        // addresses - the exact gap this authoritative check closes.
        for bad in [
            "u1recipientxxxxxxxxxxxxxxxxxxxxxxxx",
            "u1demo",
            "u1abc",
            "garbage",
        ] {
            assert_eq!(
                validate_recipient(bad),
                Err(AddressError::Malformed),
                "{bad} must be rejected as malformed"
            );
        }
    }

    #[test]
    fn empty_is_malformed() {
        assert_eq!(validate_recipient(""), Err(AddressError::Malformed));
    }
    // ZIP 320's own example: a valid mainnet TEX address.
    const TEX: &str = "tex1s2rt77ggv6q989lr49rkgzmh5slsksa9khdgte";
    // #1186 b: a mainnet unified address whose only item is the draft post-quantum typecode 0x04.
    const ONLY_UNKNOWN: &str = "u14vcwzjzdrkahe2v9klpg8a2fujpsr9v000lu23vk734u90uhn6rllz97vf4pw5aacuvvat2yk7c8y3w26gc0wk6c";
    // #1186 c: P2PKH + Orchard + 0x04.
    const P2PKH_ORCHARD_UNKNOWN: &str = "u14zv4rvcrg4a9yky3xxgfr6kk5nustrwswe09sd3ywkn0r8s4g44yn54utvr43p8cphg9t37gy0swp0p0upzgaqqeq47lgl26nvzqjt70xls7r69l0z5xsnz55nqyyjlrr7mxkfay4kfcear5jyhesdzk0c8alhy6wkps6wl3nk94a0r78p4n40p22wx7z36fe2k";

    /// #1292: zcash_address counts TEX as transparent-only, and this used to call it payable.
    #[test]
    fn a_tex_address_is_not_payable() {
        let r = validate_recipient(TEX).expect("a valid mainnet TEX address");
        assert!(
            !r.is_payable(),
            "a vault spends shielded notes; TEX needs transparent inputs"
        );
        assert_eq!(r.refused, Some(Refusal::Tex));
    }

    /// #1186: an unknown item beside an Orchard receiver is ignored; alone, it is not payable.
    #[test]
    fn an_unknown_item_neither_adds_nor_removes_a_receiver() {
        let c = validate_recipient(P2PKH_ORCHARD_UNKNOWN).unwrap();
        assert!(c.orchard && !c.transparent_only && c.is_payable() && !c.is_public());
        let b = validate_recipient(ONLY_UNKNOWN).unwrap();
        assert!(!b.is_payable());
        assert_eq!(b.refused, Some(Refusal::NoOrchardReceiver));
    }
}
