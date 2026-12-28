#!/usr/bin/env python3
# A second reader of the X-Wing vectors, in another language and over another ML-KEM implementation.
#
# The Rust box checks the upstream X-Wing vectors (crates/xwing-box/tests/vectors) through the x-wing
# crate. This script recomputes the same vectors from the draft's text: the key derivation, the
# encapsulation, the decapsulation and the combiner are written here from
# draft-connolly-cfrg-xwing-kem (06 and 11 give the same bytes), X25519 is RFC 7748's ladder written
# here, and ML-KEM-768 is kyber-py (a pure Python FIPS 203 implementation, MIT, not a RustCrypto
# crate). If both readers agree on every vector, a mistake would have to be made the same way twice.
#
# It also seals and opens the box vectors (box-neutral.json, box-refusal.json, box-konclave.json):
# HKDF-SHA256 from RFC 5869 over the standard library's HMAC, and XChaCha20-Poly1305 written here from
# RFC 8439 and draft-irtf-cfrg-xchacha-03. Everything above those primitives (the encoder of the
# derivation inputs, the box on the wire, the opener, the Konclave fields, the hybrid envelope and its
# key commitment) is written from the text of docs/adr/0013-hybrid-sealing.md, Amendments 2 and 3,
# without reading the crates, so a layout written the same wrong way twice would have to come from the
# text itself.
#
# Requirements: Python 3.9+ and kyber-py 1.0.1, installed by hash:
#   python3 -m venv .venv-xwing
#   .venv-xwing/bin/pip install --require-hashes --no-deps -r scripts/xwing-second-reader.requirements.txt
#   .venv-xwing/bin/python -I scripts/xwing-second-reader.py
# Exit status 0 when every vector matches, 1 otherwise. `--self-test` also checks that a changed byte
# in a vector is caught, so the comparison cannot pass by comparing nothing. `--konclave-expected`
# prints the Konclave vector this reader computes from the fixed inputs, without reading the file.
import hashlib
import hmac
import json
import sys
from pathlib import Path

from kyber_py.ml_kem import ML_KEM_768

VECTORS = Path(__file__).resolve().parent.parent / "crates" / "xwing-box" / "tests" / "vectors"
FILES = ("xwing-draft06.json", "xwing-draft11.json")
BOX_FILES = ("box-neutral.json", "box-refusal.json", "box-konclave.json")
LABEL = bytes.fromhex("5c2e2f2f5e5c")  # XWingLabel, the six bytes \./ /^\
MLKEM_EK = 1184
MLKEM_CT = 1088

# ---- X25519 (RFC 7748 section 5) ----
P = 2**255 - 19
A24 = 121665


def _decode_u(u: bytes) -> int:
    b = bytearray(u)
    b[31] &= 127
    return int.from_bytes(b, "little") % P


def _decode_scalar(k: bytes) -> int:
    b = bytearray(k)
    b[0] &= 248
    b[31] &= 127
    b[31] |= 64
    return int.from_bytes(b, "little")


def x25519(k: bytes, u: bytes) -> bytes:
    k_int, x1 = _decode_scalar(k), _decode_u(u)
    x2, z2, x3, z3, swap = 1, 0, x1, 1, 0
    for t in reversed(range(255)):
        bit = (k_int >> t) & 1
        swap ^= bit
        if swap:
            x2, x3, z2, z3 = x3, x2, z3, z2
        swap = bit
        a, b = (x2 + z2) % P, (x2 - z2) % P
        aa, bb = a * a % P, b * b % P
        e = (aa - bb) % P
        c, d = (x3 + z3) % P, (x3 - z3) % P
        da, cb = d * a % P, c * b % P
        x3 = (da + cb) ** 2 % P
        z3 = x1 * (da - cb) ** 2 % P
        x2 = aa * bb % P
        z2 = e * (aa + A24 * e) % P
    if swap:
        x2, x3, z2, z3 = x3, x2, z3, z2
    return (x2 * pow(z2, P - 2, P) % P).to_bytes(32, "little")


BASE = (9).to_bytes(32, "little")

# ---- X-Wing (draft-connolly-cfrg-xwing-kem) ----


def expand(sk: bytes):
    e = hashlib.shake_256(sk).digest(96)
    ek_m, dk_m = ML_KEM_768._keygen_internal(e[0:32], e[32:64])
    sk_x = e[64:96]
    return ek_m, dk_m, sk_x, x25519(sk_x, BASE)


def combiner(ss_m: bytes, ss_x: bytes, ct_x: bytes, pk_x: bytes) -> bytes:
    return hashlib.sha3_256(ss_m + ss_x + ct_x + pk_x + LABEL).digest()


def public_key(sk: bytes) -> bytes:
    ek_m, _, _, pk_x = expand(sk)
    return ek_m + pk_x


def encapsulate(pk: bytes, eseed: bytes):
    pk_m, pk_x = pk[:MLKEM_EK], pk[MLKEM_EK:]
    ek_x = eseed[32:64]
    ct_x = x25519(ek_x, BASE)
    ss_x = x25519(ek_x, pk_x)
    ss_m, ct_m = ML_KEM_768._encaps_internal(pk_m, eseed[0:32])
    return ct_m + ct_x, combiner(ss_m, ss_x, ct_x, pk_x)


def decapsulate(sk: bytes, ct: bytes) -> bytes:
    _, dk_m, sk_x, pk_x = expand(sk)
    ct_m, ct_x = ct[:MLKEM_CT], ct[MLKEM_CT:]
    ss_m = ML_KEM_768.decaps(dk_m, ct_m)
    return combiner(ss_m, x25519(sk_x, ct_x), ct_x, pk_x)


# ---- HKDF-SHA256 (RFC 5869), empty salt ----
def hkdf_sha256(ikm: bytes, info: bytes, length: int = 32) -> bytes:
    prk = hmac.new(b"\x00" * 32, ikm, hashlib.sha256).digest()
    okm, t, i = b"", b"", 1
    while len(okm) < length:
        t = hmac.new(prk, t + info + bytes([i]), hashlib.sha256).digest()
        okm, i = okm + t, i + 1
    return okm[:length]


# ---- ChaCha20 and Poly1305 (RFC 8439), HChaCha20 and XChaCha20 (draft-irtf-cfrg-xchacha-03) ----
def _rotl(v: int, c: int) -> int:
    return ((v << c) & 0xFFFFFFFF) | (v >> (32 - c))


def _rounds(state: list) -> list:
    x = list(state)
    for _ in range(10):
        for a, b, c, d in ((0, 4, 8, 12), (1, 5, 9, 13), (2, 6, 10, 14), (3, 7, 11, 15),
                           (0, 5, 10, 15), (1, 6, 11, 12), (2, 7, 8, 13), (3, 4, 9, 14)):
            x[a] = (x[a] + x[b]) & 0xFFFFFFFF; x[d] = _rotl(x[d] ^ x[a], 16)
            x[c] = (x[c] + x[d]) & 0xFFFFFFFF; x[b] = _rotl(x[b] ^ x[c], 12)
            x[a] = (x[a] + x[b]) & 0xFFFFFFFF; x[d] = _rotl(x[d] ^ x[a], 8)
            x[c] = (x[c] + x[d]) & 0xFFFFFFFF; x[b] = _rotl(x[b] ^ x[c], 7)
    return x


_SIGMA = [0x61707865, 0x3320646E, 0x79622D32, 0x6B206574]


def _words(b: bytes) -> list:
    return [int.from_bytes(b[i:i + 4], "little") for i in range(0, len(b), 4)]


def chacha20_block(key: bytes, counter: int, nonce: bytes) -> bytes:
    state = _SIGMA + _words(key) + [counter] + _words(nonce)
    out = [(a + b) & 0xFFFFFFFF for a, b in zip(_rounds(state), state)]
    return b"".join(w.to_bytes(4, "little") for w in out)


def chacha20_xor(key: bytes, counter: int, nonce: bytes, data: bytes) -> bytes:
    out = bytearray()
    for i in range(0, len(data), 64):
        ks = chacha20_block(key, counter + i // 64, nonce)
        out += bytes(a ^ b for a, b in zip(data[i:i + 64], ks))
    return bytes(out)


def hchacha20(key: bytes, nonce16: bytes) -> bytes:
    x = _rounds(_SIGMA + _words(key) + _words(nonce16))
    return b"".join(w.to_bytes(4, "little") for w in x[0:4] + x[12:16])


def poly1305(key: bytes, msg: bytes) -> bytes:
    r = int.from_bytes(key[:16], "little") & 0x0FFFFFFC0FFFFFFC0FFFFFFC0FFFFFFF
    s, p, acc = int.from_bytes(key[16:], "little"), (1 << 130) - 5, 0
    for i in range(0, len(msg), 16):
        acc = (acc + int.from_bytes(msg[i:i + 16] + b"\x01", "little")) * r % p
    return ((acc + s) & ((1 << 128) - 1)).to_bytes(16, "little")


def _pad16(b: bytes) -> bytes:
    return b"\x00" * (-len(b) % 16)


def xchacha20poly1305_open(key: bytes, nonce: bytes, ct: bytes, aad: bytes = b""):
    """The plaintext, or None when the tag does not verify."""
    subkey, n12 = hchacha20(key, nonce[:16]), b"\x00" * 4 + nonce[16:]
    body, tag = ct[:-16], ct[-16:]
    otk = chacha20_block(subkey, 0, n12)[:32]
    mac = poly1305(otk, aad + _pad16(aad) + body + _pad16(body)
                   + len(aad).to_bytes(8, "little") + len(body).to_bytes(8, "little"))
    if not hmac.compare_digest(mac, tag):
        return None
    return chacha20_xor(subkey, 1, n12, body)



def xchacha20poly1305_seal(key: bytes, nonce: bytes, pt: bytes, aad: bytes = b"") -> bytes:
    """ciphertext || tag (draft-irtf-cfrg-xchacha-03 section 2.3, RFC 8439 section 2.8)."""
    subkey, n12 = hchacha20(key, nonce[:16]), bytes(4) + nonce[16:]
    ct = chacha20_xor(subkey, 1, n12, pt)
    otk = chacha20_block(subkey, 0, n12)[:32]
    mac_data = (aad + _pad16(aad) + ct + _pad16(ct)
                + len(aad).to_bytes(8, "little") + len(ct).to_bytes(8, "little"))
    return ct + poly1305(otk, mac_data)


# ---- the box, from ADR 0013 Amendment 2 ----
# Wire: ct (1,120) || fp (8) || nonce (24) || AEAD output (ciphertext || 16-byte tag).
KEM_CT_LEN = MLKEM_CT + 32
FP_LEN = 8
NONCE_LEN = 24
TAG_LEN = 16
MIN_BOX = KEM_CT_LEN + FP_LEN + NONCE_LEN + TAG_LEN


def enc(x: bytes) -> bytes:
    """Amendment 2: the length of x as a 4-byte big-endian integer, then x."""
    return len(x).to_bytes(4, "big") + x


def fingerprint(pk: bytes) -> bytes:
    """fp = SHA-256(xwing_pk)[..8]."""
    return hashlib.sha256(pk).digest()[:FP_LEN]


def derivation_info(label: bytes, fields: list, fp: bytes) -> bytes:
    """info = enc(label) || enc(field_1) || ... || enc(field_n) || enc(fp), fp always last."""
    return enc(label) + b"".join(enc(f) for f in fields) + enc(fp)


def seal_box(pk: bytes, eseed: bytes, nonce: bytes, label: bytes, fields: list, pt: bytes) -> bytes:
    """Seal with fixed randomness (the X-Wing eseed and the nonce), so a vector can be recomputed."""
    if not label:
        raise ValueError("empty label")
    ct, ss = encapsulate(pk, eseed)
    fp = fingerprint(pk)
    key = hkdf_sha256(ss, derivation_info(label, fields, fp), 32)
    return ct + fp + nonce + xchacha20poly1305_seal(key, nonce, pt, b"")


def open_box(seed: bytes, label: bytes, fields: list, box: bytes):
    """(plaintext, None) or (None, refusal).

    Order of refusals as chosen by this reader (the text fixes only some of it, see the vectors):
    empty label, then a box too short to hold ct, fp, nonce and tag, then a carried fp that is not this
    key's own (tampered), then an X25519 half whose shared secret is all zero (small_order, D-B's
    non-contributory rejection), then a tag that does not verify (tampered)."""
    if len(label) == 0:
        return None, "empty_label"
    if len(box) < MIN_BOX:
        return None, "length"
    kem_ct = box[:KEM_CT_LEN]
    carried_fp = box[KEM_CT_LEN:KEM_CT_LEN + FP_LEN]
    nonce = box[KEM_CT_LEN + FP_LEN:KEM_CT_LEN + FP_LEN + NONCE_LEN]
    aead_out = box[KEM_CT_LEN + FP_LEN + NONCE_LEN:]
    own_fp = fingerprint(public_key(seed))
    if not hmac.compare_digest(carried_fp, own_fp):
        return None, "tampered"
    ss = decapsulate_checked(seed, kem_ct)
    if ss is None:
        return None, "small_order"
    key = hkdf_sha256(ss, derivation_info(label, fields, own_fp), 32)
    pt = xchacha20poly1305_open(key, nonce, aead_out, b"")
    if pt is None:
        return None, "tampered"
    return pt, None


def decapsulate_checked(seed: bytes, kem_ct: bytes):
    """X-Wing decapsulation that refuses a non-contributory X25519 half (all-zero shared secret)."""
    _, dk_m, sk_x, pk_x = expand(seed)
    ct_m, ct_x = kem_ct[:MLKEM_CT], kem_ct[MLKEM_CT:]
    ss_x = x25519(sk_x, ct_x)
    if ss_x == bytes(32):
        return None
    return combiner(ML_KEM_768.decaps(dk_m, ct_m), ss_x, ct_x, pk_x)


def box_key_for_fp(seed: bytes, box: bytes, label: bytes, fields: list, fp: bytes) -> bytes:
    """The key a box would be sealed under for a given fp (the self-test's forgery check only)."""
    ss = decapsulate_checked(seed, box[:KEM_CT_LEN])
    return hkdf_sha256(ss, derivation_info(label, fields, fp), 32)


# ---- the neutral and refusal vectors ----
def _neutral_inputs(v: dict):
    return (bytes.fromhex(v["seed"]), bytes.fromhex(v["label"]),
            [bytes.fromhex(f) for f in v["fields"]])


def verify_neutral(v: dict) -> list:
    """Recompute the whole box from its inputs and open it; the disagreements found."""
    seed, label, fields = _neutral_inputs(v)
    wire = bytes.fromhex(v["box"])
    problems = []
    resealed = seal_box(public_key(seed), bytes.fromhex(v["eseed"]), bytes.fromhex(v["nonce"]),
                        label, fields, bytes.fromhex(v["plaintext"]))
    if resealed != wire:
        problems.append("box bytes")
    opened, refusal = open_box(seed, label, fields, wire)
    if opened is None:
        problems.append(f"does not open ({refusal})")
    elif opened.hex() != v["plaintext"]:
        problems.append("opened plaintext")
    return problems


def verify_refusal(v: dict) -> list:
    seed, label, fields = _neutral_inputs(v)
    opened, refusal = open_box(seed, label, fields, bytes.fromhex(v["box"]))
    if opened is not None:
        return ["it opened"]
    return [] if refusal == v["refusal"] else [f"refused as {refusal}"]


def run_boxes(boxes: dict) -> int:
    failures = 0
    neutral = boxes["box-neutral.json"]["vectors"]
    refusals = boxes["box-refusal.json"]["vectors"]
    if (len(neutral), len(refusals)) != (3, 11):
        print(f"box vectors: expected 3 neutral and 11 refusal, found {len(neutral)} and {len(refusals)}")
        failures += 1
    for i, v in enumerate(neutral):
        problems = verify_neutral(v)
        print(f"box #{i}: " + ("ok" if not problems else "MISMATCH " + ", ".join(problems)))
        failures += 1 if problems else 0
    for v in refusals:
        problems = verify_refusal(v)
        print(f"refusal {v['name']}: " + ("ok" if not problems else "MISMATCH " + ", ".join(problems)))
        failures += 1 if problems else 0
    return failures


def self_test_neutral(boxes: dict) -> int:
    missed = 0
    neutral = boxes["box-neutral.json"]["vectors"]
    refusals = boxes["box-refusal.json"]["vectors"]
    first = neutral[0]

    def expect_caught(what: str, problems: list):
        nonlocal missed
        if not problems:
            print(f"self-test: {what} was not caught")
            missed += 1

    for where in (0, KEM_CT_LEN, KEM_CT_LEN + FP_LEN, -1):
        b = bytearray.fromhex(first["box"])
        b[where] ^= 0x80
        expect_caught(f"a changed box byte at {where}", verify_neutral({**first, "box": b.hex()}))
    expect_caught("a changed plaintext", verify_neutral({**first, "plaintext": "ff" + first["plaintext"]}))
    expect_caught("a changed field", verify_neutral({**first, "fields": first["fields"][:-1] + ["00"]}))
    expect_caught("a changed expected refusal",
                  verify_refusal({**refusals[0], "refusal": "length"}))

    # The vector with another key's fp must be a real forgery: its fp is not the recipient's, and its
    # tag verifies under the key derived with that fp, so only refusing the carried fp stops it.
    forged = [r for r in refusals if r["name"] == "fingerprint of another key, tag made for it"]
    if len(forged) != 1:
        print("self-test: the forged-fp refusal vector is missing")
        return missed + 1
    seed, label, fields = _neutral_inputs(forged[0])
    wire = bytes.fromhex(forged[0]["box"])
    carried = wire[KEM_CT_LEN:KEM_CT_LEN + FP_LEN]
    if carried == fingerprint(public_key(seed)):
        print("self-test: the forged vector carries the recipient's own fp")
        missed += 1
    key = box_key_for_fp(seed, wire, label, fields, carried)
    if xchacha20poly1305_open(key, wire[KEM_CT_LEN + FP_LEN:KEM_CT_LEN + FP_LEN + NONCE_LEN],
                              wire[KEM_CT_LEN + FP_LEN + NONCE_LEN:]) is None:
        print("self-test: the forged vector's tag does not verify under its carried fp")
        missed += 1
    return missed


# ---- the Konclave fields, from ADR 0013 Amendment 3 ----
XWING_BOX_V1 = b"konclave-xwing-box-v1\x00"      # 22 bytes, terminator included
BODY_COMMIT_V1 = b"konclave-body-commit-v1\x00"  # 24 bytes, terminator included


def device_fields(family: str, version: int, recipient_id: bytes) -> list:
    """family (ASCII registry name), version (4-byte BE), recipient id (32 raw bytes)."""
    if len(recipient_id) != 32:
        raise ValueError("a recipient id is 32 bytes")
    if version == 0:
        raise ValueError("a version is never 0")
    return [family.encode("ascii"), version.to_bytes(4, "big"), recipient_id]


def creation_fields(version: int, recipient_pk: bytes, kind: str, sender: int, receiver: int) -> list:
    """`creation`, the creation protocol (4-byte BE), SHA-256(xwing_pk) of the key sealed to, the
    payload kind (ASCII), then from and to (each 2-byte BE)."""
    if version == 0:
        raise ValueError("a version is never 0")
    return [b"creation", version.to_bytes(4, "big"), hashlib.sha256(recipient_pk).digest(),
            kind.encode("ascii"), sender.to_bytes(2, "big"), receiver.to_bytes(2, "big")]


def body_commit(body_key: bytes) -> bytes:
    return hashlib.sha256(BODY_COMMIT_V1 + body_key).digest()


def body_aad(kind: str, recipient_ids, commit: bytes) -> bytes:
    """enc(kind) || enc(id_1) || ... || enc(id_n) || enc(commit), ids sorted ascending."""
    return enc(kind.encode("ascii")) + b"".join(enc(i) for i in sorted(recipient_ids)) + enc(commit)


def open_envelope(seed: bytes, my_id: bytes, family: str, version: int, envelope: dict):
    """(plaintext, None) or (None, refusal). envelope = {kind, body, commit, boxes: {id: box}}, all
    bytes except kind. Amendment 3's order: the box, the commit, the AAD, the body."""
    boxes = envelope["boxes"]
    if my_id not in boxes:
        return None, "not_a_recipient"
    # Past that one answer, every refusal is "tampered" to the caller (Amendment 3), the kind's
    # included: not empty, ASCII, the rule the sealer holds.
    kind = envelope["kind"]
    if not kind or not kind.isascii():
        return None, "tampered"
    if version == 0:
        return None, "context"  # a caller error, as the Rust opener's Context
    body_key, _ = open_box(seed, XWING_BOX_V1, device_fields(family, version, my_id), boxes[my_id])
    if body_key is None:
        return None, "tampered"
    if len(body_key) != 32:
        return None, "tampered"
    if not hmac.compare_digest(body_commit(body_key), envelope["commit"]):
        return None, "tampered"
    aad = body_aad(envelope["kind"], list(boxes.keys()), envelope["commit"])
    body = envelope["body"]
    if len(body) < NONCE_LEN + TAG_LEN:
        return None, "tampered"
    pt = xchacha20poly1305_open(body_key, body[:NONCE_LEN], body[NONCE_LEN:], aad)
    return (pt, None) if pt is not None else (None, "tampered")


# ---- the Konclave vector: fixed inputs of slice 3b-1 ----
def _span(a: int, b: int) -> bytes:
    return bytes(range(a, b))


def konclave_expected(neutral: list) -> dict:
    """Every value of box-konclave.json, computed from the fixed inputs (vector-spec of 3b-1)."""
    v0, v1, v2 = ({"seed": bytes.fromhex(v["seed"]), "eseed": bytes.fromhex(v["eseed"])} for v in neutral)

    def box_entry(seed, eseed, nonce, fields, pt):
        pk = public_key(seed)
        info = derivation_info(XWING_BOX_V1, fields, fingerprint(pk))
        return info, seal_box(pk, eseed, nonce, XWING_BOX_V1, fields, pt)

    d_id, d_pt, d_nonce = _span(0x20, 0x40), _span(0x40, 0x60), _span(0x00, 0x18)
    d_info, d_box = box_entry(v0["seed"], v0["eseed"], d_nonce,
                              device_fields("sign-request", 3, d_id), d_pt)

    c_pk = public_key(v1["seed"])
    c_nonce, c_pt = _span(0x18, 0x30), b"round-2 package"
    c_fields = creation_fields(5, c_pk, "r2", 1, 2)
    c_info, c_box = box_entry(v1["seed"], v1["eseed"], c_nonce, c_fields, c_pt)

    e_kind, e_family, e_version = "net-sign-request-v3", "sign-request", 3
    k, body_nonce, e_pt = _span(0x60, 0x80), _span(0x80, 0x98), b"a signing request body"
    recipients = [
        (v0, _span(0x98, 0xb0), _span(0x20, 0x40)),  # A
        (v2, _span(0xb0, 0xc8), _span(0x00, 0x20)),  # B
    ]
    commit = body_commit(k)
    aad = body_aad(e_kind, [rid for _, _, rid in recipients], commit)
    body = body_nonce + xchacha20poly1305_seal(k, body_nonce, e_pt, aad)
    rec_out = []
    for v, nonce, rid in recipients:
        _, b = box_entry(v["seed"], v["eseed"], nonce, device_fields(e_family, e_version, rid), k)
        rec_out.append({"seed": v["seed"].hex(), "eseed": v["eseed"].hex(), "nonce": nonce.hex(),
                        "recipient_id": rid.hex(), "box": b.hex()})

    return {
        "comment": "Computed by scripts/xwing-second-reader.py from ADR 0013 Amendments 2 and 3 and the "
                   "fixed inputs of slice 3b-1.",
        "label": XWING_BOX_V1.hex(),
        "device": {"seed": v0["seed"].hex(), "eseed": v0["eseed"].hex(), "nonce": d_nonce.hex(),
                   "family": "sign-request", "version": 3, "recipient_id": d_id.hex(),
                   "plaintext": d_pt.hex(), "info": d_info.hex(), "box": d_box.hex()},
        "creation": {"seed": v1["seed"].hex(), "eseed": v1["eseed"].hex(), "nonce": c_nonce.hex(),
                     "version": 5, "kind": "r2", "from": 1, "to": 2,
                     "recipient_id": hashlib.sha256(c_pk).digest().hex(), "plaintext": c_pt.hex(),
                     "info": c_info.hex(), "box": c_box.hex()},
        "envelope": {"kind": e_kind, "family": e_family, "version": e_version, "body_key": k.hex(),
                     "body_nonce": body_nonce.hex(), "commit": commit.hex(), "body_aad": aad.hex(),
                     "plaintext": e_pt.hex(), "body": body.hex(), "recipients": rec_out},
    }


def _diff(expected, found, path: str) -> list:
    """Paths where two JSON values differ (the comment is free text and not compared)."""
    if isinstance(expected, dict) and isinstance(found, dict):
        out = []
        for key in sorted(set(expected) | set(found)):
            if key == "comment" and path == "":
                continue
            if key not in found:
                out.append(f"{path}.{key} missing")
            elif key not in expected:
                out.append(f"{path}.{key} unexpected")
            else:
                out += _diff(expected[key], found[key], f"{path}.{key}")
        return out
    if isinstance(expected, list) and isinstance(found, list):
        if len(expected) != len(found):
            return [f"{path} has {len(found)} entries, expected {len(expected)}"]
        return [p for i, (a, b) in enumerate(zip(expected, found)) for p in _diff(a, b, f"{path}[{i}]")]
    return [] if expected == found and type(expected) is type(found) else [f"{path} differs"]


def envelope_from(e: dict, drop: bytes = b"") -> dict:
    return {"kind": e["kind"], "body": bytes.fromhex(e["body"]), "commit": bytes.fromhex(e["commit"]),
            "boxes": {bytes.fromhex(r["recipient_id"]): bytes.fromhex(r["box"])
                      for r in e["recipients"] if bytes.fromhex(r["recipient_id"]) != drop}}


def open_konclave(k: dict) -> list:
    """Open the device and creation boxes and the envelope for every recipient, from the file's own
    values; the failures found."""
    problems = []
    d = k["device"]
    pt, why = open_box(bytes.fromhex(d["seed"]), XWING_BOX_V1,
                       device_fields(d["family"], d["version"], bytes.fromhex(d["recipient_id"])),
                       bytes.fromhex(d["box"]))
    if pt is None or pt.hex() != d["plaintext"]:
        problems.append(f"device box does not open ({why})")
    c = k["creation"]
    c_seed = bytes.fromhex(c["seed"])
    pt, why = open_box(c_seed, XWING_BOX_V1,
                       creation_fields(c["version"], public_key(c_seed), c["kind"], c["from"], c["to"]),
                       bytes.fromhex(c["box"]))
    if pt is None or pt.hex() != c["plaintext"]:
        problems.append(f"creation box does not open ({why})")
    e = k["envelope"]
    env = envelope_from(e)
    for i, r in enumerate(e["recipients"]):
        pt, why = open_envelope(bytes.fromhex(r["seed"]), bytes.fromhex(r["recipient_id"]),
                                e["family"], e["version"], env)
        if pt is None or pt.hex() != e["plaintext"]:
            problems.append(f"envelope does not open for recipient {i} ({why})")
    return problems


def run_konclave(found, neutral: list) -> int:
    if found is None:
        print("box-konclave.json: MISSING (the Rust vector has not landed); "
              "compare it later with --konclave-expected")
        return 1
    problems = _diff(konclave_expected(neutral), found, "") + open_konclave(found)
    print("box-konclave.json: " + ("ok" if not problems else "MISMATCH " + ", ".join(problems)))
    return 1 if problems else 0


def self_test_konclave(neutral: list) -> int:
    """Run on the vector this reader computes, so it does not need the Rust file."""
    missed = 0
    k = konclave_expected(neutral)
    if open_konclave(k):
        print("self-test: the computed Konclave vector does not open: " + ", ".join(open_konclave(k)))
        missed += 1
    e = k["envelope"]
    a = e["recipients"][0]
    a_seed, a_id = bytes.fromhex(a["seed"]), bytes.fromhex(a["recipient_id"])

    def flip(hexstr: str, where: int) -> bytes:
        b = bytearray.fromhex(hexstr)
        b[where] ^= 0x01
        return bytes(b)

    def must_refuse(what: str, env: dict, family=e["family"], version=e["version"]):
        nonlocal missed
        pt, why = open_envelope(a_seed, a_id, family, version, env)
        if pt is not None or why != "tampered":
            print(f"self-test: {what} was not refused as tampered ({why})")
            missed += 1

    base = envelope_from(e)
    must_refuse("a changed commit byte", {**base, "commit": flip(e["commit"], 5)})
    must_refuse("a changed kind", {**base, "kind": e["kind"][:-1] + "4"})
    # Not decisive alone: an empty kind also fails the body tag. The non-ASCII case below is.
    must_refuse("an empty kind", {**base, "kind": ""})
    for fields in (lambda: device_fields(e["family"], 0, a_id),
                   lambda: creation_fields(0, b"k", "r2", 1, 2)):
        try:
            fields()
            print("self-test: a version 0 was accepted")
            missed += 1
        except ValueError:
            pass
    if open_envelope(a_seed, a_id, e["family"], 0, base)[1] != "context":
        print("self-test: an envelope opened at version 0 is not a caller error")
        missed += 1
    must_refuse("a non-ASCII kind", {**base, "kind": e["kind"] + "\u00e9"})
    must_refuse("a short box", {**base, "boxes": {**base["boxes"], a_id: base["boxes"][a_id][:1100]}})
    must_refuse("a short body", {**base, "body": base["body"][:NONCE_LEN]})
    must_refuse("a changed box byte", {**base, "boxes": {**base["boxes"], a_id: flip(a["box"], -3)}})
    must_refuse("a changed body byte", {**base, "body": flip(e["body"], NONCE_LEN + 2)})
    must_refuse("a changed body nonce byte", {**base, "body": flip(e["body"], 0)})
    other = bytes.fromhex(e["recipients"][1]["recipient_id"])
    must_refuse("a recipient id dropped from the set", envelope_from(e, drop=other))
    must_refuse("another family", base, family="ufvk-answer")
    must_refuse("another version", base, version=e["version"] + 1)
    # A commit to another key, with the body re-sealed under K and the AAD of that commit, so the body
    # tag verifies: only the commit check can refuse it.
    other_commit = body_commit(bytes(32))
    k_bytes, nonce = bytes.fromhex(e["body_key"]), bytes.fromhex(e["body_nonce"])
    resealed = nonce + xchacha20poly1305_seal(
        k_bytes, nonce, bytes.fromhex(e["plaintext"]),
        body_aad(e["kind"], list(base["boxes"].keys()), other_commit))
    pt, why = open_envelope(a_seed, a_id, e["family"], e["version"],
                            {**base, "commit": other_commit, "body": resealed})
    if pt is not None or why != "tampered":
        print("self-test: a commit to another key, body tag valid, was not refused as tampered")
        missed += 1

    # The layout of info and of the body AAD, written out here by hand from Amendments 2 and 3 rather
    # than through enc(), so the sealer and the opener cannot agree on a wrong layout by sharing it.
    hand_info = ("00000016" + "konclave-xwing-box-v1".encode().hex() + "00"
                 + "0000000c" + "sign-request".encode().hex()
                 + "00000004" + "00000003"
                 + "00000020" + "".join(f"{i:02x}" for i in range(0x20, 0x40))
                 + "00000008" + "2e816deebcd76c5c")  # fp of v0, the worked example of Amendment 2
    if k["device"]["info"] != hand_info:
        print("self-test: the device info differs from the hand-written layout")
        missed += 1
    hand_aad = ("00000013" + "net-sign-request-v3".encode().hex()
                + "00000020" + "".join(f"{i:02x}" for i in range(0x00, 0x20))   # B sorts first
                + "00000020" + "".join(f"{i:02x}" for i in range(0x20, 0x40))   # then A
                + "00000020" + e["commit"])
    if e["body_aad"] != hand_aad:
        print("self-test: the body AAD differs from the hand-written layout (sorted ids)")
        missed += 1
    hand_creation_tail = ("00000008" + "creation".encode().hex() + "00000004" + "00000005"
                          + "00000020" + k["creation"]["recipient_id"]
                          + "00000002" + "r2".encode().hex()
                          + "00000002" + "0001" + "00000002" + "0002"
                          + "00000008" + k["creation"]["recipient_id"][:16])
    if k["creation"]["info"] != hand_info[:8 + 44] + hand_creation_tail:
        print("self-test: the creation info differs from the hand-written layout")
        missed += 1
    if hashlib.sha256(BODY_COMMIT_V1 + k_bytes).hexdigest() != e["commit"] or len(BODY_COMMIT_V1) != 24:
        print("self-test: the commit is not SHA-256 of the 24-byte domain and K")
        missed += 1

    d = k["device"]
    d_seed = bytes.fromhex(d["seed"])
    pt, _ = open_box(d_seed, XWING_BOX_V1,
                     device_fields(d["family"], d["version"] + 1, bytes.fromhex(d["recipient_id"])),
                     bytes.fromhex(d["box"]))
    if pt is not None:
        print("self-test: the device box opened under a changed version")
        missed += 1
    c = k["creation"]
    c_seed = bytes.fromhex(c["seed"])
    pt, _ = open_box(c_seed, XWING_BOX_V1,
                     creation_fields(c["version"], public_key(c_seed), c["kind"], c["to"], c["from"]),
                     bytes.fromhex(c["box"]))
    if pt is not None:
        print("self-test: the creation box opened with from and to swapped")
        missed += 1
    # The comparison with the Rust file must also see a changed value.
    changed = json.loads(json.dumps(k))
    changed["envelope"]["body_aad"] = flip(changed["envelope"]["body_aad"], -1).hex()
    if not _diff(k, changed, ""):
        print("self-test: a changed body_aad in the file would not be caught")
        missed += 1
    return missed
def check(v: dict) -> list:
    """The fields of one vector this reader disagrees with."""
    seed, eseed = bytes.fromhex(v["seed"]), bytes.fromhex(v["eseed"])
    bad = []
    if v["sk"] != v["seed"]:
        bad.append("sk")
    if public_key(seed).hex() != v["pk"]:
        bad.append("pk")
    ct, ss = encapsulate(bytes.fromhex(v["pk"]), eseed)
    if ct.hex() != v["ct"]:
        bad.append("ct")
    if ss.hex() != v["ss"]:
        bad.append("ss (encapsulate)")
    if decapsulate(seed, bytes.fromhex(v["ct"])).hex() != v["ss"]:
        bad.append("ss (decapsulate)")
    return bad


def run(vectors: dict) -> int:
    failures = 0
    for name, vs in vectors.items():
        if len(vs) != 3:
            print(f"{name}: expected 3 vectors, found {len(vs)}")
            failures += 1
        for i, v in enumerate(vs):
            bad = check(v)
            print(f"{name} #{i}: {'ok' if not bad else 'MISMATCH ' + ', '.join(bad)}")
            failures += bool(bad)
    return failures


def self_test(vectors: dict) -> int:
    """Every field, changed by one bit in one vector, must be caught."""
    missed = 0
    v0 = vectors[FILES[0]][0]
    for field in ("pk", "ct", "ss"):
        b = bytearray.fromhex(v0[field])
        b[len(b) // 2] ^= 1
        if not check({**v0, field: b.hex()}):
            print(f"self-test: a changed {field} was not caught")
            missed += 1
    print(f"self-test: {'ok' if not missed else 'FAILED'}")
    return missed


def load(name: str):
    """A vector file, refused unless it hashes to its line in SHA256SUMS (the one list of hashes
    the Rust tests and the wasm32 run read too)."""
    sums = dict(reversed(l.split("  ", 1)) for l in (VECTORS / "SHA256SUMS").read_text().splitlines())
    data = (VECTORS / name).read_bytes()
    if name not in sums:
        raise SystemExit(f"{name} is not in SHA256SUMS")
    if hashlib.sha256(data).hexdigest() != sums[name]:
        raise SystemExit(f"{name}: hash does not match SHA256SUMS")
    return json.loads(data)


KONCLAVE_FILE = "box-konclave.json"


def main() -> int:
    args = sys.argv[1:]
    if "--konclave-expected" in args:
        neutral = load("box-neutral.json")["vectors"]
        print(json.dumps(konclave_expected(neutral), indent=1))
        return 0
    vectors = {f: load(f) for f in FILES}
    boxes = {f: load(f) for f in BOX_FILES if f != KONCLAVE_FILE}
    konclave = load(KONCLAVE_FILE) if (VECTORS / KONCLAVE_FILE).exists() else None
    neutral = boxes["box-neutral.json"]["vectors"]
    failures = run(vectors) + run_boxes(boxes) + run_konclave(konclave, neutral)
    if "--self-test" in args:
        failures += self_test(vectors)
        box_missed = self_test_neutral(boxes) + self_test_konclave(neutral)
        print(f"self-test (boxes): {'ok' if not box_missed else 'FAILED'}")
        failures += box_missed
    print("all vectors agree" if not failures else f"{failures} failure(s)")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
