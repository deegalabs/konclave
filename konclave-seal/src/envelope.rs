//! Opening the v1 hybrid envelope (#481) on the device, as ONE implementation.
//!
//! The writer is [`seal_to_devices`] here too, and the orchestrator re-exports it (#642):
//! `{"kind": k, "body": hex(seal_body(key, plaintext)), "boxes": {device pub hex: hex(box)}}`,
//! each box made by `seal_key_box`. Two messages use it: the v1 signing request
//! (`net-sign-request-sealed`, read by `sign_request::read`) and the sealed viewing key
//! (`konclave-ufvk-sealed`). Both are opened here, so the device has one reader of the shape.
//!
//! Lenient where the browser reader it replaces was lenient (fields beyond the three are ignored,
//! box keys are looked up by this device's lower-case public key), strict where it opens.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Decode `json` as `T` only when it is a JSON object, as the browser readers required. serde
/// reads a struct from an array too, in field order, which would take a shape they refused.
pub(crate) fn from_object<T: DeserializeOwned>(json: &[u8], what: &str) -> Result<T, String> {
    let v: serde_json::Value = serde_json::from_slice(json).map_err(|e| format!("{what}: {e}"))?;
    if !v.is_object() {
        return Err(format!("{what}: not a JSON object"));
    }
    serde_json::from_value(v).map_err(|e| format!("{what}: {e}"))
}

/// The clear `kind` of a JSON object and nothing else, so a reader decides on it before it reads
/// the rest of a body that a newer version may have changed.
#[derive(Deserialize)]
pub(crate) struct KindOnly {
    pub(crate) kind: String,
}

#[derive(Deserialize)]
struct Envelope {
    body: String,
    boxes: BTreeMap<String, String>,
}

/// A body encrypted once, plus one small sealed box of the body key per recipient device.
///
/// `kind` is carried so a reader can tell an envelope from the plaintext it replaced without
/// guessing, which is what makes the compat path (below) safe to keep.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SealedEnvelope {
    pub kind: String,
    /// Hex of the body, encrypted under a random key with `crate::seal_body`.
    pub body: String,
    /// device pubkey (hex) -> hex of that device's sealed copy of the body key.
    pub boxes: BTreeMap<String, String>,
}

/// Seal `plaintext` to every device in `device_pubs`.
///
/// Returns `Ok(None)` when there are no devices - the caller decides what that means. For the
/// signing request it means the plaintext compat path (a device on an older build still has to
/// receive something it understands); for the viewing key it means the vault has not migrated yet.
/// Making it an explicit `None` rather than an empty envelope stops a caller from confusing "sealed
/// to nobody" with "sealed", which would serve an unopenable blob and look like it worked.
pub fn seal_to_devices(
    kind: &str,
    plaintext: &[u8],
    device_pubs: &[String],
) -> Result<Option<SealedEnvelope>, String> {
    if device_pubs.is_empty() {
        return Ok(None);
    }
    let key = crate::random_key();
    let body = crate::hex::encode_lower(&crate::seal_body(&key, plaintext));
    let mut boxes = BTreeMap::new();
    for ph in device_pubs {
        let pk: [u8; 32] = crate::hex::decode(ph)
            .ok_or("device pubkey: not hex")?
            .try_into()
            .map_err(|_| "device pubkey must be 32 bytes".to_string())?;
        // The box rule (AAD = the recipient's own pubkey) lives in konclave-seal, once.
        let sealed_key = crate::seal_key_box(&pk, &key).map_err(|e| format!("seal: {e}"))?;
        // Filed under the one spelling of the key a device looks itself up by (lower case), however
        // the registry spelled it.
        boxes.insert(
            crate::hex::encode_lower(&pk),
            crate::hex::encode_lower(&sealed_key),
        );
    }
    Ok(Some(SealedEnvelope {
        kind: kind.to_string(),
        body,
        boxes,
    }))
}

/// The fixed text of "this envelope has no box for this device" (compared in full by classifiers).
pub(crate) const ERR_NO_BOX: &str = "envelope: no box for this device";

/// Open the envelope of `kind` addressed to `device` and return its plaintext.
///
/// What it proves is that the box was sealed to this device's public key, which anyone can do: it
/// says nothing about who sealed it. The caller judges the plaintext as it would an unsealed one.
pub fn open_envelope(device: &crate::DeviceKey, kind: &str, wire: &str) -> Result<Vec<u8>, String> {
    // The clear kind is read alone and decides first, so a newer version may change the rest.
    let k: KindOnly = from_object(wire.as_bytes(), "envelope")?;
    if k.kind != kind {
        if let crate::formats::Kind::Known { family, .. } = crate::formats::parse_kind(kind) {
            if crate::formats::is_newer_of(&k.kind, family) {
                return Err(crate::formats::UnsupportedFormat::TEXT.to_string());
            }
        }
        return Err(format!("envelope: kind {:?} is not {kind}", k.kind));
    }
    let e: Envelope = from_object(wire.as_bytes(), "envelope")?;
    let mine = crate::hex::encode_lower(&device.public_bytes());
    let bx = e.boxes.get(&mine).ok_or(ERR_NO_BOX)?;
    let bx = crate::hex::decode(bx).ok_or("envelope: box is not hex")?;
    let body = crate::hex::decode(&e.body).ok_or("envelope: body is not hex")?;
    let key = crate::open_key_box(device, &bx)?;
    crate::open_body(&key, &body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DeviceKey;

    fn hx(b: &[u8]) -> String {
        crate::hex::encode_lower(b)
    }

    /// An independent copy of the writer's shape, built from the seal primitives, so the reader
    /// tests do not depend on `seal_to_devices`.
    fn seal(kind: &str, plain: &[u8], to: &[&DeviceKey]) -> String {
        let key = crate::random_key();
        let boxes: BTreeMap<String, String> = to
            .iter()
            .map(|d| {
                let pk = d.public_bytes();
                (hx(&pk), hx(&crate::seal_key_box(&pk, &key).unwrap()))
            })
            .collect();
        serde_json::json!({ "kind": kind, "body": hx(&crate::seal_body(&key, plain)), "boxes": boxes })
            .to_string()
    }

    #[test]
    fn every_named_device_opens_the_same_plaintext() {
        let (a, b) = (
            DeviceKey::from_secret_bytes(&[1; 32]),
            DeviceKey::from_secret_bytes(&[2; 32]),
        );
        let w = seal("k", b"hello", &[&a, &b]);
        assert_eq!(open_envelope(&a, "k", &w).unwrap(), b"hello");
        assert_eq!(open_envelope(&b, "k", &w).unwrap(), b"hello");
    }

    #[test]
    fn it_refuses_another_kind_another_device_and_a_lifted_box() {
        let (a, b) = (
            DeviceKey::from_secret_bytes(&[1; 32]),
            DeviceKey::from_secret_bytes(&[2; 32]),
        );
        let w = seal("k", b"hello", &[&a]);
        assert!(open_envelope(&a, "other", &w).is_err(), "kind");
        assert!(open_envelope(&b, "k", &w).is_err(), "no box for b");
        // a's box filed under b's key: the AAD is the recipient's own key, so b cannot open it.
        let mut v: serde_json::Value = serde_json::from_str(&w).unwrap();
        let abox = v["boxes"][hx(&a.public_bytes())].clone();
        v["boxes"] = serde_json::json!({ hx(&b.public_bytes()): abox });
        assert!(
            open_envelope(&b, "k", &v.to_string()).is_err(),
            "lifted box"
        );
    }

    #[test]
    fn a_newer_envelope_kind_is_unsupported_format_before_any_key_is_touched() {
        use crate::formats::{UnsupportedFormat, SIGN_REQUEST_V1, UFVK_V1};
        let a = DeviceKey::from_secret_bytes(&[1; 32]);
        // No box and a body that is not hex: only the clear kind can decide this.
        let w = r#"{"kind":"net-sign-request-v3","body":"zz","boxes":{}}"#;
        assert_eq!(
            open_envelope(&a, SIGN_REQUEST_V1, w).unwrap_err(),
            UnsupportedFormat::TEXT
        );
        let u = r#"{"kind":"konclave-ufvk-sealed-v2","body":"zz","boxes":{}}"#;
        assert_eq!(
            open_envelope(&a, UFVK_V1, u).unwrap_err(),
            UnsupportedFormat::TEXT
        );
        // Another family's newer kind, and a near-miss, stay plain kind mismatches.
        for (k, w) in [
            (SIGN_REQUEST_V1, u),
            (
                UFVK_V1,
                r#"{"kind":"konclave-ufvk-sealed-v1","body":"zz","boxes":{}}"#,
            ),
        ] {
            assert_ne!(
                open_envelope(&a, k, w).unwrap_err(),
                UnsupportedFormat::TEXT
            );
        }
        // A sealed v1 envelope still opens.
        let ok = seal(SIGN_REQUEST_V1, b"hi", &[&a]);
        assert_eq!(open_envelope(&a, SIGN_REQUEST_V1, &ok).unwrap(), b"hi");
    }

    #[test]
    fn a_newer_envelope_kind_is_decided_before_the_body_or_boxes_are_read() {
        use crate::formats::{UnsupportedFormat, UFVK_V1};
        let a = DeviceKey::from_secret_bytes(&[1; 32]);
        for w in [
            r#"{"kind":"konclave-ufvk-sealed-v2"}"#,
            r#"{"kind":"konclave-ufvk-sealed-v2","body":"zz","boxes":{"a":{"kem":1}}}"#,
            r#"{"kind":"konclave-ufvk-sealed-v2","body":7,"boxes":[]}"#,
        ] {
            assert_eq!(
                open_envelope(&a, UFVK_V1, w).unwrap_err(),
                UnsupportedFormat::TEXT,
                "{w}"
            );
        }
        // A wrong kind of the same family that is not newer keeps today's error.
        let e = open_envelope(&a, UFVK_V1, r#"{"kind":"konclave-ufvk-sealed-v1"}"#).unwrap_err();
        assert_ne!(e, UnsupportedFormat::TEXT);
    }

    #[test]
    fn it_refuses_a_tampered_body_and_non_hex() {
        let a = DeviceKey::from_secret_bytes(&[1; 32]);
        let w = seal("k", b"hello", &[&a]);
        let mut v: serde_json::Value = serde_json::from_str(&w).unwrap();
        let mut body = crate::hex::decode(v["body"].as_str().unwrap()).unwrap();
        let last = body.len() - 1;
        body[last] ^= 1;
        v["body"] = hx(&body).into();
        assert!(
            open_envelope(&a, "k", &v.to_string()).is_err(),
            "tampered body"
        );
        v["body"] = "zz".into();
        assert!(
            open_envelope(&a, "k", &v.to_string()).is_err(),
            "body not hex"
        );
        assert!(open_envelope(&a, "k", "not json").is_err());
    }

    #[test]
    fn extra_fields_are_ignored_as_the_browser_reader_ignored_them() {
        let a = DeviceKey::from_secret_bytes(&[1; 32]);
        let mut v: serde_json::Value = serde_json::from_str(&seal("k", b"x", &[&a])).unwrap();
        v["extra"] = 1.into();
        assert_eq!(open_envelope(&a, "k", &v.to_string()).unwrap(), b"x");
    }

    #[test]
    fn an_envelope_written_as_a_json_array_is_refused() {
        // serde reads a struct from an array in field order; the browser reader took only objects.
        let a = DeviceKey::from_secret_bytes(&[1; 32]);
        let v: serde_json::Value = serde_json::from_str(&seal("k", b"x", &[&a])).unwrap();
        let arr = serde_json::json!([v["kind"], v["body"], v["boxes"]]).to_string();
        assert!(open_envelope(&a, "k", &arr).is_err());
    }

    fn hexdec(s: &str, what: &str) -> Result<Vec<u8>, String> {
        crate::hex::decode(s).ok_or_else(|| format!("{what}: not hex"))
    }

    /// Fixed bytes, written once by the writer before it moved here (device secret `[1; 32]`,
    /// plaintext `fixture plaintext v1`) and never regenerated: the writer's output of today's
    /// wire. A reader that stops opening today's wire fails it; the writer's side is held by
    /// `the_written_wire_has_the_v1_structure`.
    #[test]
    fn a_fixed_v1_envelope_opens() {
        let fixture = include_str!("../tests/fixtures/envelope_v1.json");
        let a = DeviceKey::from_secret_bytes(&[1; 32]);
        assert_eq!(
            open_envelope(&a, crate::formats::UFVK_V1, fixture).unwrap(),
            b"fixture plaintext v1"
        );
        assert!(open_envelope(
            &DeviceKey::from_secret_bytes(&[2; 32]),
            crate::formats::UFVK_V1,
            fixture
        )
        .is_err());
    }

    /// Sealing draws a fresh key and nonce from the OS RNG, so the bytes cannot be fixed; the wire
    /// is held by its structure: exactly three fields, kind as given, lower-case hex body of
    /// nonce(24) + plaintext + tag(16), one box per device under its lower-case key.
    #[test]
    fn the_written_wire_has_the_v1_structure() {
        let (_k, p) = dev();
        let env = seal_to_devices(crate::formats::UFVK_V1, b"abc", std::slice::from_ref(&p))
            .unwrap()
            .unwrap();
        let v: serde_json::Value = serde_json::to_value(&env).unwrap();
        let mut keys: Vec<&String> = v.as_object().unwrap().keys().collect();
        keys.sort();
        assert_eq!(keys, ["body", "boxes", "kind"]);
        assert_eq!(v["kind"], crate::formats::UFVK_V1);
        let body = v["body"].as_str().unwrap();
        assert_eq!(body.len(), 2 * (24 + 3 + 16));
        assert!(body
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)));
        assert_eq!(
            v["boxes"].as_object().unwrap().keys().collect::<Vec<_>>(),
            [&p]
        );
    }

    /// The body key of a written envelope, as the device `d` recovers it from its own box.
    fn body_key_of(env: &SealedEnvelope, d: &DeviceKey) -> [u8; 32] {
        let bx = crate::hex::decode(&env.boxes[&hx(&d.public_bytes())]).unwrap();
        crate::open_key_box(d, &bx).unwrap()
    }

    /// A fixed body key would still give different bodies (the nonce is random), so the keys
    /// themselves are compared, as each device recovers them.
    #[test]
    fn each_sealing_draws_a_fresh_body_key() {
        let (a, pa) = dev();
        let one = seal_to_devices("k", b"same", std::slice::from_ref(&pa))
            .unwrap()
            .unwrap();
        let two = seal_to_devices("k", b"same", std::slice::from_ref(&pa))
            .unwrap()
            .unwrap();
        assert_ne!(body_key_of(&one, &a), body_key_of(&two, &a));
        assert_ne!(one.body, two.body);
    }

    /// The box is `ephemeral_pub(32) || nonce || ciphertext`. Two boxes of one envelope carry the
    /// same body key, so only a fresh ephemeral per box keeps them from sharing a key stream.
    #[test]
    fn each_box_of_an_envelope_has_its_own_ephemeral_key() {
        let ((_a, pa), (_b, pb)) = (dev(), dev());
        let env = seal_to_devices("k", b"x", &[pa.clone(), pb.clone()])
            .unwrap()
            .unwrap();
        let eph = |p: &String| crate::hex::decode(&env.boxes[p]).unwrap()[..32].to_vec();
        assert_ne!(eph(&pa), eph(&pb));
    }

    fn dev() -> (DeviceKey, String) {
        let k = DeviceKey::generate();
        let p = hx(&k.public_bytes());
        (k, p)
    }

    /// The round trip, through the same primitives the browser uses.
    #[test]
    fn every_named_device_opens_it_and_gets_the_same_body() {
        let (ka, pa) = dev();
        let (kb, pb) = dev();
        let env = seal_to_devices("test-kind", b"the viewing key", &[pa.clone(), pb.clone()])
            .unwrap()
            .expect("two devices means an envelope");

        for (k, p) in [(&ka, &pa), (&kb, &pb)] {
            let mine = hexdec(&env.boxes[p], "box").unwrap();
            let body_key: [u8; 32] = crate::open(k, &mine, &hexdec(p, "pub").unwrap())
                .expect("my own box opens")
                .try_into()
                .expect("32 bytes");
            let body = crate::open_body(&body_key, &hexdec(&env.body, "body").unwrap())
                .expect("and the body with it");
            assert_eq!(body, b"the viewing key");
        }
    }

    /// The property the AAD is there for. Without it a box is a portable ciphertext, and an
    /// attacker who can write the envelope could move one device's box into another's slot.
    #[test]
    fn a_box_cannot_be_replayed_into_another_devices_slot() {
        let (ka, pa) = dev();
        let (_kb, pb) = dev();
        let env = seal_to_devices("k", b"secret", &[pa.clone(), pb.clone()])
            .unwrap()
            .unwrap();
        let bs_box = hexdec(&env.boxes[&pb], "box").unwrap();
        assert!(
            crate::open(&ka, &bs_box, &hexdec(&pa, "pub").unwrap()).is_err(),
            "A's key must not open B's box, even under A's own AAD"
        );
    }

    /// One body, not one per device: this is what kept #63 under the relay's 128 KiB cap, and it is
    /// the reason the shape is hybrid rather than the obvious seal-per-recipient.
    #[test]
    fn the_body_is_encrypted_once_however_many_devices_there_are() {
        let pubs: Vec<String> = (0..6).map(|_| dev().1).collect();
        let big = vec![7u8; 40_000];
        let one = seal_to_devices("k", &big, &pubs[..1]).unwrap().unwrap();
        let six = seal_to_devices("k", &big, &pubs).unwrap().unwrap();
        assert_eq!(one.body.len(), six.body.len(), "the body does not multiply");
        assert_eq!(six.boxes.len(), 6, "only the small key boxes do");
    }

    /// `None`, never an empty envelope. A caller must be unable to confuse "sealed to nobody" with
    /// "sealed" - that mistake serves an unopenable blob and looks like success.
    #[test]
    fn no_devices_is_an_explicit_none() {
        assert_eq!(seal_to_devices("k", b"x", &[]).unwrap(), None);
    }

    #[test]
    fn a_malformed_device_pubkey_is_refused_rather_than_skipped() {
        assert!(seal_to_devices("k", b"x", &["nothex".into()]).is_err());
        assert!(
            seal_to_devices("k", b"x", &["ab".into()]).is_err(),
            "a short key is not silently padded"
        );
    }

    /// The registry is read from the volume, and a key in it is whatever was written there. One that
    /// is not ASCII is an error.
    #[test]
    fn a_device_pubkey_that_is_not_ascii_is_an_error() {
        for bad in [
            "€".repeat(32),
            "€€€€".to_string(),
            format!("ab{}", "€".repeat(21)),
            "é".repeat(32),
            "+f".repeat(32),
        ] {
            assert!(
                seal_to_devices("k", b"x", std::slice::from_ref(&bad)).is_err(),
                "{bad:?}"
            );
        }
    }

    /// One key has one spelling in the envelope: a device looks its box up by the lower-case hex of
    /// its own key, so a registry entry in capitals must still be found.
    #[test]
    fn a_box_is_filed_under_the_lower_case_spelling_of_its_key() {
        let dk = crate::DeviceKey::generate();
        let lower: String = dk
            .public_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let upper = lower.to_uppercase();
        let env = seal_to_devices("k", b"x", &[upper]).unwrap().unwrap();
        assert!(env.boxes.contains_key(&lower), "{:?}", env.boxes.keys());
        assert_eq!(env.boxes.len(), 1);
    }
}
