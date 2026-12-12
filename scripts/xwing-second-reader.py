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
# Requirements: Python 3.9+ and kyber-py 1.0.1, installed by hash:
#   python3 -m venv .venv-xwing
#   .venv-xwing/bin/pip install --require-hashes --no-deps -r scripts/xwing-second-reader.requirements.txt
#   .venv-xwing/bin/python -I scripts/xwing-second-reader.py
# Exit status 0 when every vector matches, 1 otherwise. `--self-test` also checks that a changed byte
# in a vector is caught, so the comparison cannot pass by comparing nothing.
import hashlib
import json
import sys
from pathlib import Path

from kyber_py.ml_kem import ML_KEM_768

VECTORS = Path(__file__).resolve().parent.parent / "crates" / "xwing-box" / "tests" / "vectors"
FILES = ("xwing-draft06.json", "xwing-draft11.json")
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
    failures = run(vectors)
    if "--self-test" in sys.argv[1:]:
        failures += self_test(vectors)
    print("all vectors agree" if not failures else f"{failures} failure(s)")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
