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
use std::collections::{BTreeMap, BTreeSet};

pub use crate::formats::SIGN_REQUEST_V2 as KIND;
/// The largest message the relay carries: `konclave-http` RELAY_MAX_DATA (not a dependency, cited).
pub const RELAY_MAX_DATA: usize = 131_072;
/// Most devices a request is sealed to (the app creates at most 16 seats; 32 is the coordinator's cap).
pub const MAX_BOXES: usize = 32;
/// The largest PCZT whose sealed request, with a content hash and ONE device, fits RELAY_MAX_DATA.
/// Each further device's box takes 210 more bytes from the same message. Pinned from both
/// sides by `max_pczt_is_the_largest_that_fits_one_relay_message`.
pub const MAX_PCZT: usize = 97_975;

/// The published PCZT's size, modelled as a fixed part plus a part per action, in bytes (#1283).
///
/// Fitted on the PUBLISHED copy (`orchestrator::pczt::published_copy`), which leaves out the proof, the
/// binding key, each action's `rcv` and each spend's witness and viewing key. A payroll the vault's
/// own builder makes (`konclave-signer`, `propose_and_build`), each line paid to a unified address
/// with three receivers, publishes about 1,376 bytes an action. The fixed part stands for what a
/// transaction has once (its header, each bundle's anchor, value and flags). Pinned from below and
/// above on that builder's payrolls of up to 60 lines by
/// `the_size_model_bounds_a_payroll_this_builder_makes` in `konclave-signer`, on payrolls of up to
/// 120 lines built with the Orchard builder alone (in both pools) by
/// `orchestrator/tests/size_model.rs`, and from below on every committed vector by
/// `the_size_model_bounds_every_vector_in_the_repo` (`orchestrator::net_send`).
///
/// An estimate for a proposal, which has no transaction yet. It covers what the vault's own builder
/// makes for lines paid to unified addresses of up to three receivers. It is not a bound on every
/// transaction: only the measure of the sealed request, taken before it is published, is exact.
pub const PCZT_FIXED_BYTES: usize = 1_000;
pub const PCZT_BYTES_PER_ACTION: usize = 1_400;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignRequestV2 {
    pub sighash: [u8; 32],
    pub content: Option<[u8; 32]>,
    pub pczt: Vec<u8>,
}

/// Bytes before the optional content hash: domain, sighash, flag.
const HEAD: usize = crate::domains::SIGN_REQUEST_V2.len() + 32 + 1;

/// The one rule for a PCZT's length, read by `encode`, `seal_v2` and `decode`.
fn check_pczt_len(len: usize) -> Result<u32, String> {
    if len == 0 {
        return Err("sign request: empty PCZT".into());
    }
    if len > MAX_PCZT {
        return Err(format!("sign request: PCZT too large ({len} > {MAX_PCZT})"));
    }
    Ok(len as u32)
}

pub fn encode(r: &SignRequestV2) -> Result<Vec<u8>, String> {
    let len = check_pczt_len(r.pczt.len())?;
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
    o.extend_from_slice(&len.to_be_bytes());
    o.extend_from_slice(&r.pczt);
    Ok(o)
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
    check_pczt_len(len)?;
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
                let mut seen = BTreeSet::new();
                while let Some((k, x)) = m.next_entry::<String, String>()? {
                    let well_formed =
                        k.len() == 64 && k.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'));
                    if !well_formed {
                        return Err(serde::de::Error::custom("ill-formed box key"));
                    }
                    if v.len() == MAX_BOXES {
                        return Err(serde::de::Error::custom("too many boxes"));
                    }
                    if !seen.insert(k.clone()) {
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

/// The fixed text of "this v2 request has no box for this device" (compared in full by `read_classified`).
const ERR_NO_BOX_V2: &str = "sign request: no box for this device";

/// Seal to every device: the body once under a random key, the key boxed per device with the
/// device's own public key as AAD (the same rule as the coordinator's `seal_to_devices`).
pub fn seal_v2(r: &SignRequestV2, device_pubs: &[[u8; 32]]) -> Result<String, String> {
    if device_pubs.is_empty() || device_pubs.len() > MAX_BOXES {
        return Err(format!(
            "sign request: {} devices to seal to (1 to {MAX_BOXES})",
            device_pubs.len()
        ));
    }
    let plain = encode(r)?;
    let key = crate::random_key();
    let body = b64(&crate::seal_body(&key, &plain));
    let mut boxes = BTreeMap::new();
    for pk in device_pubs {
        let sealed = crate::seal_key_box(pk, &key)?;
        boxes.insert(crate::hex::encode_lower(pk), b64(&sealed));
    }
    serde_json::to_string(&WireOut {
        kind: KIND,
        body,
        boxes,
    })
    .map_err(|e| e.to_string())
}

pub(crate) fn open_v2(device: &crate::DeviceKey, wire: &str) -> Result<SignRequestV2, String> {
    let w: WireIn = serde_json::from_str(wire).map_err(|e| format!("sign request: {e}"))?;
    if w.kind != KIND {
        return Err(format!("sign request: kind {:?} is not {KIND}", w.kind));
    }
    let mine_hex = crate::hex::encode_lower(&device.public_bytes());
    let bx = w
        .boxes
        .0
        .iter()
        .find(|(k, _)| *k == mine_hex)
        .ok_or(ERR_NO_BOX_V2)?;
    let key = crate::open_key_box(device, &unb64(&bx.1, "box")?)?;
    decode(&crate::open_body(&key, &unb64(&w.body, "body")?)?)
}

/// The v1 request's kind (`orchestrator::net_send::REQUEST_KIND`), unsealed or inside the envelope.
pub use crate::formats::SIGN_REQUEST_V0 as V1_KIND;
/// The v1 request sealed in the hex envelope (`orchestrator::net_send::SEALED_REQUEST_KIND`).
pub use crate::formats::SIGN_REQUEST_V1 as V1_SEALED_KIND;

/// A signing request as the device reads it, whatever wire it came on.
///
/// Nothing here is the coordinator's word: anyone who can write to the room can post a v1 request,
/// and anyone who can read one can seal a v2 to the same devices. The signer recomputes the sighash
/// from `pczt` and checks the PCZT against its own armed proposal; whether a content hash is
/// required comes from that proposal, never from whether `content` is present.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Read {
    pub sighash: [u8; 32],
    /// Only a v2 can carry one; a v1 always reads `None`.
    pub content: Option<[u8; 32]>,
    pub pczt: Vec<u8>,
    /// Opened from a sealed wire: every device that signs holds the PCZT, so the coordinator's
    /// round-one message carries none. A plaintext request is never sealed, whatever it claims.
    pub sealed: bool,
}

/// The v1 JSON (`orchestrator::net_send::SignRequest`). `spends` is checked for shape, as the
/// browser parser did, and dropped: the device reads the spends from the PCZT.
#[derive(Deserialize)]
struct V1 {
    kind: String,
    sighash: String,
    #[allow(dead_code)]
    spends: Vec<V1Spend>,
    pczt_hex: String,
}

#[derive(Deserialize)]
#[serde(try_from = "serde_json::Value")]
struct V1Spend {
    #[allow(dead_code)]
    index: u32,
    #[allow(dead_code)]
    alpha: String,
}

#[derive(Deserialize)]
struct V1SpendFields {
    index: u32,
    alpha: String,
}

impl TryFrom<serde_json::Value> for V1Spend {
    type Error = String;
    /// A spend must be an object, as the browser parser required.
    fn try_from(v: serde_json::Value) -> Result<Self, String> {
        if !v.is_object() {
            return Err("spend is not a JSON object".into());
        }
        let f: V1SpendFields = serde_json::from_value(v).map_err(|e| e.to_string())?;
        Ok(V1Spend {
            index: f.index,
            alpha: f.alpha,
        })
    }
}

fn read_v1(json: &[u8], sealed: bool) -> Result<Read, String> {
    let r: V1 = crate::envelope::from_object(json, "sign request v1")?;
    if r.kind != V1_KIND {
        return Err(format!(
            "sign request v1: kind {:?} is not {V1_KIND}",
            r.kind
        ));
    }
    Ok(Read {
        sighash: crate::hex::decode_exact::<32>(&r.sighash)
            .ok_or("sign request v1: sighash is not 32 bytes of hex")?,
        content: None,
        pczt: crate::hex::decode(&r.pczt_hex).ok_or("sign request v1: pczt is not hex")?,
        sealed,
    })
}

/// Why a message did not read as a signing request, for the log: a category the reader decides,
/// never a piece of the error's text, which can carry material from the wire.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reject {
    /// Not a signing request at all: the room is full of these (`sreq`, `s1`, `armed`...). Say nothing.
    NotARequest,
    /// A sealed request with no box for this device.
    NoBox,
    /// A sealed request whose box or body failed its authentication tag.
    Tampered,
    /// Is a signing request by its kind, and does not read.
    Malformed,
    /// A signing request of a newer version than this build reads, decided from the clear `kind`
    /// alone, before any cryptography. It reaches the log only, and the kind is unauthenticated.
    Update,
}

impl Reject {
    /// The fixed code the browser receives.
    pub fn code(self) -> &'static str {
        match self {
            Reject::NotARequest => "not-a-request",
            Reject::NoBox => "no-box",
            Reject::Tampered => "tampered",
            Reject::Malformed => "malformed",
            Reject::Update => "update",
        }
    }
}

/// A refusal to read: the category and the message (for tests and `read`; not for the log).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadError {
    pub reason: Reject,
    pub message: String,
}

fn classify_sealed(message: String) -> ReadError {
    let reason = if message == ERR_NO_BOX_V2 || message == crate::envelope::ERR_NO_BOX {
        Reject::NoBox
    } else if message == crate::ERR_OPEN_TAMPERED || message == crate::ERR_OPEN_BODY_TAMPERED {
        Reject::Tampered
    } else {
        Reject::Malformed
    };
    ReadError { reason, message }
}

/// The one reader of a signing request on the device: v2 (sealed, always), v1 sealed in the hex
/// envelope, and v1 plaintext. Every failure is an `Err`, and the caller passes the message over.
pub fn read(device: &crate::DeviceKey, wire: &str) -> Result<Read, String> {
    read_classified(device, wire).map_err(|e| e.message)
}

/// `read`, with the category of the refusal. The kind is read first, so a message of another kind,
/// or one that is not an object, is `NotARequest` whatever else is wrong with it; past the kind
/// check, a refusal is classified by comparing the message IN FULL with the fixed texts the
/// primitives write, never by searching it.
pub fn read_classified(device: &crate::DeviceKey, wire: &str) -> Result<Read, ReadError> {
    let not = |message: String| ReadError {
        reason: Reject::NotARequest,
        message,
    };
    let k: crate::envelope::KindOnly =
        crate::envelope::from_object(wire.as_bytes(), "sign request").map_err(not)?;
    match k.kind.as_str() {
        KIND => open_v2(device, wire)
            .map(|r| Read {
                sighash: r.sighash,
                content: r.content,
                pczt: r.pczt,
                sealed: true,
            })
            .map_err(classify_sealed),
        V1_SEALED_KIND => crate::envelope::open_envelope(device, V1_SEALED_KIND, wire)
            .and_then(|plain| read_v1(&plain, true))
            .map_err(classify_sealed),
        V1_KIND => read_v1(wire.as_bytes(), false).map_err(|message| ReadError {
            reason: Reject::Malformed,
            message,
        }),
        other if crate::formats::is_newer_of(other, crate::formats::Family::SignRequest) => {
            Err(ReadError {
                reason: Reject::Update,
                message: crate::formats::UnsupportedFormat::TEXT.to_string(),
            })
        }
        other => Err(not(format!(
            "sign request: kind {other:?} is not a signing request"
        ))),
    }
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
        assert_eq!(encode(&req_plain()).unwrap(), fx_plain());
        assert_eq!(encode(&req_content()).unwrap(), fx_content());
        assert_eq!(decode(&fx_plain()).unwrap(), req_plain());
        assert_eq!(decode(&fx_content()).unwrap(), req_content());
    }

    /// The sealed fixture the browser binding's test opens too (tests/fixtures/sign_request_v2.json):
    /// its plaintext is the hand-written `fx_content`, and both devices it was sealed to open it.
    #[test]
    fn the_sealed_fixture_holds_the_hand_written_request() {
        let fx: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/sign_request_v2.json")).unwrap();
        let hex = |k: &str| crate::hex::decode(fx[k].as_str().unwrap()).unwrap();
        assert_eq!(hex("plaintext_hex"), fx_content());
        let wire = fx["wire"].as_str().unwrap();
        for k in ["device_secret_hex", "other_secret_hex"] {
            let d = DeviceKey::from_secret_bytes(&hex(k).try_into().unwrap());
            assert_eq!(open_v2(&d, wire).unwrap(), req_content(), "{k}");
        }
        let d = DeviceKey::from_secret_bytes(&hex("device_secret_hex").try_into().unwrap());
        assert_eq!(
            crate::hex::encode_lower(&d.public_bytes()),
            fx["device_pub_hex"].as_str().unwrap()
        );
        let outsider = DeviceKey::from_secret_bytes(&[0x44; 32]);
        assert!(open_v2(&outsider, wire).unwrap_err().contains("no box"));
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
        assert_eq!(decode(&encode(&at_max).unwrap()).unwrap(), at_max);
    }

    #[test]
    fn encode_and_seal_refuse_what_decode_refuses() {
        let (_, ps) = devices(1);
        for (n, word) in [(0, "empty"), (MAX_PCZT + 1, "too large")] {
            let r = SignRequestV2 {
                sighash: [1; 32],
                content: None,
                pczt: vec![7; n],
            };
            assert!(encode(&r).unwrap_err().contains(word));
            assert!(seal_v2(&r, &ps).unwrap_err().contains(word));
        }
        let too_many = devices(MAX_BOXES + 1).1;
        assert!(seal_v2(&req_plain(), &too_many).is_err());
        assert!(seal_v2(&req_plain(), &too_many[..MAX_BOXES]).is_ok());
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
            &format!(r#"{{"kind":"{KIND}","body":"{body}","boxes":{{"{k}":"{bx}"}},"x":1}}"#)
        )
        .is_err());
        assert!(open_v2(&ks[0], &format!(r#"{{"kind":"{KIND}","body":"{body}"}}"#)).is_err());
        assert!(
            open_v2(&ks[0], &ok(format!(r#"{{"{k}":"{bx}","{k}":"{bx}"}}"#)))
                .unwrap_err()
                .contains("duplicate")
        );
        // A bad key NEXT TO the opener's valid box still refuses the whole wire.
        let upper = k.to_uppercase();
        for bad in [upper.as_str(), "abcd", &"g".repeat(64)] {
            let w = ok(format!(r#"{{"{k}":"{bx}","{bad}":"{bx}"}}"#));
            assert!(
                open_v2(&ks[0], &w).unwrap_err().contains("ill-formed"),
                "{bad}"
            );
        }
        assert!(open_v2(&ks[0], &ok(format!(r#"{{"{k}":"not base64!"}}"#))).is_err());
        assert!(open_v2(&ks[0], "not json").is_err());
        // MAX_BOXES + 1 boxes (each a distinct well-formed key) are refused.
        let many: Vec<String> = (0..MAX_BOXES)
            .map(|i| format!(r#""{i:064x}":"{bx}""#))
            .collect();
        let w = ok(format!("{{{},\"{k}\":\"{bx}\"}}", many.join(",")));
        assert!(open_v2(&ks[0], &w).unwrap_err().contains("too many"));
    }

    #[test]
    fn a_box_sealed_with_empty_aad_in_a_slot_is_refused_and_padding_is_pinned() {
        let (ks, ps) = devices(2);
        let wire = seal_v2(&req_plain(), &ps).unwrap();
        let mut v: serde_json::Value = serde_json::from_str(&wire).unwrap();
        let (h0, h1) = (
            crate::hex::encode_lower(&ps[0]),
            crate::hex::encode_lower(&ps[1]),
        );
        let key: [u8; 32] = crate::open(
            &ks[0],
            &base64_dec(v["boxes"][&h0].as_str().unwrap()),
            &ps[0],
        )
        .unwrap()
        .try_into()
        .unwrap();
        // The right key, sealed to B, but without B's key as AAD.
        let wrong_aad = crate::seal(&ps[1], &key, b"").unwrap();
        v["boxes"][&h1] = base64_enc(&wrong_aad).into();
        assert!(open_v2(&ks[1], &v.to_string()).is_err());
        // Standard alphabet, padded: a box is 104 bytes, so 140 characters ending in one `=`.
        let b = wire_box(&wire, &h0);
        assert_eq!((b.len(), b.ends_with('=')), (140, true));
        let mut w: serde_json::Value = serde_json::from_str(&wire).unwrap();
        w["boxes"][&h0] = b.trim_end_matches('=').into();
        assert!(
            open_v2(&ks[0], &w.to_string()).is_err(),
            "unpadded is refused"
        );
    }

    fn wire_box(wire: &str, hex: &str) -> String {
        let v: serde_json::Value = serde_json::from_str(wire).unwrap();
        v["boxes"][hex].as_str().unwrap().to_string()
    }

    /// Seal `pczt_len` filler bytes (content flag set, the longest head) to `devs` devices.
    fn sealed_len(pczt_len: usize, devs: usize) -> Result<usize, String> {
        let r = SignRequestV2 {
            sighash: [1; 32],
            content: Some([2; 32]),
            pczt: vec![9; pczt_len],
        };
        seal_v2(&r, &devices(devs).1).map(|w| w.len())
    }

    #[test]
    fn max_pczt_is_the_largest_that_fits_one_relay_message() {
        let at = sealed_len(MAX_PCZT, 1).unwrap();
        assert_eq!(at, RELAY_MAX_DATA, "MAX_PCZT fits exactly, to the byte");
        // One byte more is refused by the one length rule, and by the hand count it would not fit.
        assert!(sealed_len(MAX_PCZT + 1, 1).is_err());
        let by_hand = |n: usize| {
            let plain = 25 + 32 + 1 + 32 + 4 + n;
            let body = 4 * (plain + 40).div_ceil(3);
            body + 260 // the JSON and one device's key and box, measured
        };
        assert!(
            by_hand(MAX_PCZT + 1) > RELAY_MAX_DATA,
            "MAX_PCZT is not the largest"
        );
        assert_eq!(
            by_hand(MAX_PCZT),
            at,
            "the hand count matches the real wire"
        );
    }

    /// Measures the ENCODING on filler of the coordinator's size model (`PCZT_FIXED_BYTES` +
    /// `PCZT_BYTES_PER_ACTION` per action, #1283), not a real PCZT (821b builds the non-circular test). It
    /// decodes what it measures. CAPS is the measured table: the most devices that fit (67 actions
    /// fit 21 devices only; each further box takes 210 bytes).
    #[test]
    fn the_size_model_at_65_66_and_67_actions() {
        const CAPS: [(usize, usize); 3] = [(65, 32), (66, 30), (67, 21)];
        for (actions, most) in CAPS {
            let n = PCZT_FIXED_BYTES + PCZT_BYTES_PER_ACTION * actions;
            let fits = |devs: usize| sealed_len(n, devs).map(|l| l <= RELAY_MAX_DATA);
            let got = (1..=MAX_BOXES).take_while(|&d| fits(d) == Ok(true)).count();
            assert_eq!(got, most, "{actions} actions");
            // Decode what is measured: the request at the cap opens, and the margin is real.
            let r = SignRequestV2 {
                sighash: [1; 32],
                content: Some([2; 32]),
                pczt: vec![9; n],
            };
            let (ks, ps) = devices(most);
            let wire = seal_v2(&r, &ps).unwrap();
            assert_eq!(open_v2(&ks[most - 1], &wire).unwrap(), r);
            let margin = RELAY_MAX_DATA - wire.len();
            if most < MAX_BOXES {
                assert!(
                    margin < 210,
                    "{actions}: another device would fit ({margin} left)"
                );
            }
        }
    }

    // --- `read`, the one reader on the device (821d2) ---

    /// A v1 request as `orchestrator::net_send::SignRequest` serialises it (field order and names).
    fn v1_json(kind: &str, sighash: &str, pczt_hex: &str) -> String {
        format!(
            r#"{{"kind":"{kind}","sighash":"{sighash}","spends":[{{"index":0,"alpha":"{a}"}}],"pczt_hex":"{pczt_hex}"}}"#,
            a = "33".repeat(32)
        )
    }

    /// The v1 hex envelope as [`crate::envelope::seal_to_devices`] writes it, built independently.
    fn v1_sealed(plain: &str, to: &[&DeviceKey]) -> String {
        let key = crate::random_key();
        let boxes: BTreeMap<String, String> = to
            .iter()
            .map(|d| {
                let pk = d.public_bytes();
                (
                    crate::hex::encode_lower(&pk),
                    crate::hex::encode_lower(&crate::seal_key_box(&pk, &key).unwrap()),
                )
            })
            .collect();
        serde_json::json!({
            "kind": V1_SEALED_KIND,
            "body": crate::hex::encode_lower(&crate::seal_body(&key, plain.as_bytes())),
            "boxes": boxes,
        })
        .to_string()
    }

    #[test]
    fn read_opens_a_v2_with_its_content_and_marks_it_sealed() {
        let (ks, ps) = devices(2);
        let wire = seal_v2(&req_content(), &ps).unwrap();
        let r = read(&ks[1], &wire).unwrap();
        assert_eq!(
            r,
            Read {
                sighash: [0x11; 32],
                content: Some([0x22; 32]),
                pczt: vec![1, 2, 3, 4],
                sealed: true
            }
        );
        assert!(
            read(&DeviceKey::from_secret_bytes(&[0x77; 32]), &wire).is_err(),
            "not sealed to it"
        );
    }

    #[test]
    fn read_takes_a_plaintext_v1_as_never_sealed_and_never_content_bound() {
        let d = DeviceKey::from_secret_bytes(&[5; 32]);
        let mut v: serde_json::Value =
            serde_json::from_str(&v1_json(V1_KIND, &"11".repeat(32), "aabbcc")).unwrap();
        // The browser parser honoured a plaintext `sealed: true`; a request on the open wire is not.
        v["sealed"] = true.into();
        let r = read(&d, &v.to_string()).unwrap();
        assert_eq!(
            r,
            Read {
                sighash: [0x11; 32],
                content: None,
                pczt: vec![0xaa, 0xbb, 0xcc],
                sealed: false
            }
        );
    }

    #[test]
    fn read_opens_a_sealed_v1_for_each_named_device() {
        let (a, b) = (
            DeviceKey::from_secret_bytes(&[5; 32]),
            DeviceKey::from_secret_bytes(&[6; 32]),
        );
        let wire = v1_sealed(&v1_json(V1_KIND, &"11".repeat(32), "aabbcc"), &[&a, &b]);
        for d in [&a, &b] {
            let r = read(d, &wire).unwrap();
            assert!(r.sealed && r.content.is_none());
            assert_eq!((r.sighash, r.pczt), ([0x11; 32], vec![0xaa, 0xbb, 0xcc]));
        }
        assert!(read(&DeviceKey::from_secret_bytes(&[7; 32]), &wire).is_err());
    }

    #[test]
    fn read_refuses_what_the_browser_parser_refused_and_a_short_sighash() {
        let d = DeviceKey::from_secret_bytes(&[5; 32]);
        let good = "11".repeat(32);
        // Inside the envelope the request must still be a v1 request.
        let inner_wrong = v1_sealed(&v1_json("net-sign-response", &good, "aa"), &[&d]);
        assert!(read(&d, &inner_wrong).is_err(), "inner kind");
        assert!(
            read(&d, &v1_json(V1_KIND, &"11".repeat(31), "aa")).is_err(),
            "short sighash"
        );
        assert!(
            read(&d, &v1_json(V1_KIND, &good, "zz")).is_err(),
            "pczt not hex"
        );
        let no_spends = format!(r#"{{"kind":"{V1_KIND}","sighash":"{good}","pczt_hex":"aa"}}"#);
        assert!(read(&d, &no_spends).is_err(), "spends missing");
        let bad_spend = format!(
            r#"{{"kind":"{V1_KIND}","sighash":"{good}","spends":[{{"index":"0","alpha":"x"}}],"pczt_hex":"aa"}}"#
        );
        assert!(read(&d, &bad_spend).is_err(), "spend index not a number");
        assert!(
            read(&d, r#"{"kind":"net-sign-response","sigs":[]}"#).is_err(),
            "other kind"
        );
        assert!(read(&d, "not json").is_err());
    }

    #[test]
    fn read_refuses_a_request_or_a_spend_written_as_a_json_array() {
        // serde reads a struct from an array in field order; the browser parser took only objects.
        let d = DeviceKey::from_secret_bytes(&[5; 32]);
        let good = "11".repeat(32);
        let inner_array = format!(r#"["{V1_KIND}","{good}",[],"aa"]"#);
        assert!(
            read(&d, &v1_sealed(&inner_array, &[&d])).is_err(),
            "sealed v1 whose request is an array"
        );
        let spend_array = format!(
            r#"{{"kind":"{V1_KIND}","sighash":"{good}","spends":[[0,"x"]],"pczt_hex":"aa"}}"#
        );
        assert!(read(&d, &spend_array).is_err(), "spend as an array");
        assert!(
            read(&d, &format!(r#"["{V1_KIND}","{good}",[],"aa"]"#)).is_err(),
            "plaintext v1 as an array"
        );
        assert!(
            read(&d, &format!(r#"["{V1_KIND}"]"#)).is_err(),
            "kind alone in an array"
        );
    }

    fn reason(d: &DeviceKey, wire: &str) -> Reject {
        read_classified(d, wire).unwrap_err().reason
    }

    #[test]
    fn a_refusal_is_classified_from_the_fixed_text_never_from_the_wire() {
        let (ks, ps) = devices(1);
        let outsider = DeviceKey::generate();
        let wire = seal_v2(&req_plain(), &ps).unwrap();
        assert!(read_classified(&ks[0], &wire).unwrap().sealed);
        assert_eq!(reason(&outsider, &wire), Reject::NoBox);
        let mut v: serde_json::Value = serde_json::from_str(&wire).unwrap();
        let mut b = base64_dec(v["body"].as_str().unwrap());
        let last = b.len() - 1;
        b[last] ^= 1;
        v["body"] = base64_enc(&b).into();
        assert_eq!(reason(&ks[0], &v.to_string()), Reject::Tampered);
        // Room traffic and forged kinds are not requests, whatever words they carry.
        for m in [
            "not json",
            "[]",
            r#"{"kind":"sreq"}"#,
            r#"{"kind":"no box"}"#,
            r#"{"kind":"tampered"}"#,
        ] {
            assert_eq!(reason(&ks[0], m), Reject::NotARequest, "{m}");
        }
        // A request by kind that does not read is malformed, even when it echoes loaded words.
        for m in [
            r#"{"kind":"net-sign-request-v2","body":"","boxes":{},"tamper":1}"#,
            r#"{"kind":"net-sign-request-v2","body":"","boxes":{"no box":"x"}}"#,
            r#"{"kind":"net-sign-request","sighash":"00"}"#,
        ] {
            assert_eq!(reason(&ks[0], m), Reject::Malformed, "{m}");
        }
        // The sealed v1: no box for another device, and an inner request that does not read.
        let sealed_v1 = v1_sealed(&v1_json(V1_KIND, &"11".repeat(32), "aa"), &[&ks[0]]);
        assert_eq!(reason(&outsider, &sealed_v1), Reject::NoBox);
        let inner_bad = v1_sealed(&v1_json(V1_KIND, "00", "aa"), &[&ks[0]]);
        assert_eq!(reason(&ks[0], &inner_bad), Reject::Malformed);
    }

    #[test]
    fn a_newer_request_kind_is_update_decided_before_any_cryptography() {
        let (ks, ps) = devices(1);
        // A garbage body and no boxes: only the clear kind can decide this, never a primitive.
        for m in [
            r#"{"kind":"net-sign-request-v3","body":"!!","boxes":7}"#,
            r#"{"kind":"net-sign-request-v3"}"#,
            r#"{"kind":"net-sign-request-v4294967295","body":"","boxes":{}}"#,
        ] {
            let e = read_classified(&ks[0], m).unwrap_err();
            assert_eq!(e.reason, Reject::Update, "{m}");
            assert_eq!(e.message, crate::formats::UnsupportedFormat::TEXT);
        }
        assert_eq!(Reject::Update.code(), "update");
        // Near-misses and other families stay what they were.
        for m in [
            r#"{"kind":"net-sign-request-v03"}"#,
            r#"{"kind":"net-sign-request-v1"}"#,
            r#"{"kind":"konclave-ufvk-sealed-v2"}"#,
        ] {
            assert_eq!(reason(&ks[0], m), Reject::NotARequest, "{m}");
        }
        // A tampered v2 is still tampered, and a sealed v1 still opens.
        let wire = seal_v2(&req_plain(), &ps).unwrap();
        let mut v: serde_json::Value = serde_json::from_str(&wire).unwrap();
        let mut b = base64_dec(v["body"].as_str().unwrap());
        let last = b.len() - 1;
        b[last] ^= 1;
        v["body"] = base64_enc(&b).into();
        assert_eq!(reason(&ks[0], &v.to_string()), Reject::Tampered);
        let sealed_v1 = v1_sealed(&v1_json(V1_KIND, &"11".repeat(32), "aa"), &[&ks[0]]);
        assert!(read_classified(&ks[0], &sealed_v1).unwrap().sealed);
    }
}
