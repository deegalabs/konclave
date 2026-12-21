/* tslint:disable */
/* eslint-disable */

/**
 * Coordinator (JS): accumulates the public wire material and produces the signature.
 */
export class Coordinator {
    free(): void;
    [Symbol.dispose](): void;
    addCommitment(id: Uint8Array, commitment: Uint8Array): void;
    addShare(id: Uint8Array, share: Uint8Array): void;
    aggregate(): Uint8Array;
    /**
     * REAL-TRANSACTION path: aggregate the accumulated shares under the given Orchard randomizer
     * (alpha) instead of the seed. The message must be the shielded sighash and the shares must
     * have been produced by `participantRound2WithRandomizer` with the SAME alpha.
     */
    aggregateWithRandomizer(randomizer: Uint8Array): Uint8Array;
    /**
     * Does this one share verify, for this signer, in this package, under this randomizer
     * (alpha)? Throws when it does not, or is not a share at all. Ask it of every share before
     * `addShare`: one that fails never takes the signer's place.
     */
    checkShare(id: Uint8Array, share: Uint8Array, randomizer: Uint8Array): void;
    constructor(group_vk: Uint8Array, pubkeys: Uint8Array, message: Uint8Array);
    /**
     * Build the signing package + randomizer seed (both public). Returns nothing; read via getters.
     */
    prepare(): void;
    seed(): Uint8Array;
    signingPackage(): Uint8Array;
    verify(sig: Uint8Array): boolean;
    /**
     * Verify a group signature under the key re-randomized by the given alpha - the exact check
     * an Orchard spend passes on-chain.
     */
    verifyWithRandomizer(randomizer: Uint8Array, sig: Uint8Array): boolean;
}

/**
 * One device's side of creating a vault (version 2). A thin wrapper over
 * `creation::Creation`: every rule lives there. JS passes the relay's messages in and shows
 * the code; it never holds a round-2 package in the clear or seals to a key itself.
 */
export class CreationSession {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * `counted`, `secretDiffers` or `invalid`.
     */
    addCertificate(from: number, sealed: Uint8Array, proof_key: Uint8Array, read_key: Uint8Array, cp: number): string;
    addMember(seat: number, enc_pub: Uint8Array, name: string, commit: Uint8Array): void;
    addReveal(seat: number, r1: Uint8Array, nonce: Uint8Array): void;
    addRound2(from: number, sealed: Uint8Array): boolean;
    allCommitted(): boolean;
    certificatesComplete(): boolean;
    code(): string | undefined;
    confirm(code: string): void;
    done(): boolean;
    freeze(room: Uint8Array, governance: string, vault_name: string, creator_name: string, creator_seat: number): string;
    groupVk(): Uint8Array;
    keyPackage(): Uint8Array;
    myCommitment(): Uint8Array;
    myNonce(): Uint8Array;
    myRound1(): Uint8Array;
    constructor(device: DeviceKey, my_seat: number, n: number, t: number, my_name: string);
    openFromSeat(from: number, sealed: Uint8Array): Uint8Array;
    /**
     * Round 2. Returns, for each other seat, `[to_hi, to_lo, ...sealed box]` flattened into one
     * array per seat inside a JS array.
     */
    part2(): Array<any>;
    pinBundleJson(): string;
    pkpDigest(): Uint8Array;
    pubkeys(): Uint8Array;
    sealToSeat(to: number, payload: Uint8Array): Uint8Array;
    /**
     * This seat's certificate, sealed under the proof key, for its `done`.
     */
    sealedCertificate(read_key: Uint8Array, proof_key: Uint8Array, cp: number): Uint8Array;
}

/**
 * A device's long-term encryption keypair for the confidential channel (round-2 sealing).
 * The public half rides in the invite; the secret half never leaves the device.
 */
export class DeviceKey {
    free(): void;
    [Symbol.dispose](): void;
    static fromSecret(bytes: Uint8Array): DeviceKey;
    /**
     * This device's PERSISTENT comms identity for a vault, derived from its FROST share
     * (serialized KeyPackage). Reproduced on every unlock with nothing stored (#63). The
     * public half (`publicBytes`) is what the device registers so the helper can seal to it.
     */
    static fromShare(key_package: Uint8Array): DeviceKey;
    constructor();
    /**
     * Open a package sealed to this device. Errors on a wrong key or any tampering.
     */
    open(sealed: Uint8Array, aad: Uint8Array): Uint8Array;
    publicBytes(): Uint8Array;
    /**
     * Read a signing request addressed to this device: the ONE reader of every wire it comes
     * on (v2, v1 sealed, v1 plaintext), in `konclave_seal::sign_request::read`. Errors on
     * another device's request, any tampering, another kind, and anything the strict decode
     * refuses; the message is then passed over. The thrown message starts with `[category] `
     * (`not-a-request`, `no-box`, `tampered`, `malformed`, `update`), decided in Rust, for the log. What it returns is unauthenticated: anyone who
     * can write to the room can post a v1, and anyone who can read the wire can seal a v2 to
     * this device. The signer recomputes the sighash from the PCZT, checks the PCZT against
     * its own armed proposal, and decides from that proposal, never from this request,
     * whether a content hash is required.
     */
    readSignRequest(wire: string): SignRequestRead;
    /**
     * Read the viewing-key answer, opening it with this device if it is sealed: the one reader,
     * `konclave_seal::ufvk::read_answer`.
     */
    readUfvkAnswer(wire: string): UfvkAnswerRead;
}

/**
 * A device's stateful DKG session. Round 1 runs on construction; JS then exchanges the
 * wire bytes over the relay and calls part2/part3. SecretPackages never leave this struct.
 */
export class DkgSession {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Accept another member's round-1 package (public). Our own id is ignored.
     */
    addRound1(sender_id: Uint8Array, pkg: Uint8Array): void;
    /**
     * Accept a round-2 package addressed to me (already opened via DeviceKey.open),
     * keyed by the SENDER's id.
     */
    addRound2(sender_id: Uint8Array, pkg: Uint8Array): void;
    /**
     * The vault's identity: the 32-byte group verifying key. Every honest device derives
     * the SAME value - the UI shows it so both tabs can confirm they built one vault.
     */
    groupVk(): Uint8Array;
    keyPackage(): Uint8Array;
    myId(): Uint8Array;
    /**
     * Round 1 on construction: keeps the round-1 secret local, exposes the public package.
     */
    constructor(my_id: Uint8Array, max_signers: number, min_signers: number);
    /**
     * Round 2: consume the round-1 secret + collected round-1 packages. Produces one
     * round-2 package per recipient (read via round2Count/Recipient/Package). Each is
     * SECRET → JS must sealTo its recipient before it touches the relay.
     */
    part2(): void;
    /**
     * Round 3: combine everything into this device's share + the shared group key.
     */
    part3(): void;
    pubkeys(): Uint8Array;
    round1Package(): Uint8Array;
    round2Count(): number;
    round2Package(i: number): Uint8Array;
    round2Recipient(i: number): Uint8Array;
}

/**
 * The recovering member: collect the helpers' sigmas and combine them into the repaired
 * KeyPackage (validated against the group's public share). Runs entirely on this device.
 */
export class RecoveryCombiner {
    free(): void;
    [Symbol.dispose](): void;
    addSigma(sigma: Uint8Array): void;
    /**
     * Combine → the repaired KeyPackage bytes. Errors if the result doesn't match the group.
     */
    keyPackage(): Uint8Array;
    constructor(lost_id: Uint8Array, pubkeys: Uint8Array);
}

/**
 * A helper's recovery session. Register the helper set (including self), compute the
 * per-recipient deltas (round 1), then sum the deltas received into this helper's sigma
 * (round 2). The helper's own KeyPackage stays local; only deltas/sigma cross the wire.
 */
export class RecoveryHelper {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Register a helper's identifier - call once per helper seat, INCLUDING this one.
     */
    addHelper(id: Uint8Array): void;
    /**
     * Collect a delta (already opened) addressed to me, from any helper.
     */
    addIncomingDelta(delta: Uint8Array): void;
    /**
     * Round 1: produce one delta per helper (read via deltaCount/deltaRecipient/delta).
     */
    computeDeltas(): void;
    delta(i: number): Uint8Array;
    deltaCount(): number;
    deltaRecipient(i: number): Uint8Array;
    constructor(my_key_package: Uint8Array, lost_id: Uint8Array);
    /**
     * Round 2: sum the received deltas into this helper's sigma bytes (sealed to the member).
     */
    sigma(): Uint8Array;
}

/**
 * Participant round-1 output: nonces stay on THIS device; commitment goes to the relay.
 */
export class Round1 {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    commitment(): Uint8Array;
}

/**
 * A signing request as this device read it: the sighash, the content hash (a v2 only), the
 * PCZT, and whether it came sealed.
 */
export class SignRequestRead {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    readonly content: Uint8Array | undefined;
    readonly pczt: Uint8Array;
    readonly sealed: boolean;
    readonly sighash: Uint8Array;
}

/**
 * Test-only trusted-dealer 2-of-3, so JS can drive a ceremony end-to-end. The product
 * uses DKG; the key packages here stand in for the unlocked device shares.
 */
export class TestVault {
    free(): void;
    [Symbol.dispose](): void;
    groupVk(): Uint8Array;
    id(i: number): Uint8Array;
    key_package(i: number): Uint8Array;
    constructor();
    pubkeys(): Uint8Array;
}

/**
 * The viewing-key answer as this build read it, decided in `konclave_seal::ufvk::read_answer`:
 * `kind` is "plain", "sealed", "update" or "refused"; `ufvk` and `birthday` are set for the
 * first two, and `code` for a refusal ("no-device", "no-box", "tampered", "malformed").
 */
export class UfvkAnswerRead {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * A block height, which Rust has already checked is one (at most 2^53 - 1).
     */
    readonly birthday: number | undefined;
    readonly code: string | undefined;
    readonly kind: string;
    readonly ufvk: string | undefined;
}

/**
 * What a new transaction is for an approval this device already signed (`approval_decision`),
 * with the DEVICE's own clock read here. `signed` is this device's record as
 * `"sighash:expiry[:branch],..."` (no branch = NU6.3); the answer is JSON `{"kind":
 * "first"|"same"|"afterExpiry"|"second", "firstExpiry"?: number, "untilUnix"?: number|null, "untilHeight"?: number|null,
 * "byEpoch"?: boolean}`. A
 * malformed entry, or a branch this build does not know, is an error, never skipped: a record
 * that cannot be read must not read as "nothing signed".
 */
export function approvalDecision(signed: string, sighash: string): string;

/**
 * Does this saved key package belong to this seat of this vault, against the group's public
 * package? Throws a short code (`malformed`, `not-this-seat`, `not-this-vault`,
 * `not-this-quorum`, `share-does-not-derive`, `package-inconsistent`) and never key material. The device runs it on
 * every import and every unlock; the rule is `recovery::check_share_bundle`.
 */
export function checkShareBundle(key_package: Uint8Array, pubkeys: Uint8Array, seat: number, group_key: Uint8Array, t: number, n: number): void;

/**
 * Whether this viewing key is the vault's for this device: the check `readForSigning` makes
 * of the key it is given (`checked_fvk`), on its own, so a caller decides what to keep by the
 * reading's own rule. Throws a refusal starting with `[viewingkeywrong]` or `[receivers]`.
 */
export function checkViewingKey(ufvk: string, group_vk: Uint8Array, receivers?: string[] | null): void;

/**
 * Every output of a proven PCZT as a JSON array of `{"address": string|null, "value":
 * number|null, "recipient": hex|null, "memo": string|null}`, each checked against its note
 * commitment (see `readPayment`, which this is the outputs of). Values are zatoshis.
 */
export function describeOutputs(pczt: Uint8Array): string;

/**
 * What the vault can do with a destination: `shielded`, `transparent`, or the refusal's code.
 * The screen's only reader of an address (#1187); see `pczt_bridge::destination_code`.
 */
export function destinationVerdict(address: string): string;

/**
 * This device's Ed25519 write-verifying key for a vault, hex (#288 / ADR-0011 D1).
 *
 * Derived from the FROST share under its own HKDF label, so it is reproduced on every unlock
 * with nothing stored. This PUBLIC half is what the device registers with the helper; the
 * secret half is derived on demand inside WASM to sign, and is never returned to JS.
 */
export function deviceWritePubHex(key_package: Uint8Array): string;

/**
 * The fee a screen shows and reserves for a payment to `destinations`, in zatoshis, read from the
 * one rule (`konclave_seal::epochs`, ZIP 2009) with this device's clock. `0` when the clock
 * confirms no window: the caller treats that as unknown and blocks, never as a default.
 */
export function estimatedFeeZat(destinations: number): number;

/**
 * Read the `(action_index, alpha)` randomizers of the real Orchard spends from a proven PCZT.
 * Returns a flat buffer of 36-byte records: u32-LE index then 32-byte alpha.
 */
export function extractRandomizers(pczt: Uint8Array, group_vk: Uint8Array): Uint8Array;

/**
 * The height from which this build accepts the lower marginal fee (ZIP 2009), read from the era
 * table in `konclave_seal::epochs`; `undefined` when no era of the table does. What the device
 * reports to its vault's coordinator as `fee_from`: never a number typed in the app.
 */
export function feeFrom(): number | undefined;

/**
 * The highest scan floor a vault first recorded at `created_ms` (the record's `createdAt`, in
 * milliseconds) may carry, from the one rule (`konclave_seal::epochs::Table::floor_ceiling`).
 * `-1` for a time before Orchard (a record stamped 0 or damaged): no ceiling to give.
 */
export function floorCeiling(created_ms: number): number;

/**
 * The versions a writer of a family emits today, from the same registry (empty for a family this
 * build does not have).
 */
export function formatProduces(family: string): Uint32Array;

/**
 * Whether this build opens a version of a sealed or stored format: "open", "newer" (made by a
 * later Konclave) or "unknown". `family` is one of "sign-request", "ufvk-answer", "vault-export",
 * "vault-record", "local-store", "prf-wrap"; the list itself is `konclave_seal::formats`. The
 * version is taken as given: anything that is not a whole number in 0..=u32::MAX answers unknown.
 */
export function formatSupport(family: string, version: any): string;

/**
 * The 32-byte group verifying key of a saved `PublicKeyPackage` (the key the device signs
 * under), for confirming the key on record before it is used to read a transaction.
 */
export function groupKeyOfPackage(pubkeys: Uint8Array): Uint8Array;

/**
 * Deterministic identifier bytes for participant number `index` (1-based), so every device
 * agrees on who is who without a central registry.
 */
export function identifierBytes(index: number): Uint8Array;

/**
 * Apply FROST redpallas signatures to a proven PCZT and return the signed PCZT bytes.
 * `sighash` is the 32-byte shielded sighash; `sigs` is a flat buffer of 68-byte records:
 * u32-LE index then 64-byte signature.
 */
export function injectSigs(pczt: Uint8Array, sighash: Uint8Array, sigs: Uint8Array): Uint8Array;

/**
 * The most seats a vault may have, from the one place it is defined.
 */
export function maxSeats(): number;

/**
 * Participant device, round 1 (JS): from the local key-package bytes.
 */
export function participantRound1(kp_bytes: Uint8Array): Round1;

/**
 * Participant device, round 2 (JS): sign with the local nonces + seed. `message` is what this
 * device holds for itself; the share is refused unless the package signs exactly that.
 */
export function participantRound2(sp: Uint8Array, round1: Round1, kp_bytes: Uint8Array, seed: Uint8Array, message: Uint8Array): Uint8Array;

/**
 * Participant device, round 2 (JS), REAL-TRANSACTION path: sign with the given Orchard
 * randomizer (the 32-byte alpha from pczt_bridge.extractRandomizers) instead of a seed, so the
 * signature can be injected into the PCZT and broadcast.
 *
 * `message` is the sighash THIS device computed from its own copy of the transaction. The
 * share is refused unless the signing package signs exactly that message, so a device cannot
 * be handed a package built over something else.
 */
export function participantRound2WithRandomizer(sp: Uint8Array, round1: Round1, kp_bytes: Uint8Array, randomizer: Uint8Array, message: Uint8Array): Uint8Array;

/**
 * Recompute the ZIP-244 shielded sig_digest from THIS device's own proven PCZT, returning the
 * 32-byte sighash. The signing driver signs this value, never a sighash handed over the relay -
 * the on-device defence against the transaction-swap attack (issue #62 / ADR-0007 I2). Errors
 * if the PCZT is not a shielded-only v5/v6 transaction.
 */
export function pcztSighash(pczt: Uint8Array): Uint8Array;

/**
 * The digest of a saved package, as the coordinator's pin reports it.
 */
export function pkpDigestHex(pubkeys: Uint8Array, t: number, n: number): string;

/**
 * What this device signs on, as JSON: `{"outputs": [...], "feeZat", "actions", "sighash": hex,
 * "txid": hex, "expiry": number, "branch": number}`. `readPayment`'s reading plus the header checked against the
 * network this build signs for, with the DEVICE's own clock read here (never passed in by a
 * caller, never the coordinator's height). The one call a signing driver makes before its share
 * leaves; a refusal is an error starting with a bracketed code (`[expiry]`, `[network]`,
 * `[locktime]`, plus `readPayment`'s).
 *
 * `receivers` are the vault's own raw receivers as this device recorded them (hex, as
 * `uaReceiver` returns them), or `null` for a device that has none. They tell the reading which
 * zero-value output is the vault's own change; the gate refuses such a device anyway.
 *
 * `ufvk` is the vault's viewing key as this device holds or was served it, or `null`; `group_vk`
 * is this device's own group key. The key is checked against both and against `receivers`
 * (`checked_fvk`), and what the reading counts of the vault's spends is bound to it. With no
 * key a payment that spends any note of the vault is refused, whatever value the copy declares
 * for it (`[viewingkey]`); with the key, a spend whose value is left out is refused (`[commitment]`).
 */
export function readForSigning(pczt: Uint8Array, receivers: string[] | null | undefined, ufvk: string | null | undefined, group_vk: Uint8Array): string;

/**
 * What a proven PCZT pays, as a PREVIEW, as JSON: `{"outputs": [...as describeOutputs...],
 * "feeZat": number, "actions": number}`. Every output is checked against its note commitment,
 * its address label against the receiver it pays, each paying output opened for its memo, and
 * the fee bounded by ZIP 317. It is not what a device signs on (`readForSigning` is): it has no
 * viewing key to check the spends with, so it counts no spend and applies no bound on the
 * actions a payment may carry.
 * A refusal is an error whose message starts with a bracketed code (`[commitment]`, `[label]`,
 * `[undecryptable]`, `[fee]`, `[shape]`) so the caller can tell the member why.
 */
export function readPayment(pczt: Uint8Array): string;

/**
 * Read the viewing-key answer with no device key: the plaintext of an unmigrated vault reads, a
 * sealed answer is refused ("no-device") and a newer one is "update".
 */
export function readUfvkAnswerNoDevice(wire: string): UfvkAnswerRead;

/**
 * Whether two names are one member's, by the rule votes are counted by.
 */
export function sameMember(a: string, b: string): boolean;

/**
 * Encrypt a body ONCE under a raw 32-byte key (hybrid sealing, #63): the helper seals the key to
 * each device, so the SignRequest wire stays flat in the signer count. Exposed for parity/tests.
 */
export function sealBody(key: Uint8Array, plaintext: Uint8Array): Uint8Array;

/**
 * Seal `plaintext` to a recipient's 32-byte public key (used on each round-2 package so the
 * relay only ever carries ciphertext). `aad` binds context (sender+recipient) into the tag.
 */
export function sealTo(recipient_pub: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Uint8Array;

/**
 * A seat's certificate again from what the device saved, for registering after an unlock.
 */
export function seatCertificateFromBundle(key_package: Uint8Array, pubkeys: Uint8Array, seat: number, t: number, n: number, cp: number, read_key: Uint8Array): string;

/**
 * Browser self-test: runs a full FROST ceremony, touches the Orchard + digest surfaces.
 * Returns "OK: …" or "ERR: …". Proves the assembled module runs in a real browser.
 */
export function selftest(): string;

/**
 * Sign a signing-room message with this device's share (room-auth, #392). 64-byte signature.
 * Domain-separated so it can never be a transaction spend-auth signature (see `room_auth`).
 */
export function signRoomMsg(key_package: Uint8Array, msg: Uint8Array): Uint8Array;

/**
 * Sign a governance write with this device's Ed25519 key (#288 / ADR-0011).
 *
 * It BUILDS the canonical message itself, from `konclave_seal::write_message` - the same
 * function the helper recomputes with. The bytes are therefore never assembled in TypeScript,
 * which is the whole point: a second implementation of the format could drift, and the failure
 * it produces in the field is "your vote was refused" with nothing pointing at the cause.
 *
 * `action` is "approve", "refuse" or "rename"; anything else is rejected here rather than
 * silently signed as something the helper will not recognise. `target` is the proposal id, or
 * `old\0new` for a rename.
 *
 * Returns the 64-byte signature as hex. The signing key exists only for this call and never
 * reaches JS.
 */
export function signWrite(key_package: Uint8Array, vault_id: string, action: string, target: string, seat: number, ts: number, nonce: string): string;

/**
 * Whether this address is exactly this one receiver.
 */
export function uaIsExactly(ua: string, receiver_hex: string): boolean;

/**
 * The raw Orchard receiver of a unified address, hex - the approved destination in the same
 * space as an output's `recipient`, so the money gate can compare them (#281).
 *
 * Errors for an address a shielded vault spend cannot pay. The caller must let that error
 * through rather than treating it as "no match": a gate that cannot decode what was approved
 * does not know what it is signing, and must refuse rather than guess in either direction.
 */
export function uaReceiver(ua: string): string;

/**
 * The height at which the last upgrade in this build's table activates (NU7 on mainnet). The app
 * reads it for the notice it shows before a payment: the same number the device and the
 * coordinator use, never one typed in the app.
 */
export function upgradeHeight(): number;

/**
 * What a vault's viewing key derives, checked against this device's own package. It takes the
 * package and not a string, so the key it is checked against is never the caller's to name.
 */
export function vaultReceivers(ufvk: string, pubkeys: Uint8Array): string;

/**
 * Verify a group signature against the vault's key - so EVERY device confirms the result
 * for itself, not on the coordinator's word. All inputs are public (signing package, seed,
 * message, signature); the share never enters.
 */
export function verifyRedpallas(group_vk: Uint8Array, sp: Uint8Array, seed: Uint8Array, message: Uint8Array, sig: Uint8Array): boolean;

/**
 * Verify a room message was signed by SEAT `seat`'s share (1-based), against the DKG
 * PublicKeyPackage every device holds (#392). The seat's identity is its `verifying_share` -
 * no trusted registry - so an outsider cannot forge a seat it does not hold the share for.
 */
export function verifyRoomSig(pubkeys: Uint8Array, seat: number, msg: Uint8Array, sig: Uint8Array): boolean;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_creationsession_free: (a: number, b: number) => void;
    readonly __wbg_devicekey_free: (a: number, b: number) => void;
    readonly __wbg_dkgsession_free: (a: number, b: number) => void;
    readonly __wbg_signrequestread_free: (a: number, b: number) => void;
    readonly __wbg_ufvkanswerread_free: (a: number, b: number) => void;
    readonly creationsession_addCertificate: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number, number];
    readonly creationsession_addMember: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number];
    readonly creationsession_addReveal: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly creationsession_addRound2: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly creationsession_allCommitted: (a: number) => number;
    readonly creationsession_certificatesComplete: (a: number) => number;
    readonly creationsession_code: (a: number) => [number, number];
    readonly creationsession_confirm: (a: number, b: number, c: number) => [number, number];
    readonly creationsession_done: (a: number) => number;
    readonly creationsession_freeze: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number, number, number];
    readonly creationsession_groupVk: (a: number) => [number, number];
    readonly creationsession_keyPackage: (a: number) => [number, number];
    readonly creationsession_myCommitment: (a: number) => [number, number];
    readonly creationsession_myNonce: (a: number) => [number, number];
    readonly creationsession_myRound1: (a: number) => [number, number];
    readonly creationsession_new: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly creationsession_openFromSeat: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly creationsession_part2: (a: number) => [number, number, number];
    readonly creationsession_pinBundleJson: (a: number) => [number, number, number, number];
    readonly creationsession_pkpDigest: (a: number) => [number, number, number, number];
    readonly creationsession_pubkeys: (a: number) => [number, number];
    readonly creationsession_sealToSeat: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly creationsession_sealedCertificate: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly deviceWritePubHex: (a: number, b: number) => [number, number];
    readonly devicekey_fromSecret: (a: number, b: number) => [number, number, number];
    readonly devicekey_fromShare: (a: number, b: number) => number;
    readonly devicekey_new: () => number;
    readonly devicekey_open: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly devicekey_publicBytes: (a: number) => [number, number];
    readonly devicekey_readSignRequest: (a: number, b: number, c: number) => [number, number, number];
    readonly devicekey_readUfvkAnswer: (a: number, b: number, c: number) => number;
    readonly dkgsession_addRound1: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly dkgsession_addRound2: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly dkgsession_groupVk: (a: number) => [number, number];
    readonly dkgsession_keyPackage: (a: number) => [number, number];
    readonly dkgsession_myId: (a: number) => [number, number];
    readonly dkgsession_new: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly dkgsession_part2: (a: number) => [number, number];
    readonly dkgsession_part3: (a: number) => [number, number];
    readonly dkgsession_pubkeys: (a: number) => [number, number];
    readonly dkgsession_round1Package: (a: number) => [number, number];
    readonly dkgsession_round2Count: (a: number) => number;
    readonly dkgsession_round2Package: (a: number, b: number) => [number, number];
    readonly dkgsession_round2Recipient: (a: number, b: number) => [number, number];
    readonly identifierBytes: (a: number) => [number, number, number, number];
    readonly maxSeats: () => number;
    readonly pkpDigestHex: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly readUfvkAnswerNoDevice: (a: number, b: number) => number;
    readonly sameMember: (a: number, b: number, c: number, d: number) => number;
    readonly sealBody: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly sealTo: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly seatCertificateFromBundle: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number, number, number];
    readonly signRoomMsg: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly signWrite: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => [number, number, number, number];
    readonly signrequestread_content: (a: number) => [number, number];
    readonly signrequestread_pczt: (a: number) => [number, number];
    readonly signrequestread_sealed: (a: number) => number;
    readonly signrequestread_sighash: (a: number) => [number, number];
    readonly uaIsExactly: (a: number, b: number, c: number, d: number) => number;
    readonly ufvkanswerread_birthday: (a: number) => [number, number];
    readonly ufvkanswerread_code: (a: number) => [number, number];
    readonly ufvkanswerread_kind: (a: number) => [number, number];
    readonly ufvkanswerread_ufvk: (a: number) => [number, number];
    readonly vaultReceivers: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly verifyRedpallas: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number, number];
    readonly verifyRoomSig: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
    readonly __wbg_coordinator_free: (a: number, b: number) => void;
    readonly __wbg_round1_free: (a: number, b: number) => void;
    readonly __wbg_testvault_free: (a: number, b: number) => void;
    readonly coordinator_addCommitment: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly coordinator_addShare: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly coordinator_aggregate: (a: number) => [number, number, number, number];
    readonly coordinator_aggregateWithRandomizer: (a: number, b: number, c: number) => [number, number, number, number];
    readonly coordinator_checkShare: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly coordinator_new: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
    readonly coordinator_prepare: (a: number) => [number, number];
    readonly coordinator_seed: (a: number) => [number, number];
    readonly coordinator_signingPackage: (a: number) => [number, number];
    readonly coordinator_verify: (a: number, b: number, c: number) => [number, number, number];
    readonly coordinator_verifyWithRandomizer: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly participantRound1: (a: number, b: number) => [number, number, number];
    readonly participantRound2: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number, number];
    readonly participantRound2WithRandomizer: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number, number];
    readonly round1_commitment: (a: number) => [number, number];
    readonly selftest: () => [number, number];
    readonly testvault_groupVk: (a: number) => [number, number];
    readonly testvault_id: (a: number, b: number) => [number, number];
    readonly testvault_key_package: (a: number, b: number) => [number, number];
    readonly testvault_new: () => [number, number, number];
    readonly testvault_pubkeys: (a: number) => [number, number];
    readonly approvalDecision: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly checkViewingKey: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly describeOutputs: (a: number, b: number) => [number, number, number, number];
    readonly destinationVerdict: (a: number, b: number) => [number, number];
    readonly estimatedFeeZat: (a: number) => number;
    readonly extractRandomizers: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly feeFrom: () => number;
    readonly floorCeiling: (a: number) => number;
    readonly formatProduces: (a: number, b: number) => [number, number];
    readonly formatSupport: (a: number, b: number, c: any) => [number, number];
    readonly groupKeyOfPackage: (a: number, b: number) => [number, number, number, number];
    readonly injectSigs: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly pcztSighash: (a: number, b: number) => [number, number, number, number];
    readonly readForSigning: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly readPayment: (a: number, b: number) => [number, number, number, number];
    readonly uaReceiver: (a: number, b: number) => [number, number, number, number];
    readonly upgradeHeight: () => number;
    readonly __wbg_recoverycombiner_free: (a: number, b: number) => void;
    readonly __wbg_recoveryhelper_free: (a: number, b: number) => void;
    readonly checkShareBundle: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number];
    readonly recoverycombiner_addSigma: (a: number, b: number, c: number) => void;
    readonly recoverycombiner_keyPackage: (a: number) => [number, number, number, number];
    readonly recoverycombiner_new: (a: number, b: number, c: number, d: number) => number;
    readonly recoveryhelper_addHelper: (a: number, b: number, c: number) => void;
    readonly recoveryhelper_addIncomingDelta: (a: number, b: number, c: number) => void;
    readonly recoveryhelper_computeDeltas: (a: number) => [number, number];
    readonly recoveryhelper_delta: (a: number, b: number) => [number, number];
    readonly recoveryhelper_deltaCount: (a: number) => number;
    readonly recoveryhelper_deltaRecipient: (a: number, b: number) => [number, number];
    readonly recoveryhelper_new: (a: number, b: number, c: number, d: number) => number;
    readonly recoveryhelper_sigma: (a: number) => [number, number, number, number];
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
