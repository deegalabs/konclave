//! Opening the v1 hybrid envelope (#481) on the device, as ONE implementation.
//!
//! The writer is `orchestrator::envelope::seal_to_devices`:
//! `{"kind": k, "body": hex(seal_body(key, plaintext)), "boxes": {device pub hex: hex(box)}}`,
//! each box made by `seal_key_box`. Two messages use it: the v1 signing request
//! (`net-sign-request-sealed`, read by `sign_request::read`) and the sealed viewing key
//! (`konclave-ufvk-sealed`). Both are opened here, so the device has one reader of the shape.
//!
//! Lenient where the browser reader it replaces was lenient (fields beyond the three are ignored,
//! box keys are looked up by this device's lower-case public key), strict where it opens.

use serde::de::DeserializeOwned;
use serde::Deserialize;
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

#[derive(Deserialize)]
struct KindOnly {
    kind: String,
}

#[derive(Deserialize)]
struct Envelope {
    body: String,
    boxes: BTreeMap<String, String>,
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

    /// The writer's shape, built from the seal primitives the orchestrator calls (its own test,
    /// `orchestrator/tests/sign_request_read_roundtrip.rs`, drives the real writer).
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
}
