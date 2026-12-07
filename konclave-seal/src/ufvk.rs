//! The one reader of the viewing-key answer (#642), on the device and in the browser's reader.
//!
//! The helper answers `/api/vault/ufvk` in one of three shapes: the plaintext JSON object of a vault
//! not yet migrated (version 0, no `kind`), the hex envelope of `konclave-ufvk-sealed` (version 1),
//! or a newer Konclave's `konclave-ufvk-sealed-v<N>`. The kind is decided through `formats`, the
//! envelope is opened by `envelope::open_envelope`, and a newer kind is [`Answer::Update`] before
//! anything else is read, so it is never mistaken for an answer that is absent.

use crate::envelope::{from_object, ERR_NO_BOX};
use crate::formats::{is_newer_of, parse_kind, Family, Kind, UFVK_V1};

/// A viewing key and its scan floor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Keys {
    pub ufvk: String,
    /// A block height, or none: a floor that is not a height would be kept for good and lost on
    /// restore, so it is dropped.
    pub birthday: Option<u64>,
}

/// Why an answer was not read. A fixed code, never a piece of the wire's text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// Sealed, and the caller brought no device key to open it.
    NoDevice,
    /// Sealed, with no box for this device.
    NoBox,
    /// The box or the body failed its authentication tag.
    Tampered,
    /// Not an object, no viewing key, or an envelope that does not read.
    Malformed,
}

impl Refusal {
    pub fn code(self) -> &'static str {
        match self {
            Refusal::NoDevice => "no-device",
            Refusal::NoBox => "no-box",
            Refusal::Tampered => "tampered",
            Refusal::Malformed => "malformed",
        }
    }
}

/// What the answer was.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Answer {
    /// The plaintext object of an unmigrated vault.
    Plain(Keys),
    /// The sealed envelope, opened by this device.
    Sealed(Keys),
    /// A newer version of the answer than this build reads.
    Update,
    Refused(Refusal),
}

/// The largest integer a JavaScript number holds exactly: a height read from JSON never exceeds it.
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

fn height(v: Option<&serde_json::Value>) -> Option<u64> {
    let n = v?.as_number()?;
    if let Some(u) = n.as_u64() {
        return (u as f64 <= MAX_SAFE).then_some(u);
    }
    // `7.0` is the integer 7 to a JavaScript reader, which is what this replaces.
    let f = n.as_f64()?;
    (f >= 0.0 && f.fract() == 0.0 && f <= MAX_SAFE).then_some(f as u64)
}

fn keys_of(json: &[u8]) -> Result<Keys, Refusal> {
    let v: serde_json::Value =
        from_object(json, "viewing key answer").map_err(|_| Refusal::Malformed)?;
    let ufvk = v
        .get("ufvk")
        .and_then(|u| u.as_str())
        .filter(|u| !u.is_empty())
        .ok_or(Refusal::Malformed)?;
    Ok(Keys {
        ufvk: ufvk.to_string(),
        birthday: height(v.get("birthday")),
    })
}

/// Read the answer. `device` is what opens a sealed one; without it a sealed answer is refused, and
/// the plaintext of an unmigrated vault still reads.
pub fn read_answer(device: Option<&crate::DeviceKey>, wire: &str) -> Answer {
    #[derive(serde::Deserialize)]
    struct MaybeKind {
        kind: Option<serde_json::Value>,
    }
    let Ok(k) = from_object::<MaybeKind>(wire.as_bytes(), "viewing key answer") else {
        return Answer::Refused(Refusal::Malformed);
    };
    // Only a string kind names a version; any other kind, or none, is the plaintext shape.
    let kind = k.kind.as_ref().and_then(|k| k.as_str()).unwrap_or("");
    if is_newer_of(kind, Family::UfvkAnswer) {
        return Answer::Update;
    }
    match parse_kind(kind) {
        Kind::Known {
            family: Family::UfvkAnswer,
            ..
        } => {
            let Some(device) = device else {
                return Answer::Refused(Refusal::NoDevice);
            };
            match crate::envelope::open_envelope(device, UFVK_V1, wire) {
                Ok(plain) => keys_of(&plain).map_or_else(Answer::Refused, Answer::Sealed),
                Err(m) if m == ERR_NO_BOX => Answer::Refused(Refusal::NoBox),
                Err(m) if m == crate::ERR_OPEN_TAMPERED || m == crate::ERR_OPEN_BODY_TAMPERED => {
                    Answer::Refused(Refusal::Tampered)
                }
                Err(_) => Answer::Refused(Refusal::Malformed),
            }
        }
        _ => keys_of(wire.as_bytes()).map_or_else(Answer::Refused, Answer::Plain),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DeviceKey;

    // Hand-written wire: the answer's literal shape, never built by the writer.
    const PLAIN: &str = r#"{"ufvk":"uview1abc","birthday":3400000}"#;

    fn device() -> DeviceKey {
        DeviceKey::from_secret_bytes(&[7; 32])
    }
    fn sealed(kind: &str, plain: &str, to: &DeviceKey) -> String {
        let pk = to.public_bytes().to_vec();
        let e = crate::envelope::seal_to_devices(
            kind,
            plain.as_bytes(),
            &[crate::hex::encode_lower(&pk)],
        )
        .unwrap()
        .unwrap();
        serde_json::to_string(&e).unwrap()
    }
    fn keys(u: &str, b: Option<u64>) -> Keys {
        Keys {
            ufvk: u.into(),
            birthday: b,
        }
    }

    #[test]
    fn a_newer_kind_is_update_never_absent() {
        let wire = r#"{"kind":"konclave-ufvk-sealed-v2","body":"zz","boxes":{}}"#;
        assert_eq!(read_answer(Some(&device()), wire), Answer::Update);
        assert_eq!(
            read_answer(None, wire),
            Answer::Update,
            "decided from the clear kind"
        );
        // Not even an envelope: the kind alone decides.
        assert_eq!(
            read_answer(None, r#"{"kind":"konclave-ufvk-sealed-v9"}"#),
            Answer::Update
        );
    }

    #[test]
    fn a_newer_kind_with_a_plaintext_key_is_update_never_plain() {
        let d = device();
        for wire in [
            r#"{"kind":"konclave-ufvk-sealed-v2","ufvk":"x"}"#,
            r#"{"kind":"konclave-ufvk-sealed-v2","ufvk":"x","birthday":1}"#,
        ] {
            assert_eq!(read_answer(Some(&d), wire), Answer::Update, "{wire}");
            assert_eq!(read_answer(None, wire), Answer::Update, "{wire}");
        }
    }

    #[test]
    fn a_sealed_kind_never_falls_back_to_a_plaintext_key_at_the_top() {
        let d = device();
        // A sealed kind with no boxes, and a key in the clear beside it.
        let bare = r#"{"kind":"konclave-ufvk-sealed","body":"aa","ufvk":"x"}"#;
        assert_eq!(read_answer(None, bare), Answer::Refused(Refusal::NoDevice));
        assert_eq!(
            read_answer(Some(&d), bare),
            Answer::Refused(Refusal::Malformed)
        );
        // A real envelope with a key added in the clear: no device, another device, a tampered body.
        let mut v: serde_json::Value = serde_json::from_str(&sealed(UFVK_V1, PLAIN, &d)).unwrap();
        v["ufvk"] = "x".into();
        let wire = v.to_string();
        assert_eq!(read_answer(None, &wire), Answer::Refused(Refusal::NoDevice));
        let other = DeviceKey::from_secret_bytes(&[8; 32]);
        assert_eq!(
            read_answer(Some(&other), &wire),
            Answer::Refused(Refusal::NoBox)
        );
        let body = v["body"].as_str().unwrap().to_string();
        let flipped = if body.ends_with('0') { '1' } else { '0' };
        v["body"] = format!("{}{flipped}", &body[..body.len() - 1]).into();
        assert_eq!(
            read_answer(Some(&d), &v.to_string()),
            Answer::Refused(Refusal::Tampered)
        );
        // And the real one still opens to the SEALED keys, not the clear ones.
        let mut ok: serde_json::Value = serde_json::from_str(&sealed(UFVK_V1, PLAIN, &d)).unwrap();
        ok["ufvk"] = "x".into();
        assert_eq!(
            read_answer(Some(&d), &ok.to_string()),
            Answer::Sealed(keys("uview1abc", Some(3_400_000)))
        );
    }

    #[test]
    fn near_misses_of_the_kind_are_not_update() {
        for k in [
            "konclave-ufvk-sealed-v1",
            "konclave-ufvk-sealed-v02",
            "konclave-ufvk-sealed-v",
            "net-sign-request-v3",
        ] {
            let wire = format!(r#"{{"kind":"{k}","ufvk":"u"}}"#);
            assert_ne!(read_answer(None, &wire), Answer::Update, "{k}");
        }
    }

    #[test]
    fn the_plaintext_of_an_unmigrated_vault_still_reads() {
        assert_eq!(
            read_answer(None, PLAIN),
            Answer::Plain(keys("uview1abc", Some(3_400_000)))
        );
        assert_eq!(
            read_answer(Some(&device()), PLAIN),
            Answer::Plain(keys("uview1abc", Some(3_400_000)))
        );
        // A kind of another family, as the browser reader let through, is still plaintext.
        assert_eq!(
            read_answer(None, r#"{"kind":"something-else","ufvk":"u"}"#),
            Answer::Plain(keys("u", None))
        );
    }

    #[test]
    fn a_sealed_answer_with_no_device_is_refused() {
        let wire = sealed(UFVK_V1, PLAIN, &device());
        assert_eq!(read_answer(None, &wire), Answer::Refused(Refusal::NoDevice));
    }

    #[test]
    fn a_birthday_that_is_not_a_height_is_dropped() {
        for b in ["-1", "1.5", "\"7\"", "null", "true", "9007199254740993"] {
            let wire = format!(r#"{{"ufvk":"k","birthday":{b}}}"#);
            assert_eq!(
                read_answer(None, &wire),
                Answer::Plain(keys("k", None)),
                "{b}"
            );
        }
        assert_eq!(
            read_answer(None, r#"{"ufvk":"k","birthday":0}"#),
            Answer::Plain(keys("k", Some(0)))
        );
        assert_eq!(
            read_answer(None, r#"{"ufvk":"k","birthday":7.0}"#),
            Answer::Plain(keys("k", Some(7)))
        );
        assert_eq!(
            read_answer(None, r#"{"ufvk":"k"}"#),
            Answer::Plain(keys("k", None))
        );
    }

    #[test]
    fn a_sealed_v1_answer_opens_to_the_same_keys() {
        let d = device();
        let wire = sealed(UFVK_V1, PLAIN, &d);
        assert_eq!(
            read_answer(Some(&d), &wire),
            Answer::Sealed(keys("uview1abc", Some(3_400_000)))
        );
        // The birthday rule holds inside the envelope too.
        let wire = sealed(UFVK_V1, r#"{"ufvk":"k","birthday":-3}"#, &d);
        assert_eq!(
            read_answer(Some(&d), &wire),
            Answer::Sealed(keys("k", None))
        );
    }

    #[test]
    fn the_frozen_v1_envelope_is_routed_to_the_envelope_reader() {
        // `tests/fixtures/envelope_v1.json` (device secret [1; 32]) holds plaintext that is not a
        // viewing key, so it opens and is then refused as malformed; another device has no box.
        let wire = include_str!("../tests/fixtures/envelope_v1.json");
        let a = DeviceKey::from_secret_bytes(&[1; 32]);
        assert_eq!(
            read_answer(Some(&a), wire),
            Answer::Refused(Refusal::Malformed)
        );
        let b = DeviceKey::from_secret_bytes(&[2; 32]);
        assert_eq!(read_answer(Some(&b), wire), Answer::Refused(Refusal::NoBox));
    }

    #[test]
    fn refusals_carry_their_category() {
        let (d, other) = (device(), DeviceKey::from_secret_bytes(&[8; 32]));
        let wire = sealed(UFVK_V1, PLAIN, &d);
        assert_eq!(
            read_answer(Some(&other), &wire),
            Answer::Refused(Refusal::NoBox)
        );
        let mut v: serde_json::Value = serde_json::from_str(&wire).unwrap();
        let body = v["body"].as_str().unwrap().to_string();
        let flipped = if body.ends_with('0') { '1' } else { '0' };
        v["body"] = format!("{}{flipped}", &body[..body.len() - 1]).into();
        assert_eq!(
            read_answer(Some(&d), &v.to_string()),
            Answer::Refused(Refusal::Tampered)
        );
        // An envelope with no `boxes`, a body that is not JSON, and a body with no key.
        assert_eq!(
            read_answer(Some(&d), r#"{"kind":"konclave-ufvk-sealed","body":"aa"}"#),
            Answer::Refused(Refusal::Malformed)
        );
        assert_eq!(
            read_answer(Some(&d), &sealed(UFVK_V1, "not json", &d)),
            Answer::Refused(Refusal::Malformed)
        );
        assert_eq!(
            read_answer(Some(&d), &sealed(UFVK_V1, r#"{"birthday":1}"#, &d)),
            Answer::Refused(Refusal::Malformed)
        );
    }

    #[test]
    fn what_is_not_an_answer_is_malformed() {
        for w in [
            "",
            "null",
            "[]",
            "7",
            r#""x""#,
            "{}",
            r#"{"ufvk":""}"#,
            r#"{"ufvk":5}"#,
            r#"["ufvk"]"#,
        ] {
            assert_eq!(
                read_answer(None, w),
                Answer::Refused(Refusal::Malformed),
                "{w:?}"
            );
        }
    }

    #[test]
    fn the_codes_are_fixed() {
        assert_eq!(
            [
                Refusal::NoDevice,
                Refusal::NoBox,
                Refusal::Tampered,
                Refusal::Malformed
            ]
            .map(Refusal::code),
            ["no-device", "no-box", "tampered", "malformed"]
        );
    }
}
