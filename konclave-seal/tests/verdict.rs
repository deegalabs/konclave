//! The one destination verdict (#1187, #1186, #1292): what a vault may do with an address a person
//! typed. Every vector is built here by zcash_address from fixed receivers, or pasted from the issue
//! that found the case (#1186 a, b, c, d1, built the same way) or from ZIP 320 (the TEX vector), never
//! produced by the code under test. The spending keys behind them are public: send nothing to them.
#![cfg(feature = "receivers")]

use konclave_seal::destination::{orchard_receiver, verdict, NetworkType, Refusal, Verdict};
use zcash_address::unified::{Address, Encoding, MetadataItem, Receiver, Revision, Uitem};
use zcash_address::{ToAddress, ZcashAddress};
use NetworkType::{Main, Test};

/// The Orchard receiver of `SpendingKey::from_bytes([7; 32])` at index 0, external scope.
fn orchard() -> [u8; 43] {
    let sk = orchard::keys::SpendingKey::from_bytes([7; 32]).unwrap();
    let fvk = orchard::keys::FullViewingKey::from(&sk);
    fvk.address_at(0u32, orchard::keys::Scope::External)
        .to_raw_address_bytes()
}
fn pq() -> Uitem<Receiver> {
    // The draft post-quantum typecode 0x04, which this zcash_address reads as an unknown item.
    let mut data = vec![0u8];
    data.extend([0x42; 32]);
    Uitem::Data(Receiver::Unknown {
        typecode: 0x04,
        data,
    })
}
fn o() -> Uitem<Receiver> {
    Uitem::Data(Receiver::Orchard(orchard()))
}
fn p2pkh() -> Uitem<Receiver> {
    Uitem::Data(Receiver::P2pkh([0x11; 20]))
}
fn sapling() -> Uitem<Receiver> {
    // A real Sapling receiver: the one in the zs1 vector below.
    let z: ZcashAddress = SAPLING.parse().unwrap();
    struct S([u8; 43]);
    impl zcash_address::TryFromAddress for S {
        type Error = ();
        fn try_from_sapling(
            _: NetworkType,
            d: [u8; 43],
        ) -> Result<Self, zcash_address::ConversionError<()>> {
            Ok(S(d))
        }
    }
    Uitem::Data(Receiver::Sapling(z.convert::<S>().ok().unwrap().0))
}
fn expiry(h: u32) -> Uitem<Receiver> {
    Uitem::Metadata(MetadataItem::ExpiryHeight(h))
}
fn ua(rev: Revision, items: Vec<Uitem<Receiver>>, net: NetworkType) -> String {
    Address::try_from_items(rev, items).unwrap().encode(&net)
}

const SAPLING: &str =
    "zs1qqqqqqqqqqqqqqqqqqcguyvaw2vjk4sdyeg0lc970u659lvhqq7t0np6hlup5lusxle75c8v35z";
const T1: &str = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
/// ZIP 320's own example (mainnet).
const TEX: &str = "tex1s2rt77ggv6q989lr49rkgzmh5slsksa9khdgte";
/// #1186, mainnet, Revision 0, pasted from the issue.
const A: &str = "u1mt5nawpp605jtszq06rdg3yxlugslmfyn76ryr5j7876gr4axgx602tlahh8ye88cv9ct3yju8luje0z4arz3kgrhacaezsx8mmpg3fuunxxw0slas8cxcj3lkypwzaj74nplpf07sxy5xw9mpu0xqhtfcgrmfx2";
const B: &str =
    "u14vcwzjzdrkahe2v9klpg8a2fujpsr9v000lu23vk734u90uhn6rllz97vf4pw5aacuvvat2yk7c8y3w26gc0wk6c";
const C: &str = "u14zv4rvcrg4a9yky3xxgfr6kk5nustrwswe09sd3ywkn0r8s4g44yn54utvr43p8cphg9t37gy0swp0p0upzgaqqeq47lgl26nvzqjt70xls7r69l0z5xsnz55nqyyjlrr7mxkfay4kfcear5jyhesdzk0c8alhy6wkps6wl3nk94a0r78p4n40p22wx7z36fe2k";
const D1: &str = "u1u4zdvtcrjt4cnffw3shrx440754g0mhr4a7fenck686tfr6rdqy9wu5v39ydpgm4ut37qnlh9kpw9fsp8wcwyu2y2r5stjhj0qwfnmrq";

#[test]
fn the_pasted_1186_vectors_are_the_ones_built_here() {
    use Revision::R0;
    assert_eq!(A, ua(R0, vec![o(), pq()], Main));
    assert_eq!(B, ua(R0, vec![pq()], Main));
    assert_eq!(C, ua(R0, vec![p2pkh(), o(), pq()], Main));
    assert_eq!(D1, ua(R0, vec![o()], Main));
}

#[test]
fn a_unified_address_with_an_orchard_receiver_is_shielded_whatever_else_it_carries() {
    for a in [A, C, D1] {
        assert_eq!(verdict(a, Main), Verdict::Shielded, "{a}");
        assert_eq!(orchard_receiver(a, Main), Ok(orchard()), "{a}");
    }
}

#[test]
fn an_unknown_item_alone_is_no_orchard_receiver() {
    assert_eq!(
        verdict(B, Main),
        Verdict::Refused(Refusal::NoOrchardReceiver)
    );
    let r2 = ua(Revision::R2, vec![pq()], Main);
    assert_eq!(
        verdict(&r2, Main),
        Verdict::Refused(Refusal::NoOrchardReceiver)
    );
    assert!(orchard_receiver(B, Main).is_err());
}

#[test]
fn a_revision_2_address_with_an_orchard_receiver_is_shielded() {
    // #1187: `zu1` (no transparent item) and `tu1` (with one), with and without expiry metadata.
    let zu = ua(Revision::R2, vec![o(), expiry(5_000_000)], Main);
    assert!(zu.starts_with("zu1"), "{zu}");
    let zu_plain = ua(Revision::R2, vec![o()], Main);
    let tu = ua(
        Revision::R2,
        vec![p2pkh(), o(), pq(), expiry(5_000_000)],
        Main,
    );
    assert!(tu.starts_with("tu1"), "{tu}");
    for a in [&zu, &zu_plain, &tu] {
        assert_eq!(verdict(a, Main), Verdict::Shielded, "{a}");
        assert_eq!(orchard_receiver(a, Main), Ok(orchard()), "{a}");
    }
}

#[test]
fn a_unified_address_whose_receivers_are_all_transparent_is_transparent() {
    let tu = ua(Revision::R2, vec![p2pkh(), expiry(5_000_000)], Main);
    assert!(tu.starts_with("tu1"), "{tu}");
    assert_eq!(verdict(&tu, Main), Verdict::Transparent);
    assert_eq!(verdict(T1, Main), Verdict::Transparent);
    assert!(orchard_receiver(&tu, Main).is_err());
}

#[test]
fn sapling_with_no_orchard_receiver_is_refused_as_sapling() {
    assert_eq!(
        verdict(SAPLING, Main),
        Verdict::Refused(Refusal::SaplingOnly)
    );
    // Sapling and transparent, no Orchard: the transparent half is not a fallback.
    let ua_s = ua(Revision::R0, vec![p2pkh(), sapling()], Main);
    assert_eq!(verdict(&ua_s, Main), Verdict::Refused(Refusal::SaplingOnly));
}

#[test]
fn a_tex_address_is_valid_and_refused_by_name() {
    // #1292: ZIP 320 makes a sender pay a TEX address from transparent inputs only; a vault has none.
    assert_eq!(verdict(TEX, Main), Verdict::Refused(Refusal::Tex));
    let test_tex = ZcashAddress::from_tex(Test, [0x11; 20]).encode();
    assert!(test_tex.starts_with("textest1"), "{test_tex}");
    assert_eq!(verdict(&test_tex, Test), Verdict::Refused(Refusal::Tex));
}

#[test]
fn a_sprout_address_is_valid_and_refused_by_name() {
    let zc = ZcashAddress::from_sprout(Main, [0x22; 64]).encode();
    assert!(zc.starts_with("zc"), "{zc}");
    assert_eq!(verdict(&zc, Main), Verdict::Refused(Refusal::Sprout));
}

#[test]
fn an_address_of_another_network_is_wrong_network_not_malformed() {
    let test_ua = ua(Revision::R0, vec![o()], Test);
    assert_eq!(
        verdict(&test_ua, Main),
        Verdict::Refused(Refusal::WrongNetwork)
    );
    assert_eq!(verdict(&test_ua, Test), Verdict::Shielded);
    let test_zu = ua(Revision::R2, vec![o()], Test);
    assert_eq!(
        verdict(&test_zu, Main),
        Verdict::Refused(Refusal::WrongNetwork)
    );
    assert_eq!(verdict(D1, Test), Verdict::Refused(Refusal::WrongNetwork));
    assert_eq!(verdict(TEX, Test), Verdict::Refused(Refusal::WrongNetwork));
}

#[test]
fn only_what_does_not_decode_is_malformed() {
    let mut broken = D1.to_string();
    broken.pop();
    broken.push('x');
    for bad in ["", "not an address", "u1recipientxxx", broken.as_str()] {
        assert_eq!(
            verdict(bad, Main),
            Verdict::Refused(Refusal::Malformed),
            "{bad:?}"
        );
    }
    // Whitespace around a valid address is not a defect, as `orchard_receiver` has it.
    assert_eq!(verdict(&format!("  {D1}\n"), Main), Verdict::Shielded);
}

#[test]
fn each_refusal_has_one_stable_code_and_text() {
    use Refusal::*;
    let all = [
        Malformed,
        WrongNetwork,
        SaplingOnly,
        NoOrchardReceiver,
        Tex,
        Sprout,
        Unsupported,
    ];
    let codes: Vec<&str> = all.iter().map(|r| r.code()).collect();
    assert_eq!(
        codes,
        [
            "invalid_address",
            "wrong_network",
            "sapling_destination",
            "no_orchard_receiver",
            "tex_address",
            "sprout_destination",
            "unsupported_address"
        ]
    );
    for r in all {
        assert!(!r.text().is_empty());
        // A valid address the vault cannot pay is never called invalid.
        if r != Malformed {
            assert!(!r.text().contains("not a valid"), "{r:?}: {}", r.text());
        }
    }
}
