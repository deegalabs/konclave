//! The one decoder from a destination address a person typed to the Orchard receiver a note pays.
//!
//! A note commits to a raw 43-byte receiver; a person approves a unified address. The device has to
//! bring the two into one space itself, so this decoder runs on the device and in the coordinator
//! from the same code. Per ZIP 326 a receiver is scoped to the Orchard protocol, not to a pool, so
//! one decode covers an Orchard or an Ironwood output.
//!
//! It also owns the one VERDICT on a destination (#1187, #1292): whether the vault pays it shielded,
//! pays it in public, or refuses it, and why. The screen (through the wasm), the coordinator and the
//! local server read [`verdict`]; none of them classifies an address by its prefix. Expiry is not
//! part of it: the library refuses an expired address when it builds (#1053, decided 2026-11-18).

pub use zcash_protocol::consensus::NetworkType;

/// What a vault may do with a destination.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// The address has an Orchard receiver (any revision; transparent and unknown items beside it are
    /// ignored). The vault pays that receiver, in the Ironwood pool (ZIP 326), and a memo can ride.
    Shielded,
    /// Every receiver is transparent (`t1`/`t3`, or a unified address of P2PKH/P2SH items only): a
    /// public payment. The web path refuses it; the local server pays it with a warning.
    Transparent,
    /// The vault cannot pay it, for the named reason.
    Refused(Refusal),
}

/// Why a destination is refused. Only [`Refusal::Malformed`] means the text is not an address.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// Does not decode: bad checksum, unknown prefix, wrong length.
    Malformed,
    /// A valid address of another network.
    WrongNetwork,
    /// A Sapling address, or a unified address whose only shielded receiver is Sapling.
    SaplingOnly,
    /// A unified address with no Orchard, Sapling or transparent receiver (for example, only an item
    /// this version does not know).
    NoOrchardReceiver,
    /// A TEX address (ZIP 320): valid, but it must be paid from transparent inputs, which a vault
    /// does not hold.
    Tex,
    /// A Sprout address: valid, a pool nothing pays any more.
    Sprout,
    /// A unified address carrying a metadata item it marks as must-understand that this version
    /// does not know: maybe valid under a later revision, so not called invalid.
    Unsupported,
}

impl Refusal {
    /// A stable machine code, the same in every answer that carries it.
    pub fn code(self) -> &'static str {
        match self {
            Refusal::Malformed => "invalid_address",
            Refusal::WrongNetwork => "wrong_network",
            Refusal::SaplingOnly => "sapling_destination",
            Refusal::NoOrchardReceiver => "no_orchard_receiver",
            Refusal::Tex => "tex_address",
            Refusal::Sprout => "sprout_destination",
            Refusal::Unsupported => "unsupported_address",
        }
    }

    /// The English sentence a refusal shows where no translated text exists.
    pub fn text(self) -> &'static str {
        match self {
            Refusal::Malformed => "this is not a valid Zcash address",
            Refusal::WrongNetwork => "this address is for another Zcash network",
            Refusal::SaplingOnly => {
                "this address can receive only Sapling funds, which this vault cannot send"
            }
            Refusal::NoOrchardReceiver => {
                "this unified address has no Orchard receiver, so a shielded vault spend cannot pay it"
            }
            Refusal::Tex => {
                "this is a TEX address, which this vault cannot pay: ask the recipient for a shielded address"
            }
            Refusal::Sprout => "this is a Sprout address, a pool nothing pays any more",
            Refusal::Unsupported => "this address uses a format Konclave does not read yet",
        }
    }
}

/// What the one decode found, before it becomes a verdict or a receiver.
enum Decoded {
    Orchard([u8; 43]),
    Transparent,
}

fn decode(address: &str, network: NetworkType) -> Result<Decoded, Refusal> {
    use zcash_address::unified::{Container, Receiver};
    use zcash_address::{unified, ConversionError, TryFromAddress, ZcashAddress};

    struct D(Result<Decoded, Refusal>);
    impl TryFromAddress for D {
        type Error = std::convert::Infallible;
        fn try_from_sprout(
            _: NetworkType,
            _: [u8; 64],
        ) -> Result<Self, ConversionError<Self::Error>> {
            Ok(D(Err(Refusal::Sprout)))
        }
        fn try_from_sapling(
            _: NetworkType,
            _: [u8; 43],
        ) -> Result<Self, ConversionError<Self::Error>> {
            Ok(D(Err(Refusal::SaplingOnly)))
        }
        fn try_from_unified(
            _: NetworkType,
            ua: unified::Address,
        ) -> Result<Self, ConversionError<Self::Error>> {
            let items = ua.items();
            if let Some(r) = items.iter().find_map(|r| match r {
                Receiver::Orchard(bytes) => Some(*bytes),
                _ => None,
            }) {
                return Ok(D(Ok(Decoded::Orchard(r))));
            }
            if items.iter().any(|r| matches!(r, Receiver::Sapling(_))) {
                return Ok(D(Err(Refusal::SaplingOnly)));
            }
            if items
                .iter()
                .any(|r| matches!(r, Receiver::P2pkh(_) | Receiver::P2sh(_)))
            {
                return Ok(D(Ok(Decoded::Transparent)));
            }
            Ok(D(Err(Refusal::NoOrchardReceiver)))
        }
        fn try_from_transparent_p2pkh(
            _: NetworkType,
            _: [u8; 20],
        ) -> Result<Self, ConversionError<Self::Error>> {
            Ok(D(Ok(Decoded::Transparent)))
        }
        fn try_from_transparent_p2sh(
            _: NetworkType,
            _: [u8; 20],
        ) -> Result<Self, ConversionError<Self::Error>> {
            Ok(D(Ok(Decoded::Transparent)))
        }
        fn try_from_tex(_: NetworkType, _: [u8; 20]) -> Result<Self, ConversionError<Self::Error>> {
            Ok(D(Err(Refusal::Tex)))
        }
    }

    let addr = ZcashAddress::try_from_encoded(address.trim()).map_err(refusal_of)?;
    match addr.convert_if_network::<D>(network) {
        Ok(D(found)) => found,
        Err(ConversionError::IncorrectNetwork { .. }) => Err(Refusal::WrongNetwork),
        // Every kind is handled above, so nothing else can come back; refuse rather than assume.
        Err(_) => Err(Refusal::Malformed),
    }
}

/// The refusal for text that does not parse as an address.
fn refusal_of(e: zcash_address::ParseError) -> Refusal {
    use zcash_address::{unified, ParseError};
    match e {
        // Unknown must-understand metadata: a later revision may define it (ZIP 316), so the
        // address is unsupported, not invalid.
        ParseError::Unified(unified::ParseError::NotUnderstood(_)) => Refusal::Unsupported,
        // Everything else breaks a rule of the encoding or of its revision, R0 with transparent
        // items only and a `zu` with a transparent item included.
        _ => Refusal::Malformed,
    }
}

/// The verdict on `address` for a vault on `network`.
pub fn verdict(address: &str, network: NetworkType) -> Verdict {
    match decode(address, network) {
        Ok(Decoded::Orchard(_)) => Verdict::Shielded,
        Ok(Decoded::Transparent) => Verdict::Transparent,
        Err(r) => Verdict::Refused(r),
    }
}

/// The raw Orchard receiver of `address` on `network`, read by the same decode as [`verdict`]: only
/// a [`Verdict::Shielded`] address has one. Refuses an address of another network, an address with no
/// Orchard receiver (a shielded vault spend cannot pay it), and anything that is not a Zcash address.
pub fn orchard_receiver(address: &str, network: NetworkType) -> Result<[u8; 43], String> {
    match decode(address, network) {
        Ok(Decoded::Orchard(bytes)) => Ok(bytes),
        Ok(Decoded::Transparent) => Err("no Orchard receiver: a transparent address".into()),
        Err(Refusal::Malformed) => Err(format!(
            "not a Zcash address: {}",
            Refusal::Malformed.text()
        )),
        Err(Refusal::WrongNetwork) => Err(format!(
            "this address is for another network, not {network:?}: a vault on one network cannot pay it"
        )),
        Err(r) => Err(format!("no Orchard receiver: {}", r.text())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zcash_address::{unified, ParseError};

    /// M6: the library cannot encode an address with unknown must-understand metadata, so the
    /// mapping is checked on the error it returns when it reads one.
    #[test]
    fn unknown_must_understand_metadata_is_unsupported_not_malformed() {
        assert_eq!(
            refusal_of(ParseError::Unified(unified::ParseError::NotUnderstood(
                0xE5
            ))),
            Refusal::Unsupported
        );
        for e in [
            ParseError::InvalidEncoding,
            ParseError::NotZcash,
            ParseError::Unified(unified::ParseError::OnlyTransparent),
            ParseError::Unified(unified::ParseError::TransparentReceiverInR2Address),
        ] {
            assert_eq!(refusal_of(e), Refusal::Malformed);
        }
        assert_eq!(Refusal::Unsupported.code(), "unsupported_address");
        assert!(!Refusal::Unsupported.text().contains("not a valid"));
    }
}
