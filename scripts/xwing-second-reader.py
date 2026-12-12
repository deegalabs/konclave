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
# It also opens the box vectors (box-neutral.json, box-refusal.json): HKDF-SHA256 from RFC 5869 over
# the standard library's HMAC, and XChaCha20-Poly1305 written here from RFC 8439 and
# draft-irtf-cfrg-xchacha-03. The box layout and the order of the derivation inputs (the label and each
# field length-prefixed, the fingerprint last) follow crates/xwing-box/src/lib.rs: this reader checks
# the primitives independently, not that layout, which it shares with the Rust by construction. The
# layout is held instead by a hand-written `info` literal in crates/xwing-box/tests/sealed_box.rs.
#
# Requirements: Python 3.9+ and kyber-py 1.0.1, installed by hash:
#   python3 -m venv .venv-xwing
#   .venv-xwing/bin/pip install --require-hashes --no-deps -r scripts/xwing-second-reader.requirements.txt
#   .venv-xwing/bin/python -I scripts/xwing-second-reader.py
# Exit status 0 when every vector matches, 1 otherwise. `--self-test` also checks that a changed byte
# in a vector is caught, so the comparison cannot pass by comparing nothing.
import hashlib
import hmac
import json
import sys
from pathlib import Path

from kyber_py.ml_kem import ML_KEM_768

VECTORS = Path(__file__).resolve().parent.parent / "crates" / "xwing-box" / "tests" / "vectors"
FILES = ("xwing-draft06.json", "xwing-draft11.json")
BOX_FILES = ("box-neutral.json", "box-refusal.json")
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


# ---- the box (ADR 0013, D-B) ----
XWING_CT, FP, NONCE, TAG = MLKEM_CT + 32, 8, 24, 16


def encode_fields(label: bytes, fields: list) -> bytes:
    return b"".join(len(f).to_bytes(4, "big") + f for f in [label] + fields)


def open_box(seed: bytes, label: bytes, fields: list, box: bytes):
    """(plaintext, None) or (None, refusal), with the refusals in the crate's order of checks."""
    if not label:
        return None, "empty_label"
    if len(box) < XWING_CT + FP + NONCE + TAG:
        return None, "length"
    ct, fp = box[:XWING_CT], box[XWING_CT:XWING_CT + FP]
    nonce, body = box[XWING_CT + FP:XWING_CT + FP + NONCE], box[XWING_CT + FP + NONCE:]
    _, dk_m, sk_x, pk_x = expand(seed)
    own_fp = hashlib.sha256(public_key(seed)).digest()[:FP]
    ss_x = x25519(sk_x, ct[MLKEM_CT:])
    if ss_x == bytes(32):
        return None, "small_order"
    ss = combiner(ML_KEM_768.decaps(dk_m, ct[:MLKEM_CT]), ss_x, ct[MLKEM_CT:], pk_x)
    # The key comes from this seed's own fingerprint; a box naming another key is refused.
    if fp != own_fp:
        return None, "tampered"
    key = hkdf_sha256(ss, encode_fields(label, fields + [own_fp]))
    pt = xchacha20poly1305_open(key, nonce, body)
    return (pt, None) if pt is not None else (None, "tampered")


def _hexes(v: dict) -> tuple:
    return bytes.fromhex(v["seed"]), bytes.fromhex(v["label"]), [bytes.fromhex(f) for f in v["fields"]]


def check_box(v: dict) -> list:
    """What this reader disagrees with in one neutral box vector."""
    seed, label, fields = _hexes(v)
    box, bad = bytes.fromhex(v["box"]), []
    pk = public_key(seed)
    ct, _ = encapsulate(pk, bytes.fromhex(v["eseed"]))
    if box[:XWING_CT] != ct:
        bad.append("ciphertext")
    if box[XWING_CT + FP:XWING_CT + FP + NONCE].hex() != v["nonce"]:
        bad.append("nonce")
    pt, why = open_box(seed, label, fields, box)
    if pt is None or pt.hex() != v["plaintext"]:
        bad.append(f"open ({why})")
    return bad


def check_refusal(v: dict) -> list:
    seed, label, fields = _hexes(v)
    pt, why = open_box(seed, label, fields, bytes.fromhex(v["box"]))
    return [] if pt is None and why == v["refusal"] else [f"got {why or 'an open'}"]


def run_boxes(boxes: dict) -> int:
    failures = 0
    neutral, refusal = boxes[BOX_FILES[0]]["vectors"], boxes[BOX_FILES[1]]["vectors"]
    if len(neutral) != 3 or len(refusal) != 11:
        print(f"box vectors: expected 3 and 11, found {len(neutral)} and {len(refusal)}")
        failures += 1
    for i, v in enumerate(neutral):
        bad = check_box(v)
        print(f"box #{i}: {'ok' if not bad else 'MISMATCH ' + ', '.join(bad)}")
        failures += bool(bad)
    for v in refusal:
        bad = check_refusal(v)
        print(f"refusal {v['name']}: {'ok' if not bad else 'MISMATCH ' + ', '.join(bad)}")
        failures += bool(bad)
    return failures


def self_test_boxes(boxes: dict) -> int:
    """A changed byte in a neutral box, a changed expected plaintext, a box naming another key, or a
    changed expected refusal, must be caught."""
    missed = 0
    v0, r0 = boxes[BOX_FILES[0]]["vectors"][0], boxes[BOX_FILES[1]]["vectors"][-1]
    b = bytearray.fromhex(v0["box"])
    b[-1] ^= 1
    if not check_box({**v0, "box": b.hex()}):
        print("self-test: a changed box was not caught")
        missed += 1
    if not check_box({**v0, "plaintext": "00" + v0["plaintext"]}):
        print("self-test: a changed plaintext was not caught")
        missed += 1
    # The forged vector must still be a forgery: its fingerprint names another key, and its tag is
    # valid for a key derived from that fingerprint, so only refusing the wire fingerprint stops it.
    forged = next(r for r in boxes[BOX_FILES[1]]["vectors"] if r["name"].startswith("fingerprint of"))
    seed, label, fields = _hexes(forged)
    box = bytes.fromhex(forged["box"])
    ct, wire_fp = box[:XWING_CT], box[XWING_CT:XWING_CT + FP]
    nonce, body = box[XWING_CT + FP:XWING_CT + FP + NONCE], box[XWING_CT + FP + NONCE:]
    _, dk_m, sk_x, pk_x = expand(seed)
    ss = combiner(ML_KEM_768.decaps(dk_m, ct[:MLKEM_CT]), x25519(sk_x, ct[MLKEM_CT:]), ct[MLKEM_CT:], pk_x)
    if wire_fp == hashlib.sha256(public_key(seed)).digest()[:FP]:
        print("self-test: the forged vector names the recipient's own fingerprint")
        missed += 1
    if xchacha20poly1305_open(hkdf_sha256(ss, encode_fields(label, fields + [wire_fp])), nonce, body) is None:
        print("self-test: the forged vector's tag is not valid for its own fingerprint")
        missed += 1
    if open_box(seed, label, fields, box) != (None, "tampered"):
        print("self-test: the forged fingerprint was not refused as tampered")
        missed += 1
    if not check_refusal({**r0, "refusal": "tampered"}):
        print("self-test: a changed refusal was not caught")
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


def main() -> int:
    vectors = {f: load(f) for f in FILES}
    boxes = {f: load(f) for f in BOX_FILES}
    failures = run(vectors) + run_boxes(boxes)
    if "--self-test" in sys.argv[1:]:
        failures += self_test(vectors) + self_test_boxes(boxes)
    print("all vectors agree" if not failures else f"{failures} failure(s)")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
