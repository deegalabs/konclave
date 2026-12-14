//! The coordinator's v1 signing request, written by its real writer, read by the device's one reader
//! (`konclave_seal::sign_request::read`, which the browser calls through WASM). Without this the v1
//! writer here and the reader in konclave-seal only agree with their own copies of each other.
use konclave_seal::sign_request::read;
use konclave_seal::DeviceKey;
use orchestrator::net_send::{seal_request_wire, SignRequest};
use orchestrator::signer::{Randomizer, SigningInput};

fn input() -> SigningInput {
    SigningInput {
        sighash: [0x5a; 32],
        randomizers: vec![
            Randomizer {
                action_index: 0,
                alpha: [1; 32],
            },
            Randomizer {
                action_index: 3,
                alpha: [2; 32],
            },
        ],
    }
}

fn hx(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[test]
fn a_plaintext_request_reads_on_the_device_as_unsealed() {
    let pczt = vec![0xde, 0xad, 0xbe, 0xef];
    let req = SignRequest::from_signing_input(&input(), &pczt);
    let wire = seal_request_wire(&req, &[]).unwrap();
    let r = read(&DeviceKey::from_secret_bytes(&[9; 32]), &wire).unwrap();
    assert_eq!(
        (r.sighash, r.pczt, r.sealed, r.content),
        ([0x5a; 32], pczt, false, None)
    );
}

#[test]
fn a_sealed_request_reads_on_each_named_device_and_no_other() {
    let pczt = vec![7; 300];
    let (a, b) = (
        DeviceKey::from_secret_bytes(&[1; 32]),
        DeviceKey::from_secret_bytes(&[2; 32]),
    );
    let req = SignRequest::from_signing_input(&input(), &pczt);
    // Upper-case registry spelling, as `seal_to_devices` accepts it: the device still finds its box.
    let pubs = [hx(&a.public_bytes()).to_uppercase(), hx(&b.public_bytes())];
    let wire = seal_request_wire(&req, &pubs).unwrap();
    for d in [&a, &b] {
        let r = read(d, &wire).unwrap();
        assert_eq!(
            (r.sighash, &r.pczt, r.sealed, r.content),
            ([0x5a; 32], &pczt, true, None)
        );
    }
    assert!(read(&DeviceKey::from_secret_bytes(&[3; 32]), &wire).is_err());
}

/// The browser half (ui/src/sign-request-v2.test.ts) opens this fixture through WASM. Sealing is
/// randomised, so the committed wire cannot be compared byte for byte with a fresh one. What is
/// checked: it opens to this writer's plaintext, and its outer shape (the field names, the kind and
/// the set of box keys) is the shape this writer gives a fresh wire for the same devices. A change
/// to the writer's sealing bytes that keeps that shape is not caught here; the seal crate's own
/// tests cover the box and body format. `KONCLAVE_REGEN_FIXTURES=1` rewrites the fixture.
#[test]
fn the_sealed_v1_fixture_is_what_this_writer_writes() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/sign_request_v1_sealed.json"
    );
    let (a, b) = (
        DeviceKey::from_secret_bytes(&[0x41; 32]),
        DeviceKey::from_secret_bytes(&[0x42; 32]),
    );
    let pczt = vec![1, 2, 3, 4];
    let req = SignRequest::from_signing_input(&input(), &pczt);
    let plain = serde_json::to_string(&req).unwrap();
    if std::env::var("KONCLAVE_REGEN_FIXTURES").as_deref() == Ok("1") {
        let wire =
            seal_request_wire(&req, &[hx(&a.public_bytes()), hx(&b.public_bytes())]).unwrap();
        let fx = serde_json::json!({
            "device_secret_hex": hx(&[0x41; 32]),
            "other_secret_hex": hx(&[0x42; 32]),
            "plaintext": plain,
            "wire": wire,
        });
        std::fs::write(path, serde_json::to_string_pretty(&fx).unwrap() + "\n").unwrap();
    }
    let fx: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    assert_eq!(
        fx["plaintext"].as_str().unwrap(),
        plain,
        "the writer's plaintext changed: regenerate"
    );
    let wire = fx["wire"].as_str().unwrap();
    let fresh = seal_request_wire(&req, &[hx(&a.public_bytes()), hx(&b.public_bytes())]).unwrap();
    assert_eq!(
        wire_shape(wire),
        wire_shape(&fresh),
        "the writer's wire shape changed: regenerate"
    );
    for d in [&a, &b] {
        let opened =
            konclave_seal::envelope::open_envelope(d, "net-sign-request-sealed", wire).unwrap();
        assert_eq!(opened, plain.as_bytes());
        let r = read(d, wire).unwrap();
        assert_eq!((r.sighash, &r.pczt, r.sealed), ([0x5a; 32], &pczt, true));
    }
}

/// The field names, the kind and the box keys of a sealed wire: what does not vary between seals.
fn wire_shape(wire: &str) -> (Vec<String>, String, Vec<String>) {
    let v: serde_json::Value = serde_json::from_str(wire).unwrap();
    let o = v.as_object().expect("a sealed wire is a JSON object");
    let fields = o.keys().cloned().collect();
    let kind = o["kind"].as_str().unwrap().to_string();
    let boxes = o["boxes"].as_object().unwrap().keys().cloned().collect();
    (fields, kind, boxes)
}
