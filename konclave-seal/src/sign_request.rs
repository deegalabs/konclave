//! SignRequest v2 (#821): one encoding of the request a quorum signs, read by the coordinator and
//! by the device.
//!
//! Plaintext, all integers big-endian:
//! `domain(25) | sighash(32) | flag(1) | [content hash(32), only when flag = 1] | pczt_len(u32) | pczt`.
//! There is no kind byte (the wire `kind` string discriminates) and no spends (a device reads them
//! from the PCZT). The content flag is explicit: 0 means no content, 1 means a content hash follows.
//!
//! Sealed form, always: `{"kind":"net-sign-request-v2","body":b64(seal_body(plaintext)),
//! "boxes":{device pub hex: b64(seal(pub, body key, aad = pub))}}`. Unsealed v2 does not exist.

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const KIND: &str = "net-sign-request-v2";
/// Largest PCZT a v2 request carries: 20 actions at the model's 4,506 bytes each is 90,120. The
/// whole sealed request must fit one relay message (`konclave-http` RELAY_MAX_DATA = 131,072; not a
/// dependency, cited). 92,160 bytes becomes about 122.9 KiB in base64, leaving room for the boxes.
pub const MAX_PCZT: usize = 92_160;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignRequestV2 {
    pub sighash: [u8; 32],
    pub content: Option<[u8; 32]>,
    pub pczt: Vec<u8>,
}

/// Bytes before the optional content hash: domain, sighash, flag.
const HEAD: usize = crate::domains::SIGN_REQUEST_V2.len() + 32 + 1;

pub fn encode(r: &SignRequestV2) -> Vec<u8> {
    let mut o = Vec::with_capacity(HEAD + 36 + r.pczt.len());
    o.extend_from_slice(crate::domains::SIGN_REQUEST_V2);
    o.extend_from_slice(&r.sighash);
    match &r.content {
        Some(c) => {
            o.push(1);
            o.extend_from_slice(c);
        }
        None => o.push(0),
    }
    o.extend_from_slice(&(r.pczt.len() as u32).to_be_bytes());
    o.extend_from_slice(&r.pczt);
    o
}

pub fn decode(b: &[u8]) -> Result<SignRequestV2, String> {
    let dom = crate::domains::SIGN_REQUEST_V2;
    if b.len() < HEAD || &b[..dom.len()] != dom {
        return Err("sign request: wrong domain or truncated".into());
    }
    let mut sighash = [0u8; 32];
    sighash.copy_from_slice(&b[dom.len()..dom.len() + 32]);
    let mut at = HEAD;
    let content = match b[HEAD - 1] {
        0 => None,
        1 => {
            let c: [u8; 32] = b
                .get(at..at + 32)
                .ok_or("sign request: truncated content hash")?
                .try_into()
                .unwrap();
            at += 32;
            Some(c)
        }
        f => return Err(format!("sign request: content flag {f} is not 0 or 1")),
    };
    let len = u32::from_be_bytes(
        b.get(at..at + 4)
            .ok_or("sign request: truncated PCZT length")?
            .try_into()
            .unwrap(),
    ) as usize;
    at += 4;
    if len == 0 {
        return Err("sign request: empty PCZT".into());
    }
    if len > MAX_PCZT {
        return Err(format!("sign request: PCZT too large ({len} > {MAX_PCZT})"));
    }
    if b.len() - at != len {
        return Err(format!(
            "sign request: PCZT length {len} disagrees with the {} bytes present",
            b.len() - at
        ));
    }
    Ok(SignRequestV2 {
        sighash,
        content,
        pczt: b[at..].to_vec(),
    })
}

#[derive(Serialize)]
struct WireOut<'a> {
    kind: &'a str,
    body: String,
    boxes: BTreeMap<String, String>,
}

/// Boxes read in order, so a repeated key is seen instead of silently overwritten.
struct Boxes(Vec<(String, String)>);

impl<'de> Deserialize<'de> for Boxes {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = Boxes;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a map of device key to box")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut m: A) -> Result<Boxes, A::Error> {
                let mut v: Vec<(String, String)> = Vec::new();
                while let Some((k, x)) = m.next_entry::<String, String>()? {
                    if v.iter().any(|(e, _)| *e == k) {
                        return Err(serde::de::Error::custom(format!("duplicate box key {k}")));
                    }
                    v.push((k, x));
                }
                Ok(Boxes(v))
            }
        }
        d.deserialize_map(V)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireIn {
    kind: String,
    body: String,
    boxes: Boxes,
}

fn b64(b: &[u8]) -> String {
    B64.encode(b)
}

fn unb64(s: &str, what: &str) -> Result<Vec<u8>, String> {
    B64.decode(s)
        .map_err(|_| format!("sign request: {what} is not base64"))
}

/// Seal to every device: the body once under a random key, the key boxed per device with the
/// device's own public key as AAD (the same rule as the coordinator's `seal_to_devices`).
pub fn seal_v2(r: &SignRequestV2, device_pubs: &[[u8; 32]]) -> Result<String, String> {
    if device_pubs.is_empty() {
        return Err("sign request: no devices to seal to".into());
    }
    let key = crate::random_key();
    let body = b64(&crate::seal_body(&key, &encode(r)));
    let mut boxes = BTreeMap::new();
    for pk in device_pubs {
        let sealed = crate::seal(pk, &key, pk)?;
        boxes.insert(crate::hex::encode_lower(pk), b64(&sealed));
    }
    serde_json::to_string(&WireOut {
        kind: KIND,
        body,
        boxes,
    })
    .map_err(|e| e.to_string())
}

pub fn open_v2(device: &crate::DeviceKey, wire: &str) -> Result<SignRequestV2, String> {
    let w: WireIn = serde_json::from_str(wire).map_err(|e| format!("sign request: {e}"))?;
    if w.kind != KIND {
        return Err(format!("sign request: kind {:?} is not {KIND}", w.kind));
    }
    for (k, _) in &w.boxes.0 {
        let ok = k.len() == 64 && k.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'));
        if !ok {
            return Err(format!("sign request: ill-formed box key {k:?}"));
        }
    }
    let mine = device.public_bytes();
    let mine_hex = crate::hex::encode_lower(&mine);
    let bx = w
        .boxes
        .0
        .iter()
        .find(|(k, _)| *k == mine_hex)
        .ok_or("sign request: no box for this device")?;
    let key: [u8; 32] = crate::open(device, &unb64(&bx.1, "box")?, &mine)?
        .try_into()
        .map_err(|_| "sign request: body key is not 32 bytes".to_string())?;
    decode(&crate::open_body(&key, &unb64(&w.body, "body")?)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DeviceKey;

    const DOM: &[u8] = b"konclave-sign-request-v2\0";

    // Hand-written fixtures: assembled from literal pieces, never by `encode`.
    fn fx_plain() -> Vec<u8> {
        [DOM, &[0x11; 32], &[0], &[0, 0, 0, 3], &[0xaa, 0xbb, 0xcc]].concat()
    }
    fn fx_content() -> Vec<u8> {
        [
            DOM,
            &[0x11; 32],
            &[1],
            &[0x22; 32],
            &[0, 0, 0, 4],
            &[1, 2, 3, 4],
        ]
        .concat()
    }
    fn req_plain() -> SignRequestV2 {
        SignRequestV2 {
            sighash: [0x11; 32],
            content: None,
            pczt: vec![0xaa, 0xbb, 0xcc],
        }
    }
    fn req_content() -> SignRequestV2 {
        SignRequestV2 {
            sighash: [0x11; 32],
            content: Some([0x22; 32]),
            pczt: vec![1, 2, 3, 4],
        }
    }

    #[test]
    fn fixtures_pin_the_bytes() {
        assert_eq!(fx_plain().len(), 25 + 32 + 1 + 4 + 3);
        assert_eq!(encode(&req_plain()), fx_plain());
        assert_eq!(encode(&req_content()), fx_content());
        assert_eq!(decode(&fx_plain()).unwrap(), req_plain());
        assert_eq!(decode(&fx_content()).unwrap(), req_content());
    }

    #[test]
    fn decode_refuses_what_is_not_exactly_a_request() {
        let mut bad_dom = fx_plain();
        bad_dom[0] ^= 1;
        assert!(decode(&bad_dom).unwrap_err().contains("domain"));
        let mut bad_flag = fx_plain();
        bad_flag[57] = 2;
        assert!(decode(&bad_flag).unwrap_err().contains("flag"));
        for cut in [0, 10, 25, 56, 57, 60, 61, 63] {
            assert!(decode(&fx_plain()[..cut]).is_err(), "cut at {cut}");
        }
        assert!(
            decode(&fx_content()[..80]).is_err(),
            "truncated content hash"
        );
        let mut long = fx_plain();
        long.push(0);
        assert!(decode(&long).unwrap_err().contains("length"));
        let mut short = fx_plain();
        short[61] = 4; // claims 4 PCZT bytes, 3 are present
        assert!(decode(&short).unwrap_err().contains("length"));
        let empty = [DOM, &[0x11; 32], &[0], &[0, 0, 0, 0]].concat();
        assert!(decode(&empty).unwrap_err().contains("empty"));
        let huge = [
            DOM,
            &[0x11; 32],
            &[0],
            &((MAX_PCZT as u32 + 1).to_be_bytes()),
        ]
        .concat();
        assert!(decode(&huge).unwrap_err().contains("too large"));
        let at_max = SignRequestV2 {
            sighash: [1; 32],
            content: None,
            pczt: vec![7; MAX_PCZT],
        };
        assert_eq!(decode(&encode(&at_max)).unwrap(), at_max);
        let over = SignRequestV2 {
            pczt: vec![7; MAX_PCZT + 1],
            ..at_max
        };
        assert!(decode(&encode(&over)).unwrap_err().contains("too large"));
    }

    fn devices(n: usize) -> (Vec<DeviceKey>, Vec<[u8; 32]>) {
        let ks: Vec<DeviceKey> = (0..n).map(|_| DeviceKey::generate()).collect();
        let ps = ks.iter().map(|k| k.public_bytes()).collect();
        (ks, ps)
    }

    #[test]
    fn sealed_round_trip_each_device_opens_its_own_box() {
        let (ks, ps) = devices(3);
        for r in [req_plain(), req_content()] {
            let wire = seal_v2(&r, &ps).unwrap();
            assert!(wire.contains("net-sign-request-v2"));
            for k in &ks {
                assert_eq!(open_v2(k, &wire).unwrap(), r);
            }
        }
    }

    #[test]
    fn sealing_to_nobody_or_a_bad_key_is_refused() {
        assert!(seal_v2(&req_plain(), &[]).is_err());
        assert!(seal_v2(&req_plain(), &[[0u8; 32]]).is_err());
    }

    #[test]
    fn a_device_without_a_box_a_tampered_body_and_a_tampered_box_are_refused() {
        let (ks, ps) = devices(2);
        let outsider = DeviceKey::generate();
        let wire = seal_v2(&req_content(), &ps).unwrap();
        assert!(open_v2(&outsider, &wire).unwrap_err().contains("box"));

        let mut v: serde_json::Value = serde_json::from_str(&wire).unwrap();
        let flip = |s: &str| {
            let mut b = base64_dec(s);
            let last = b.len() - 1;
            b[last] ^= 1;
            base64_enc(&b)
        };
        let mut t = v.clone();
        t["body"] = flip(v["body"].as_str().unwrap()).into();
        assert!(open_v2(&ks[0], &t.to_string()).is_err());
        let mine = crate::hex::encode_lower(&ps[0]);
        let mut t = v.clone();
        t["boxes"][&mine] = flip(v["boxes"][&mine].as_str().unwrap()).into();
        assert!(open_v2(&ks[0], &t.to_string()).is_err());
        // A box lifted into another device's slot does not open (its AAD is the slot's key).
        let other = crate::hex::encode_lower(&ps[1]);
        let mut t = v.clone();
        t["boxes"][&other] = v["boxes"][&mine].clone();
        assert!(open_v2(&ks[1], &t.to_string()).is_err());
        v["kind"] = "net-sign-request".into();
        assert!(open_v2(&ks[0], &v.to_string())
            .unwrap_err()
            .contains("kind"));
    }

    fn base64_enc(b: &[u8]) -> String {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.encode(b)
    }
    fn base64_dec(s: &str) -> Vec<u8> {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.decode(s).unwrap()
    }

    #[test]
    fn the_wire_refuses_unknown_missing_duplicate_and_ill_formed_parts() {
        let (ks, ps) = devices(1);
        let wire = seal_v2(&req_plain(), &ps).unwrap();
        let v: serde_json::Value = serde_json::from_str(&wire).unwrap();
        let k = crate::hex::encode_lower(&ps[0]);
        let (body, bx) = (
            v["body"].as_str().unwrap(),
            v["boxes"][&k].as_str().unwrap(),
        );
        let ok = |boxes: String| format!(r#"{{"kind":"{KIND}","body":"{body}","boxes":{boxes}}}"#);
        assert_eq!(
            open_v2(&ks[0], &ok(format!(r#"{{"{k}":"{bx}"}}"#))).unwrap(),
            req_plain()
        );
        assert!(open_v2(
            &ks[0],
            &format!(r#"{{"kind":"{KIND}","body":"{body}","boxes":{{}},"x":1}}"#)
        )
        .is_err());
        assert!(open_v2(&ks[0], &format!(r#"{{"kind":"{KIND}","body":"{body}"}}"#)).is_err());
        assert!(
            open_v2(&ks[0], &ok(format!(r#"{{"{k}":"{bx}","{k}":"{bx}"}}"#)))
                .unwrap_err()
                .contains("duplicate")
        );
        let upper = k.to_uppercase();
        assert!(open_v2(&ks[0], &ok(format!(r#"{{"{upper}":"{bx}"}}"#))).is_err());
        assert!(open_v2(&ks[0], &ok(format!(r#"{{"abcd":"{bx}"}}"#))).is_err());
        assert!(open_v2(&ks[0], &ok(format!(r#"{{"{k}":"not base64!"}}"#))).is_err());
        assert!(open_v2(&ks[0], "not json").is_err());
    }

    /// Measures the ENCODING, not a real PCZT: the PCZT here is filler of the model's size
    /// (4,506 bytes per action, 821b builds the non-circular test from a real one).
    #[test]
    fn the_largest_modelled_request_fits_one_relay_message() {
        const RELAY_MAX_DATA: usize = 131_072;
        let size = |actions: usize, devs: usize| {
            let (_, ps) = devices(devs);
            let r = SignRequestV2 {
                sighash: [1; 32],
                content: Some([2; 32]),
                pczt: vec![9; actions * 4_506],
            };
            seal_v2(&r, &ps).unwrap().len()
        };
        let a = size(20, 26);
        assert!(a <= RELAY_MAX_DATA, "20 actions, 26 devices: {a}");
        assert!(RELAY_MAX_DATA - a >= 2_000, "margin {}", RELAY_MAX_DATA - a);
        let b = size(19, 32);
        assert!(b <= RELAY_MAX_DATA, "19 actions, 32 devices: {b}");
    }
}
