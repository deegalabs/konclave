/* @ts-self-types="./konclave_wasm.d.ts" */

/**
 * Coordinator (JS): accumulates the public wire material and produces the signature.
 */
export class Coordinator {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        CoordinatorFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_coordinator_free(ptr, 0);
    }
    /**
     * @param {Uint8Array} id
     * @param {Uint8Array} commitment
     */
    addCommitment(id, commitment) {
        const ptr0 = passArray8ToWasm0(id, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(commitment, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        wasm.coordinator_addCommitment(this.__wbg_ptr, ptr0, len0, ptr1, len1);
    }
    /**
     * @param {Uint8Array} id
     * @param {Uint8Array} share
     */
    addShare(id, share) {
        const ptr0 = passArray8ToWasm0(id, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(share, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        wasm.coordinator_addShare(this.__wbg_ptr, ptr0, len0, ptr1, len1);
    }
    /**
     * @returns {Uint8Array}
     */
    aggregate() {
        const ret = wasm.coordinator_aggregate(this.__wbg_ptr);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * REAL-TRANSACTION path: aggregate the accumulated shares under the given Orchard randomizer
     * (alpha) instead of the seed. The message must be the shielded sighash and the shares must
     * have been produced by `participantRound2WithRandomizer` with the SAME alpha.
     * @param {Uint8Array} randomizer
     * @returns {Uint8Array}
     */
    aggregateWithRandomizer(randomizer) {
        const ptr0 = passArray8ToWasm0(randomizer, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.coordinator_aggregateWithRandomizer(this.__wbg_ptr, ptr0, len0);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v2;
    }
    /**
     * Does this one share verify, for this signer, in this package, under this randomizer
     * (alpha)? Throws when it does not, or is not a share at all. Ask it of every share before
     * `addShare`: one that fails never takes the signer's place.
     * @param {Uint8Array} id
     * @param {Uint8Array} share
     * @param {Uint8Array} randomizer
     */
    checkShare(id, share, randomizer) {
        const ptr0 = passArray8ToWasm0(id, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(share, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passArray8ToWasm0(randomizer, wasm.__wbindgen_malloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.coordinator_checkShare(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @param {Uint8Array} group_vk
     * @param {Uint8Array} pubkeys
     * @param {Uint8Array} message
     */
    constructor(group_vk, pubkeys, message) {
        const ptr0 = passArray8ToWasm0(group_vk, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(pubkeys, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passArray8ToWasm0(message, wasm.__wbindgen_malloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.coordinator_new(ptr0, len0, ptr1, len1, ptr2, len2);
        this.__wbg_ptr = ret;
        CoordinatorFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Build the signing package + randomizer seed (both public). Returns nothing; read via getters.
     */
    prepare() {
        const ret = wasm.coordinator_prepare(this.__wbg_ptr);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @returns {Uint8Array}
     */
    seed() {
        const ret = wasm.coordinator_seed(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {Uint8Array}
     */
    signingPackage() {
        const ret = wasm.coordinator_signingPackage(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @param {Uint8Array} sig
     * @returns {boolean}
     */
    verify(sig) {
        const ptr0 = passArray8ToWasm0(sig, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.coordinator_verify(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * Verify a group signature under the key re-randomized by the given alpha - the exact check
     * an Orchard spend passes on-chain.
     * @param {Uint8Array} randomizer
     * @param {Uint8Array} sig
     * @returns {boolean}
     */
    verifyWithRandomizer(randomizer, sig) {
        const ptr0 = passArray8ToWasm0(randomizer, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(sig, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.coordinator_verifyWithRandomizer(this.__wbg_ptr, ptr0, len0, ptr1, len1);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
}
if (Symbol.dispose) Coordinator.prototype[Symbol.dispose] = Coordinator.prototype.free;

/**
 * One device's side of creating a vault (version 2). A thin wrapper over
 * `creation::Creation`: every rule lives there. JS passes the relay's messages in and shows
 * the code; it never holds a round-2 package in the clear or seals to a key itself.
 */
export class CreationSession {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        CreationSessionFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_creationsession_free(ptr, 0);
    }
    /**
     * `counted`, `secretDiffers` or `invalid`.
     * @param {number} from
     * @param {Uint8Array} sealed
     * @param {Uint8Array} proof_key
     * @param {Uint8Array} read_key
     * @param {number} cp
     * @returns {string}
     */
    addCertificate(from, sealed, proof_key, read_key, cp) {
        let deferred5_0;
        let deferred5_1;
        try {
            const ptr0 = passArray8ToWasm0(sealed, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passArray8ToWasm0(proof_key, wasm.__wbindgen_malloc);
            const len1 = WASM_VECTOR_LEN;
            const ptr2 = passArray8ToWasm0(read_key, wasm.__wbindgen_malloc);
            const len2 = WASM_VECTOR_LEN;
            const ret = wasm.creationsession_addCertificate(this.__wbg_ptr, from, ptr0, len0, ptr1, len1, ptr2, len2, cp);
            var ptr4 = ret[0];
            var len4 = ret[1];
            if (ret[3]) {
                ptr4 = 0; len4 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred5_0 = ptr4;
            deferred5_1 = len4;
            return getStringFromWasm0(ptr4, len4);
        } finally {
            wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
        }
    }
    /**
     * @param {number} seat
     * @param {Uint8Array} enc_pub
     * @param {string} name
     * @param {Uint8Array} commit
     */
    addMember(seat, enc_pub, name, commit) {
        const ptr0 = passArray8ToWasm0(enc_pub, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passArray8ToWasm0(commit, wasm.__wbindgen_malloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.creationsession_addMember(this.__wbg_ptr, seat, ptr0, len0, ptr1, len1, ptr2, len2);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @param {number} seat
     * @param {Uint8Array} r1
     * @param {Uint8Array} nonce
     */
    addReveal(seat, r1, nonce) {
        const ptr0 = passArray8ToWasm0(r1, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(nonce, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.creationsession_addReveal(this.__wbg_ptr, seat, ptr0, len0, ptr1, len1);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @param {number} from
     * @param {Uint8Array} sealed
     * @returns {boolean}
     */
    addRound2(from, sealed) {
        const ptr0 = passArray8ToWasm0(sealed, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.creationsession_addRound2(this.__wbg_ptr, from, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] !== 0;
    }
    /**
     * @returns {boolean}
     */
    allCommitted() {
        const ret = wasm.creationsession_allCommitted(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {boolean}
     */
    certificatesComplete() {
        const ret = wasm.creationsession_certificatesComplete(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {string | undefined}
     */
    code() {
        const ret = wasm.creationsession_code(this.__wbg_ptr);
        let v1;
        if (ret[0] !== 0) {
            v1 = getStringFromWasm0(ret[0], ret[1]);
            wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        }
        return v1;
    }
    /**
     * @param {string} code
     */
    confirm(code) {
        const ptr0 = passStringToWasm0(code, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.creationsession_confirm(this.__wbg_ptr, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @returns {boolean}
     */
    done() {
        const ret = wasm.creationsession_done(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @param {Uint8Array} room
     * @param {string} governance
     * @param {string} vault_name
     * @param {string} creator_name
     * @param {number} creator_seat
     * @returns {string}
     */
    freeze(room, governance, vault_name, creator_name, creator_seat) {
        let deferred6_0;
        let deferred6_1;
        try {
            const ptr0 = passArray8ToWasm0(room, wasm.__wbindgen_malloc);
            const len0 = WASM_VECTOR_LEN;
            const ptr1 = passStringToWasm0(governance, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len1 = WASM_VECTOR_LEN;
            const ptr2 = passStringToWasm0(vault_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len2 = WASM_VECTOR_LEN;
            const ptr3 = passStringToWasm0(creator_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            const len3 = WASM_VECTOR_LEN;
            const ret = wasm.creationsession_freeze(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, creator_seat);
            var ptr5 = ret[0];
            var len5 = ret[1];
            if (ret[3]) {
                ptr5 = 0; len5 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred6_0 = ptr5;
            deferred6_1 = len5;
            return getStringFromWasm0(ptr5, len5);
        } finally {
            wasm.__wbindgen_free(deferred6_0, deferred6_1, 1);
        }
    }
    /**
     * @returns {Uint8Array}
     */
    groupVk() {
        const ret = wasm.creationsession_groupVk(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {Uint8Array}
     */
    keyPackage() {
        const ret = wasm.creationsession_keyPackage(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {Uint8Array}
     */
    myCommitment() {
        const ret = wasm.creationsession_myCommitment(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {Uint8Array}
     */
    myNonce() {
        const ret = wasm.creationsession_myNonce(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {Uint8Array}
     */
    myRound1() {
        const ret = wasm.creationsession_myRound1(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @param {DeviceKey} device
     * @param {number} my_seat
     * @param {number} n
     * @param {number} t
     * @param {string} my_name
     */
    constructor(device, my_seat, n, t, my_name) {
        _assertClass(device, DeviceKey);
        const ptr0 = passStringToWasm0(my_name, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.creationsession_new(device.__wbg_ptr, my_seat, n, t, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        CreationSessionFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @param {number} from
     * @param {Uint8Array} sealed
     * @returns {Uint8Array}
     */
    openFromSeat(from, sealed) {
        const ptr0 = passArray8ToWasm0(sealed, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.creationsession_openFromSeat(this.__wbg_ptr, from, ptr0, len0);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v2;
    }
    /**
     * Round 2. Returns, for each other seat, `[to_hi, to_lo, ...sealed box]` flattened into one
     * array per seat inside a JS array.
     * @returns {Array<any>}
     */
    part2() {
        const ret = wasm.creationsession_part2(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * @returns {string}
     */
    pinBundleJson() {
        let deferred2_0;
        let deferred2_1;
        try {
            const ret = wasm.creationsession_pinBundleJson(this.__wbg_ptr);
            var ptr1 = ret[0];
            var len1 = ret[1];
            if (ret[3]) {
                ptr1 = 0; len1 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred2_0 = ptr1;
            deferred2_1 = len1;
            return getStringFromWasm0(ptr1, len1);
        } finally {
            wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
        }
    }
    /**
     * @returns {Uint8Array}
     */
    pkpDigest() {
        const ret = wasm.creationsession_pkpDigest(this.__wbg_ptr);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {Uint8Array}
     */
    pubkeys() {
        const ret = wasm.creationsession_pubkeys(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @param {number} to
     * @param {Uint8Array} payload
     * @returns {Uint8Array}
     */
    sealToSeat(to, payload) {
        const ptr0 = passArray8ToWasm0(payload, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.creationsession_sealToSeat(this.__wbg_ptr, to, ptr0, len0);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v2;
    }
    /**
     * This seat's certificate, sealed under the proof key, for its `done`.
     * @param {Uint8Array} read_key
     * @param {Uint8Array} proof_key
     * @param {number} cp
     * @returns {Uint8Array}
     */
    sealedCertificate(read_key, proof_key, cp) {
        const ptr0 = passArray8ToWasm0(read_key, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(proof_key, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.creationsession_sealedCertificate(this.__wbg_ptr, ptr0, len0, ptr1, len1, cp);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v3 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v3;
    }
}
if (Symbol.dispose) CreationSession.prototype[Symbol.dispose] = CreationSession.prototype.free;

/**
 * A device's long-term encryption keypair for the confidential channel (round-2 sealing).
 * The public half rides in the invite; the secret half never leaves the device.
 */
export class DeviceKey {
    static __wrap(ptr) {
        const obj = Object.create(DeviceKey.prototype);
        obj.__wbg_ptr = ptr;
        DeviceKeyFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        DeviceKeyFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_devicekey_free(ptr, 0);
    }
    /**
     * @param {Uint8Array} bytes
     * @returns {DeviceKey}
     */
    static fromSecret(bytes) {
        const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.devicekey_fromSecret(ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return DeviceKey.__wrap(ret[0]);
    }
    /**
     * This device's PERSISTENT comms identity for a vault, derived from its FROST share
     * (serialized KeyPackage). Reproduced on every unlock with nothing stored (#63). The
     * public half (`publicBytes`) is what the device registers so the helper can seal to it.
     * @param {Uint8Array} key_package
     * @returns {DeviceKey}
     */
    static fromShare(key_package) {
        const ptr0 = passArray8ToWasm0(key_package, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.devicekey_fromShare(ptr0, len0);
        return DeviceKey.__wrap(ret);
    }
    constructor() {
        const ret = wasm.devicekey_new();
        this.__wbg_ptr = ret;
        DeviceKeyFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Open a package sealed to this device. Errors on a wrong key or any tampering.
     * @param {Uint8Array} sealed
     * @param {Uint8Array} aad
     * @returns {Uint8Array}
     */
    open(sealed, aad) {
        const ptr0 = passArray8ToWasm0(sealed, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(aad, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.devicekey_open(this.__wbg_ptr, ptr0, len0, ptr1, len1);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v3 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v3;
    }
    /**
     * @returns {Uint8Array}
     */
    publicBytes() {
        const ret = wasm.devicekey_publicBytes(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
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
     * @param {string} wire
     * @returns {SignRequestRead}
     */
    readSignRequest(wire) {
        const ptr0 = passStringToWasm0(wire, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.devicekey_readSignRequest(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return SignRequestRead.__wrap(ret[0]);
    }
    /**
     * Read the viewing-key answer, opening it with this device if it is sealed: the one reader,
     * `konclave_seal::ufvk::read_answer`.
     * @param {string} wire
     * @returns {UfvkAnswerRead}
     */
    readUfvkAnswer(wire) {
        const ptr0 = passStringToWasm0(wire, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.devicekey_readUfvkAnswer(this.__wbg_ptr, ptr0, len0);
        return UfvkAnswerRead.__wrap(ret);
    }
}
if (Symbol.dispose) DeviceKey.prototype[Symbol.dispose] = DeviceKey.prototype.free;

/**
 * A device's stateful DKG session. Round 1 runs on construction; JS then exchanges the
 * wire bytes over the relay and calls part2/part3. SecretPackages never leave this struct.
 */
export class DkgSession {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        DkgSessionFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_dkgsession_free(ptr, 0);
    }
    /**
     * Accept another member's round-1 package (public). Our own id is ignored.
     * @param {Uint8Array} sender_id
     * @param {Uint8Array} pkg
     */
    addRound1(sender_id, pkg) {
        const ptr0 = passArray8ToWasm0(sender_id, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(pkg, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        wasm.dkgsession_addRound1(this.__wbg_ptr, ptr0, len0, ptr1, len1);
    }
    /**
     * Accept a round-2 package addressed to me (already opened via DeviceKey.open),
     * keyed by the SENDER's id.
     * @param {Uint8Array} sender_id
     * @param {Uint8Array} pkg
     */
    addRound2(sender_id, pkg) {
        const ptr0 = passArray8ToWasm0(sender_id, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(pkg, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        wasm.dkgsession_addRound2(this.__wbg_ptr, ptr0, len0, ptr1, len1);
    }
    /**
     * The vault's identity: the 32-byte group verifying key. Every honest device derives
     * the SAME value - the UI shows it so both tabs can confirm they built one vault.
     * @returns {Uint8Array}
     */
    groupVk() {
        const ret = wasm.dkgsession_groupVk(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {Uint8Array}
     */
    keyPackage() {
        const ret = wasm.dkgsession_keyPackage(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {Uint8Array}
     */
    myId() {
        const ret = wasm.dkgsession_myId(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * Round 1 on construction: keeps the round-1 secret local, exposes the public package.
     * @param {Uint8Array} my_id
     * @param {number} max_signers
     * @param {number} min_signers
     */
    constructor(my_id, max_signers, min_signers) {
        const ptr0 = passArray8ToWasm0(my_id, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.dkgsession_new(ptr0, len0, max_signers, min_signers);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        DkgSessionFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Round 2: consume the round-1 secret + collected round-1 packages. Produces one
     * round-2 package per recipient (read via round2Count/Recipient/Package). Each is
     * SECRET → JS must sealTo its recipient before it touches the relay.
     */
    part2() {
        const ret = wasm.dkgsession_part2(this.__wbg_ptr);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Round 3: combine everything into this device's share + the shared group key.
     */
    part3() {
        const ret = wasm.dkgsession_part3(this.__wbg_ptr);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @returns {Uint8Array}
     */
    pubkeys() {
        const ret = wasm.dkgsession_pubkeys(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {Uint8Array}
     */
    round1Package() {
        const ret = wasm.dkgsession_round1Package(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {number}
     */
    round2Count() {
        const ret = wasm.dkgsession_round2Count(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @param {number} i
     * @returns {Uint8Array}
     */
    round2Package(i) {
        const ret = wasm.dkgsession_round2Package(this.__wbg_ptr, i);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @param {number} i
     * @returns {Uint8Array}
     */
    round2Recipient(i) {
        const ret = wasm.dkgsession_round2Recipient(this.__wbg_ptr, i);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
}
if (Symbol.dispose) DkgSession.prototype[Symbol.dispose] = DkgSession.prototype.free;

/**
 * The recovering member: collect the helpers' sigmas and combine them into the repaired
 * KeyPackage (validated against the group's public share). Runs entirely on this device.
 */
export class RecoveryCombiner {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        RecoveryCombinerFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_recoverycombiner_free(ptr, 0);
    }
    /**
     * @param {Uint8Array} sigma
     */
    addSigma(sigma) {
        const ptr0 = passArray8ToWasm0(sigma, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.recoverycombiner_addSigma(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * Combine → the repaired KeyPackage bytes. Errors if the result doesn't match the group.
     * @returns {Uint8Array}
     */
    keyPackage() {
        const ret = wasm.recoverycombiner_keyPackage(this.__wbg_ptr);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @param {Uint8Array} lost_id
     * @param {Uint8Array} pubkeys
     */
    constructor(lost_id, pubkeys) {
        const ptr0 = passArray8ToWasm0(lost_id, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(pubkeys, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.recoverycombiner_new(ptr0, len0, ptr1, len1);
        this.__wbg_ptr = ret;
        RecoveryCombinerFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
}
if (Symbol.dispose) RecoveryCombiner.prototype[Symbol.dispose] = RecoveryCombiner.prototype.free;

/**
 * A helper's recovery session. Register the helper set (including self), compute the
 * per-recipient deltas (round 1), then sum the deltas received into this helper's sigma
 * (round 2). The helper's own KeyPackage stays local; only deltas/sigma cross the wire.
 */
export class RecoveryHelper {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        RecoveryHelperFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_recoveryhelper_free(ptr, 0);
    }
    /**
     * Register a helper's identifier - call once per helper seat, INCLUDING this one.
     * @param {Uint8Array} id
     */
    addHelper(id) {
        const ptr0 = passArray8ToWasm0(id, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.recoveryhelper_addHelper(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * Collect a delta (already opened) addressed to me, from any helper.
     * @param {Uint8Array} delta
     */
    addIncomingDelta(delta) {
        const ptr0 = passArray8ToWasm0(delta, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.recoveryhelper_addIncomingDelta(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * Round 1: produce one delta per helper (read via deltaCount/deltaRecipient/delta).
     */
    computeDeltas() {
        const ret = wasm.recoveryhelper_computeDeltas(this.__wbg_ptr);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @param {number} i
     * @returns {Uint8Array}
     */
    delta(i) {
        const ret = wasm.recoveryhelper_delta(this.__wbg_ptr, i);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {number}
     */
    deltaCount() {
        const ret = wasm.recoveryhelper_deltaCount(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @param {number} i
     * @returns {Uint8Array}
     */
    deltaRecipient(i) {
        const ret = wasm.recoveryhelper_deltaRecipient(this.__wbg_ptr, i);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @param {Uint8Array} my_key_package
     * @param {Uint8Array} lost_id
     */
    constructor(my_key_package, lost_id) {
        const ptr0 = passArray8ToWasm0(my_key_package, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(lost_id, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.recoveryhelper_new(ptr0, len0, ptr1, len1);
        this.__wbg_ptr = ret;
        RecoveryHelperFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Round 2: sum the received deltas into this helper's sigma bytes (sealed to the member).
     * @returns {Uint8Array}
     */
    sigma() {
        const ret = wasm.recoveryhelper_sigma(this.__wbg_ptr);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
}
if (Symbol.dispose) RecoveryHelper.prototype[Symbol.dispose] = RecoveryHelper.prototype.free;

/**
 * Participant round-1 output: nonces stay on THIS device; commitment goes to the relay.
 */
export class Round1 {
    static __wrap(ptr) {
        const obj = Object.create(Round1.prototype);
        obj.__wbg_ptr = ptr;
        Round1Finalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        Round1Finalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_round1_free(ptr, 0);
    }
    /**
     * @returns {Uint8Array}
     */
    commitment() {
        const ret = wasm.round1_commitment(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
}
if (Symbol.dispose) Round1.prototype[Symbol.dispose] = Round1.prototype.free;

/**
 * A signing request as this device read it: the sighash, the content hash (a v2 only), the
 * PCZT, and whether it came sealed.
 */
export class SignRequestRead {
    static __wrap(ptr) {
        const obj = Object.create(SignRequestRead.prototype);
        obj.__wbg_ptr = ptr;
        SignRequestReadFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        SignRequestReadFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_signrequestread_free(ptr, 0);
    }
    /**
     * @returns {Uint8Array | undefined}
     */
    get content() {
        const ret = wasm.signrequestread_content(this.__wbg_ptr);
        let v1;
        if (ret[0] !== 0) {
            v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        }
        return v1;
    }
    /**
     * @returns {Uint8Array}
     */
    get pczt() {
        const ret = wasm.signrequestread_pczt(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {boolean}
     */
    get sealed() {
        const ret = wasm.signrequestread_sealed(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {Uint8Array}
     */
    get sighash() {
        const ret = wasm.signrequestread_sighash(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
}
if (Symbol.dispose) SignRequestRead.prototype[Symbol.dispose] = SignRequestRead.prototype.free;

/**
 * Test-only trusted-dealer 2-of-3, so JS can drive a ceremony end-to-end. The product
 * uses DKG; the key packages here stand in for the unlocked device shares.
 */
export class TestVault {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        TestVaultFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_testvault_free(ptr, 0);
    }
    /**
     * @returns {Uint8Array}
     */
    groupVk() {
        const ret = wasm.testvault_groupVk(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @param {number} i
     * @returns {Uint8Array}
     */
    id(i) {
        const ret = wasm.testvault_id(this.__wbg_ptr, i);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @param {number} i
     * @returns {Uint8Array}
     */
    key_package(i) {
        const ret = wasm.testvault_key_package(this.__wbg_ptr, i);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    constructor() {
        const ret = wasm.testvault_new();
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        TestVaultFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @returns {Uint8Array}
     */
    pubkeys() {
        const ret = wasm.testvault_pubkeys(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
}
if (Symbol.dispose) TestVault.prototype[Symbol.dispose] = TestVault.prototype.free;

/**
 * The viewing-key answer as this build read it, decided in `konclave_seal::ufvk::read_answer`:
 * `kind` is "plain", "sealed", "update" or "refused"; `ufvk` and `birthday` are set for the
 * first two, and `code` for a refusal ("no-device", "no-box", "tampered", "malformed").
 */
export class UfvkAnswerRead {
    static __wrap(ptr) {
        const obj = Object.create(UfvkAnswerRead.prototype);
        obj.__wbg_ptr = ptr;
        UfvkAnswerReadFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        UfvkAnswerReadFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_ufvkanswerread_free(ptr, 0);
    }
    /**
     * A block height, which Rust has already checked is one (at most 2^53 - 1).
     * @returns {number | undefined}
     */
    get birthday() {
        const ret = wasm.ufvkanswerread_birthday(this.__wbg_ptr);
        return ret[0] === 0 ? undefined : ret[1];
    }
    /**
     * @returns {string | undefined}
     */
    get code() {
        const ret = wasm.ufvkanswerread_code(this.__wbg_ptr);
        let v1;
        if (ret[0] !== 0) {
            v1 = getStringFromWasm0(ret[0], ret[1]);
            wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        }
        return v1;
    }
    /**
     * @returns {string}
     */
    get kind() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.ufvkanswerread_kind(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * @returns {string | undefined}
     */
    get ufvk() {
        const ret = wasm.ufvkanswerread_ufvk(this.__wbg_ptr);
        let v1;
        if (ret[0] !== 0) {
            v1 = getStringFromWasm0(ret[0], ret[1]);
            wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        }
        return v1;
    }
}
if (Symbol.dispose) UfvkAnswerRead.prototype[Symbol.dispose] = UfvkAnswerRead.prototype.free;

/**
 * What a new transaction is for an approval this device already signed (`approval_decision`),
 * with the DEVICE's own clock read here. `signed` is this device's record as
 * `"sighash:expiry[:branch],..."` (no branch = NU6.3); the answer is JSON `{"kind":
 * "first"|"same"|"afterExpiry"|"second", "firstExpiry"?: number, "untilUnix"?: number|null, "untilHeight"?: number|null,
 * "byEpoch"?: boolean}`. A
 * malformed entry, or a branch this build does not know, is an error, never skipped: a record
 * that cannot be read must not read as "nothing signed".
 * @param {string} signed
 * @param {string} sighash
 * @returns {string}
 */
export function approvalDecision(signed, sighash) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(signed, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(sighash, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.approvalDecision(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Does this saved key package belong to this seat of this vault, against the group's public
 * package? Throws a short code (`malformed`, `not-this-seat`, `not-this-vault`,
 * `not-this-quorum`, `share-does-not-derive`, `package-inconsistent`) and never key material. The device runs it on
 * every import and every unlock; the rule is `recovery::check_share_bundle`.
 * @param {Uint8Array} key_package
 * @param {Uint8Array} pubkeys
 * @param {number} seat
 * @param {Uint8Array} group_key
 * @param {number} t
 * @param {number} n
 */
export function checkShareBundle(key_package, pubkeys, seat, group_key, t, n) {
    const ptr0 = passArray8ToWasm0(key_package, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(pubkeys, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray8ToWasm0(group_key, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ret = wasm.checkShareBundle(ptr0, len0, ptr1, len1, seat, ptr2, len2, t, n);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * Whether this viewing key is the vault's for this device: the check `readForSigning` makes
 * of the key it is given (`checked_fvk`), on its own, so a caller decides what to keep by the
 * reading's own rule. Throws a refusal starting with `[viewingkeywrong]` or `[receivers]`.
 * @param {string} ufvk
 * @param {Uint8Array} group_vk
 * @param {string[] | null} [receivers]
 */
export function checkViewingKey(ufvk, group_vk, receivers) {
    const ptr0 = passStringToWasm0(ufvk, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(group_vk, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    var ptr2 = isLikeNone(receivers) ? 0 : passArrayJsValueToWasm0(receivers, wasm.__wbindgen_malloc);
    var len2 = WASM_VECTOR_LEN;
    const ret = wasm.checkViewingKey(ptr0, len0, ptr1, len1, ptr2, len2);
    if (ret[1]) {
        throw takeFromExternrefTable0(ret[0]);
    }
}

/**
 * Every output of a proven PCZT as a JSON array of `{"address": string|null, "value":
 * number|null, "recipient": hex|null, "memo": string|null}`, each checked against its note
 * commitment (see `readPayment`, which this is the outputs of). Values are zatoshis.
 * @param {Uint8Array} pczt
 * @returns {string}
 */
export function describeOutputs(pczt) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passArray8ToWasm0(pczt, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.describeOutputs(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * What the vault can do with a destination: `shielded`, `transparent`, or the refusal's code.
 * The screen's only reader of an address (#1187); see `pczt_bridge::destination_code`.
 * @param {string} address
 * @returns {string}
 */
export function destinationVerdict(address) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ptr0 = passStringToWasm0(address, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.destinationVerdict(ptr0, len0);
        deferred2_0 = ret[0];
        deferred2_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * This device's Ed25519 write-verifying key for a vault, hex (#288 / ADR-0011 D1).
 *
 * Derived from the FROST share under its own HKDF label, so it is reproduced on every unlock
 * with nothing stored. This PUBLIC half is what the device registers with the helper; the
 * secret half is derived on demand inside WASM to sign, and is never returned to JS.
 * @param {Uint8Array} key_package
 * @returns {string}
 */
export function deviceWritePubHex(key_package) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ptr0 = passArray8ToWasm0(key_package, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.deviceWritePubHex(ptr0, len0);
        deferred2_0 = ret[0];
        deferred2_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * The fee a screen shows and reserves for a payment to `destinations`, in zatoshis, read from the
 * one rule (`konclave_seal::epochs`, ZIP 2009) with this device's clock. `0` when the clock
 * confirms no window: the caller treats that as unknown and blocks, never as a default.
 * @param {number} destinations
 * @returns {number}
 */
export function estimatedFeeZat(destinations) {
    const ret = wasm.estimatedFeeZat(destinations);
    return ret;
}

/**
 * Read the `(action_index, alpha)` randomizers of the real Orchard spends from a proven PCZT.
 * Returns a flat buffer of 36-byte records: u32-LE index then 32-byte alpha.
 * @param {Uint8Array} pczt
 * @param {Uint8Array} group_vk
 * @returns {Uint8Array}
 */
export function extractRandomizers(pczt, group_vk) {
    const ptr0 = passArray8ToWasm0(pczt, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(group_vk, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.extractRandomizers(ptr0, len0, ptr1, len1);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v3 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v3;
}

/**
 * The height from which this build accepts the lower marginal fee (ZIP 2009), read from the era
 * table in `konclave_seal::epochs`; `undefined` when no era of the table does. What the device
 * reports to its vault's coordinator as `fee_from`: never a number typed in the app.
 * @returns {number | undefined}
 */
export function feeFrom() {
    const ret = wasm.feeFrom();
    return ret === Number.MAX_SAFE_INTEGER ? undefined : ret;
}

/**
 * The highest scan floor a vault first recorded at `created_ms` (the record's `createdAt`, in
 * milliseconds) may carry, from the one rule (`konclave_seal::epochs::Table::floor_ceiling`).
 * `-1` for a time before Orchard (a record stamped 0 or damaged): no ceiling to give.
 * @param {number} created_ms
 * @returns {number}
 */
export function floorCeiling(created_ms) {
    const ret = wasm.floorCeiling(created_ms);
    return ret;
}

/**
 * The versions a writer of a family emits today, from the same registry (empty for a family this
 * build does not have).
 * @param {string} family
 * @returns {Uint32Array}
 */
export function formatProduces(family) {
    const ptr0 = passStringToWasm0(family, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.formatProduces(ptr0, len0);
    var v2 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v2;
}

/**
 * Whether this build opens a version of a sealed or stored format: "open", "newer" (made by a
 * later Konclave) or "unknown". `family` is one of "sign-request", "ufvk-answer", "vault-export",
 * "vault-record", "local-store", "prf-wrap"; the list itself is `konclave_seal::formats`. The
 * version is taken as given: anything that is not a whole number in 0..=u32::MAX answers unknown.
 * @param {string} family
 * @param {any} version
 * @returns {string}
 */
export function formatSupport(family, version) {
    let deferred2_0;
    let deferred2_1;
    try {
        const ptr0 = passStringToWasm0(family, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.formatSupport(ptr0, len0, version);
        deferred2_0 = ret[0];
        deferred2_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
    }
}

/**
 * The 32-byte group verifying key of a saved `PublicKeyPackage` (the key the device signs
 * under), for confirming the key on record before it is used to read a transaction.
 * @param {Uint8Array} pubkeys
 * @returns {Uint8Array}
 */
export function groupKeyOfPackage(pubkeys) {
    const ptr0 = passArray8ToWasm0(pubkeys, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.groupKeyOfPackage(ptr0, len0);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v2;
}

/**
 * Deterministic identifier bytes for participant number `index` (1-based), so every device
 * agrees on who is who without a central registry.
 * @param {number} index
 * @returns {Uint8Array}
 */
export function identifierBytes(index) {
    const ret = wasm.identifierBytes(index);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v1;
}

/**
 * Apply FROST redpallas signatures to a proven PCZT and return the signed PCZT bytes.
 * `sighash` is the 32-byte shielded sighash; `sigs` is a flat buffer of 68-byte records:
 * u32-LE index then 64-byte signature.
 * @param {Uint8Array} pczt
 * @param {Uint8Array} sighash
 * @param {Uint8Array} sigs
 * @returns {Uint8Array}
 */
export function injectSigs(pczt, sighash, sigs) {
    const ptr0 = passArray8ToWasm0(pczt, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(sighash, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray8ToWasm0(sigs, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ret = wasm.injectSigs(ptr0, len0, ptr1, len1, ptr2, len2);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v4 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v4;
}

/**
 * The most seats a vault may have, from the one place it is defined.
 * @returns {number}
 */
export function maxSeats() {
    const ret = wasm.maxSeats();
    return ret;
}

/**
 * Participant device, round 1 (JS): from the local key-package bytes.
 * @param {Uint8Array} kp_bytes
 * @returns {Round1}
 */
export function participantRound1(kp_bytes) {
    const ptr0 = passArray8ToWasm0(kp_bytes, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.participantRound1(ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return Round1.__wrap(ret[0]);
}

/**
 * Participant device, round 2 (JS): sign with the local nonces + seed. `message` is what this
 * device holds for itself; the share is refused unless the package signs exactly that.
 * @param {Uint8Array} sp
 * @param {Round1} round1
 * @param {Uint8Array} kp_bytes
 * @param {Uint8Array} seed
 * @param {Uint8Array} message
 * @returns {Uint8Array}
 */
export function participantRound2(sp, round1, kp_bytes, seed, message) {
    const ptr0 = passArray8ToWasm0(sp, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    _assertClass(round1, Round1);
    const ptr1 = passArray8ToWasm0(kp_bytes, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray8ToWasm0(seed, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passArray8ToWasm0(message, wasm.__wbindgen_malloc);
    const len3 = WASM_VECTOR_LEN;
    const ret = wasm.participantRound2(ptr0, len0, round1.__wbg_ptr, ptr1, len1, ptr2, len2, ptr3, len3);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v5 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v5;
}

/**
 * Participant device, round 2 (JS), REAL-TRANSACTION path: sign with the given Orchard
 * randomizer (the 32-byte alpha from pczt_bridge.extractRandomizers) instead of a seed, so the
 * signature can be injected into the PCZT and broadcast.
 *
 * `message` is the sighash THIS device computed from its own copy of the transaction. The
 * share is refused unless the signing package signs exactly that message, so a device cannot
 * be handed a package built over something else.
 * @param {Uint8Array} sp
 * @param {Round1} round1
 * @param {Uint8Array} kp_bytes
 * @param {Uint8Array} randomizer
 * @param {Uint8Array} message
 * @returns {Uint8Array}
 */
export function participantRound2WithRandomizer(sp, round1, kp_bytes, randomizer, message) {
    const ptr0 = passArray8ToWasm0(sp, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    _assertClass(round1, Round1);
    const ptr1 = passArray8ToWasm0(kp_bytes, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray8ToWasm0(randomizer, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passArray8ToWasm0(message, wasm.__wbindgen_malloc);
    const len3 = WASM_VECTOR_LEN;
    const ret = wasm.participantRound2WithRandomizer(ptr0, len0, round1.__wbg_ptr, ptr1, len1, ptr2, len2, ptr3, len3);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v5 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v5;
}

/**
 * Recompute the ZIP-244 shielded sig_digest from THIS device's own proven PCZT, returning the
 * 32-byte sighash. The signing driver signs this value, never a sighash handed over the relay -
 * the on-device defence against the transaction-swap attack (issue #62 / ADR-0007 I2). Errors
 * if the PCZT is not a shielded-only v5/v6 transaction.
 * @param {Uint8Array} pczt
 * @returns {Uint8Array}
 */
export function pcztSighash(pczt) {
    const ptr0 = passArray8ToWasm0(pczt, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.pcztSighash(ptr0, len0);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v2;
}

/**
 * The digest of a saved package, as the coordinator's pin reports it.
 * @param {Uint8Array} pubkeys
 * @param {number} t
 * @param {number} n
 * @returns {string}
 */
export function pkpDigestHex(pubkeys, t, n) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passArray8ToWasm0(pubkeys, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.pkpDigestHex(ptr0, len0, t, n);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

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
 * @param {Uint8Array} pczt
 * @param {string[] | null | undefined} receivers
 * @param {string | null | undefined} ufvk
 * @param {Uint8Array} group_vk
 * @returns {string}
 */
export function readForSigning(pczt, receivers, ufvk, group_vk) {
    let deferred6_0;
    let deferred6_1;
    try {
        const ptr0 = passArray8ToWasm0(pczt, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        var ptr1 = isLikeNone(receivers) ? 0 : passArrayJsValueToWasm0(receivers, wasm.__wbindgen_malloc);
        var len1 = WASM_VECTOR_LEN;
        var ptr2 = isLikeNone(ufvk) ? 0 : passStringToWasm0(ufvk, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len2 = WASM_VECTOR_LEN;
        const ptr3 = passArray8ToWasm0(group_vk, wasm.__wbindgen_malloc);
        const len3 = WASM_VECTOR_LEN;
        const ret = wasm.readForSigning(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
        var ptr5 = ret[0];
        var len5 = ret[1];
        if (ret[3]) {
            ptr5 = 0; len5 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred6_0 = ptr5;
        deferred6_1 = len5;
        return getStringFromWasm0(ptr5, len5);
    } finally {
        wasm.__wbindgen_free(deferred6_0, deferred6_1, 1);
    }
}

/**
 * What a proven PCZT pays, as a PREVIEW, as JSON: `{"outputs": [...as describeOutputs...],
 * "feeZat": number, "actions": number}`. Every output is checked against its note commitment,
 * its address label against the receiver it pays, each paying output opened for its memo, and
 * the fee bounded by ZIP 317. It is not what a device signs on (`readForSigning` is): it has no
 * viewing key to check the spends with, so it counts no spend and applies no bound on the
 * actions a payment may carry.
 * A refusal is an error whose message starts with a bracketed code (`[commitment]`, `[label]`,
 * `[undecryptable]`, `[fee]`, `[shape]`) so the caller can tell the member why.
 * @param {Uint8Array} pczt
 * @returns {string}
 */
export function readPayment(pczt) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passArray8ToWasm0(pczt, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.readPayment(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * Read the viewing-key answer with no device key: the plaintext of an unmigrated vault reads, a
 * sealed answer is refused ("no-device") and a newer one is "update".
 * @param {string} wire
 * @returns {UfvkAnswerRead}
 */
export function readUfvkAnswerNoDevice(wire) {
    const ptr0 = passStringToWasm0(wire, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.readUfvkAnswerNoDevice(ptr0, len0);
    return UfvkAnswerRead.__wrap(ret);
}

/**
 * Whether two names are one member's, by the rule votes are counted by.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function sameMember(a, b) {
    const ptr0 = passStringToWasm0(a, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(b, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.sameMember(ptr0, len0, ptr1, len1);
    return ret !== 0;
}

/**
 * Encrypt a body ONCE under a raw 32-byte key (hybrid sealing, #63): the helper seals the key to
 * each device, so the SignRequest wire stays flat in the signer count. Exposed for parity/tests.
 * @param {Uint8Array} key
 * @param {Uint8Array} plaintext
 * @returns {Uint8Array}
 */
export function sealBody(key, plaintext) {
    const ptr0 = passArray8ToWasm0(key, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(plaintext, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.sealBody(ptr0, len0, ptr1, len1);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v3 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v3;
}

/**
 * Seal `plaintext` to a recipient's 32-byte public key (used on each round-2 package so the
 * relay only ever carries ciphertext). `aad` binds context (sender+recipient) into the tag.
 * @param {Uint8Array} recipient_pub
 * @param {Uint8Array} plaintext
 * @param {Uint8Array} aad
 * @returns {Uint8Array}
 */
export function sealTo(recipient_pub, plaintext, aad) {
    const ptr0 = passArray8ToWasm0(recipient_pub, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(plaintext, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray8ToWasm0(aad, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ret = wasm.sealTo(ptr0, len0, ptr1, len1, ptr2, len2);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v4 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v4;
}

/**
 * A seat's certificate again from what the device saved, for registering after an unlock.
 * @param {Uint8Array} key_package
 * @param {Uint8Array} pubkeys
 * @param {number} seat
 * @param {number} t
 * @param {number} n
 * @param {number} cp
 * @param {Uint8Array} read_key
 * @returns {string}
 */
export function seatCertificateFromBundle(key_package, pubkeys, seat, t, n, cp, read_key) {
    let deferred5_0;
    let deferred5_1;
    try {
        const ptr0 = passArray8ToWasm0(key_package, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(pubkeys, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passArray8ToWasm0(read_key, wasm.__wbindgen_malloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.seatCertificateFromBundle(ptr0, len0, ptr1, len1, seat, t, n, cp, ptr2, len2);
        var ptr4 = ret[0];
        var len4 = ret[1];
        if (ret[3]) {
            ptr4 = 0; len4 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred5_0 = ptr4;
        deferred5_1 = len4;
        return getStringFromWasm0(ptr4, len4);
    } finally {
        wasm.__wbindgen_free(deferred5_0, deferred5_1, 1);
    }
}

/**
 * Browser self-test: runs a full FROST ceremony, touches the Orchard + digest surfaces.
 * Returns "OK: …" or "ERR: …". Proves the assembled module runs in a real browser.
 * @returns {string}
 */
export function selftest() {
    let deferred1_0;
    let deferred1_1;
    try {
        const ret = wasm.selftest();
        deferred1_0 = ret[0];
        deferred1_1 = ret[1];
        return getStringFromWasm0(ret[0], ret[1]);
    } finally {
        wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
    }
}

/**
 * Sign a signing-room message with this device's share (room-auth, #392). 64-byte signature.
 * Domain-separated so it can never be a transaction spend-auth signature (see `room_auth`).
 * @param {Uint8Array} key_package
 * @param {Uint8Array} msg
 * @returns {Uint8Array}
 */
export function signRoomMsg(key_package, msg) {
    const ptr0 = passArray8ToWasm0(key_package, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(msg, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.signRoomMsg(ptr0, len0, ptr1, len1);
    if (ret[3]) {
        throw takeFromExternrefTable0(ret[2]);
    }
    var v3 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v3;
}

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
 * @param {Uint8Array} key_package
 * @param {string} vault_id
 * @param {string} action
 * @param {string} target
 * @param {number} seat
 * @param {number} ts
 * @param {string} nonce
 * @returns {string}
 */
export function signWrite(key_package, vault_id, action, target, seat, ts, nonce) {
    let deferred7_0;
    let deferred7_1;
    try {
        const ptr0 = passArray8ToWasm0(key_package, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passStringToWasm0(vault_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passStringToWasm0(action, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len2 = WASM_VECTOR_LEN;
        const ptr3 = passStringToWasm0(target, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len3 = WASM_VECTOR_LEN;
        const ptr4 = passStringToWasm0(nonce, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len4 = WASM_VECTOR_LEN;
        const ret = wasm.signWrite(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, seat, ts, ptr4, len4);
        var ptr6 = ret[0];
        var len6 = ret[1];
        if (ret[3]) {
            ptr6 = 0; len6 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred7_0 = ptr6;
        deferred7_1 = len6;
        return getStringFromWasm0(ptr6, len6);
    } finally {
        wasm.__wbindgen_free(deferred7_0, deferred7_1, 1);
    }
}

/**
 * Whether this address is exactly this one receiver.
 * @param {string} ua
 * @param {string} receiver_hex
 * @returns {boolean}
 */
export function uaIsExactly(ua, receiver_hex) {
    const ptr0 = passStringToWasm0(ua, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(receiver_hex, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.uaIsExactly(ptr0, len0, ptr1, len1);
    return ret !== 0;
}

/**
 * The raw Orchard receiver of a unified address, hex - the approved destination in the same
 * space as an output's `recipient`, so the money gate can compare them (#281).
 *
 * Errors for an address a shielded vault spend cannot pay. The caller must let that error
 * through rather than treating it as "no match": a gate that cannot decode what was approved
 * does not know what it is signing, and must refuse rather than guess in either direction.
 * @param {string} ua
 * @returns {string}
 */
export function uaReceiver(ua) {
    let deferred3_0;
    let deferred3_1;
    try {
        const ptr0 = passStringToWasm0(ua, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.uaReceiver(ptr0, len0);
        var ptr2 = ret[0];
        var len2 = ret[1];
        if (ret[3]) {
            ptr2 = 0; len2 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred3_0 = ptr2;
        deferred3_1 = len2;
        return getStringFromWasm0(ptr2, len2);
    } finally {
        wasm.__wbindgen_free(deferred3_0, deferred3_1, 1);
    }
}

/**
 * The height at which the last upgrade in this build's table activates (NU7 on mainnet). The app
 * reads it for the notice it shows before a payment: the same number the device and the
 * coordinator use, never one typed in the app.
 * @returns {number}
 */
export function upgradeHeight() {
    const ret = wasm.upgradeHeight();
    return ret >>> 0;
}

/**
 * What a vault's viewing key derives, checked against this device's own package. It takes the
 * package and not a string, so the key it is checked against is never the caller's to name.
 * @param {string} ufvk
 * @param {Uint8Array} pubkeys
 * @returns {string}
 */
export function vaultReceivers(ufvk, pubkeys) {
    let deferred4_0;
    let deferred4_1;
    try {
        const ptr0 = passStringToWasm0(ufvk, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(pubkeys, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.vaultReceivers(ptr0, len0, ptr1, len1);
        var ptr3 = ret[0];
        var len3 = ret[1];
        if (ret[3]) {
            ptr3 = 0; len3 = 0;
            throw takeFromExternrefTable0(ret[2]);
        }
        deferred4_0 = ptr3;
        deferred4_1 = len3;
        return getStringFromWasm0(ptr3, len3);
    } finally {
        wasm.__wbindgen_free(deferred4_0, deferred4_1, 1);
    }
}

/**
 * Verify a group signature against the vault's key - so EVERY device confirms the result
 * for itself, not on the coordinator's word. All inputs are public (signing package, seed,
 * message, signature); the share never enters.
 * @param {Uint8Array} group_vk
 * @param {Uint8Array} sp
 * @param {Uint8Array} seed
 * @param {Uint8Array} message
 * @param {Uint8Array} sig
 * @returns {boolean}
 */
export function verifyRedpallas(group_vk, sp, seed, message, sig) {
    const ptr0 = passArray8ToWasm0(group_vk, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(sp, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray8ToWasm0(seed, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passArray8ToWasm0(message, wasm.__wbindgen_malloc);
    const len3 = WASM_VECTOR_LEN;
    const ptr4 = passArray8ToWasm0(sig, wasm.__wbindgen_malloc);
    const len4 = WASM_VECTOR_LEN;
    const ret = wasm.verifyRedpallas(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}

/**
 * Verify a room message was signed by SEAT `seat`'s share (1-based), against the DKG
 * PublicKeyPackage every device holds (#392). The seat's identity is its `verifying_share` -
 * no trusted registry - so an outsider cannot forge a seat it does not hold the share for.
 * @param {Uint8Array} pubkeys
 * @param {number} seat
 * @param {Uint8Array} msg
 * @param {Uint8Array} sig
 * @returns {boolean}
 */
export function verifyRoomSig(pubkeys, seat, msg, sig) {
    const ptr0 = passArray8ToWasm0(pubkeys, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(msg, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray8ToWasm0(sig, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ret = wasm.verifyRoomSig(ptr0, len0, seat, ptr1, len1, ptr2, len2);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return ret[0] !== 0;
}
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg___wbindgen_is_function_5e4570eb24ffa122: function(arg0) {
            const ret = typeof(arg0) === 'function';
            return ret;
        },
        __wbg___wbindgen_is_object_a2790eb24c211ea0: function(arg0) {
            const val = arg0;
            const ret = typeof(val) === 'object' && val !== null;
            return ret;
        },
        __wbg___wbindgen_is_string_e6f02f0ea5f20a32: function(arg0) {
            const ret = typeof(arg0) === 'string';
            return ret;
        },
        __wbg___wbindgen_is_undefined_6cff064c44e0d823: function(arg0) {
            const ret = arg0 === undefined;
            return ret;
        },
        __wbg___wbindgen_number_get_136b9679cab35cfb: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'number' ? obj : undefined;
            getDataViewMemory0().setFloat64(arg0 + 8 * 1, isLikeNone(ret) ? 0 : ret, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, !isLikeNone(ret), true);
        },
        __wbg___wbindgen_string_get_d154f1e671052120: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'string' ? obj : undefined;
            var ptr1 = isLikeNone(ret) ? 0 : passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
            var len1 = WASM_VECTOR_LEN;
            getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
        },
        __wbg___wbindgen_throw_bb96b2010945f0bc: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbg_call_35dba3c747ad7521: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = arg0.call(arg1, arg2);
            return ret;
        }, arguments); },
        __wbg_crypto_38df2bab126b63dc: function(arg0) {
            const ret = arg0.crypto;
            return ret;
        },
        __wbg_getRandomValues_c44a50d8cfdaebeb: function() { return handleError(function (arg0, arg1) {
            arg0.getRandomValues(arg1);
        }, arguments); },
        __wbg_length_36bd29c6848c2144: function(arg0) {
            const ret = arg0.length;
            return ret;
        },
        __wbg_msCrypto_bd5a034af96bcba6: function(arg0) {
            const ret = arg0.msCrypto;
            return ret;
        },
        __wbg_new_116be93542d39019: function() {
            const ret = new Array();
            return ret;
        },
        __wbg_new_from_slice_3eea173078478cfe: function(arg0, arg1) {
            const ret = new Uint8Array(getArrayU8FromWasm0(arg0, arg1));
            return ret;
        },
        __wbg_new_with_length_3ffc1c56427c525c: function(arg0) {
            const ret = new Uint8Array(arg0 >>> 0);
            return ret;
        },
        __wbg_node_84ea875411254db1: function(arg0) {
            const ret = arg0.node;
            return ret;
        },
        __wbg_now_8b265300afd5f2b9: function() {
            const ret = Date.now();
            return ret;
        },
        __wbg_process_44c7a14e11e9f69e: function(arg0) {
            const ret = arg0.process;
            return ret;
        },
        __wbg_prototypesetcall_de8e0d9553586985: function(arg0, arg1, arg2) {
            Uint8Array.prototype.set.call(getArrayU8FromWasm0(arg0, arg1), arg2);
        },
        __wbg_push_adb0107829f02d75: function(arg0, arg1) {
            const ret = arg0.push(arg1);
            return ret;
        },
        __wbg_randomFillSync_6c25eac9869eb53c: function() { return handleError(function (arg0, arg1) {
            arg0.randomFillSync(arg1);
        }, arguments); },
        __wbg_require_b4edbdcf3e2a1ef0: function() { return handleError(function () {
            const ret = module.require;
            return ret;
        }, arguments); },
        __wbg_static_accessor_GLOBAL_THIS_466428f93b4eaa76: function() {
            const ret = typeof globalThis === 'undefined' ? null : globalThis;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_GLOBAL_c7aea38d4de089bc: function() {
            const ret = typeof global === 'undefined' ? null : global;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_SELF_42d4fae05e59267a: function() {
            const ret = typeof self === 'undefined' ? null : self;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_WINDOW_e0db14a0eba6a812: function() {
            const ret = typeof window === 'undefined' ? null : window;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_subarray_a4cc58201c7359fd: function(arg0, arg1, arg2) {
            const ret = arg0.subarray(arg1 >>> 0, arg2 >>> 0);
            return ret;
        },
        __wbg_versions_276b2795b1c6a219: function(arg0) {
            const ret = arg0.versions;
            return ret;
        },
        __wbindgen_cast_0000000000000001: function(arg0, arg1) {
            // Cast intrinsic for `Ref(Slice(U8)) -> NamedExternref("Uint8Array")`.
            const ret = getArrayU8FromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_cast_0000000000000002: function(arg0, arg1) {
            // Cast intrinsic for `Ref(String) -> Externref`.
            const ret = getStringFromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            const offset = table.grow(4);
            table.set(0, undefined);
            table.set(offset + 0, undefined);
            table.set(offset + 1, null);
            table.set(offset + 2, true);
            table.set(offset + 3, false);
        },
    };
    return {
        __proto__: null,
        "./konclave_wasm_bg.js": import0,
    };
}

const CoordinatorFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_coordinator_free(ptr, 1));
const CreationSessionFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_creationsession_free(ptr, 1));
const DeviceKeyFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_devicekey_free(ptr, 1));
const DkgSessionFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_dkgsession_free(ptr, 1));
const RecoveryCombinerFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_recoverycombiner_free(ptr, 1));
const RecoveryHelperFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_recoveryhelper_free(ptr, 1));
const Round1Finalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_round1_free(ptr, 1));
const SignRequestReadFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_signrequestread_free(ptr, 1));
const TestVaultFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_testvault_free(ptr, 1));
const UfvkAnswerReadFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_ufvkanswerread_free(ptr, 1));

function addToExternrefTable0(obj) {
    const idx = wasm.__externref_table_alloc();
    wasm.__wbindgen_externrefs.set(idx, obj);
    return idx;
}

function _assertClass(instance, klass) {
    if (!(instance instanceof klass)) {
        throw new Error(`expected instance of ${klass.name}`);
    }
}

function getArrayU32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedDataViewMemory0 = null;
function getDataViewMemory0() {
    if (cachedDataViewMemory0 === null || cachedDataViewMemory0.buffer.detached === true || (cachedDataViewMemory0.buffer.detached === undefined && cachedDataViewMemory0.buffer !== wasm.memory.buffer)) {
        cachedDataViewMemory0 = new DataView(wasm.memory.buffer);
    }
    return cachedDataViewMemory0;
}

function getStringFromWasm0(ptr, len) {
    return decodeText(ptr >>> 0, len);
}

let cachedUint32ArrayMemory0 = null;
function getUint32ArrayMemory0() {
    if (cachedUint32ArrayMemory0 === null || cachedUint32ArrayMemory0.byteLength === 0) {
        cachedUint32ArrayMemory0 = new Uint32Array(wasm.memory.buffer);
    }
    return cachedUint32ArrayMemory0;
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function handleError(f, args) {
    try {
        return f.apply(this, args);
    } catch (e) {
        const idx = addToExternrefTable0(e);
        wasm.__wbindgen_exn_store(idx);
    }
}

function isLikeNone(x) {
    return x === undefined || x === null;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayJsValueToWasm0(array, malloc) {
    const ptr = malloc(array.length * 4, 4) >>> 0;
    for (let i = 0; i < array.length; i++) {
        const add = addToExternrefTable0(array[i]);
        getDataViewMemory0().setUint32(ptr + 4 * i, add, true);
    }
    WASM_VECTOR_LEN = array.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(ptr, len) {
    numBytesDecoded += len;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
        cachedTextDecoder.decode();
        numBytesDecoded = len;
    }
    return cachedTextDecoder.decode(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedDataViewMemory0 = null;
    cachedUint32ArrayMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (!module.ok) {
            throw new Error(`failed to fetch Wasm: ${module.status} ${module.statusText} fetching '${module.url}'`);
        }

        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;


    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('konclave_wasm_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
