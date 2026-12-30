//! Architecture B - the helper side of a real `/net` broadcast.
//!
//! In `/net`, the browser devices hold the FROST shares and run the signing ceremony among
//! themselves over the blind relay. This helper (which NEVER sees a share) does the public,
//! non-secret work: it builds and proves the real PCZT for the vault's own address, publishes a
//! **signing request** into a relay room, waits for the aggregate FROST signature the devices
//! produce, injects it, and broadcasts. The share never leaves the browser; the helper sees only
//! public transaction data (and the view-only UFVK) - consistent with Konclave's principle of
//! "internal transparency, external privacy": whoever operates the vault already sees its ledger,
//! while the network and the relay stay blind, and no single device can spend on its own.
//!
//! This module is the wire protocol between the helper and the devices, plus the pure logic that
//! turns a proven PCZT's extract output into a request and validates the devices' response back
//! into the `(action_index, signature)` pairs that `konclave-signer inject` consumes. The relay
//! transport, the native build/prove/broadcast, and the UI ceremony are wired around it.

use serde::{Deserialize, Serialize};

use crate::relay_client::{RelayClient, Transport};
use crate::signer::SigningInput;
use crate::tools::ToolError;

/// One spend the ceremony must authorize: its action index and the Orchard/Ironwood randomizer
/// (alpha) it must sign under. Both are public.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SpendReq {
    pub index: u32,
    /// 64-hex of the 32-byte redpallas randomizer.
    pub alpha: String,
}

/// What the helper publishes into the relay room. Carries the shielded sighash, the per-spend
/// randomizers, and the proven PCZT (hex) so each device can independently confirm what it is
/// signing (via `describeOutputs`) before it signs. No secret material.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SignRequest {
    /// Discriminator so a device can tell this apart from ceremony traffic in the same room.
    pub kind: String,
    /// 64-hex of the 32-byte shielded sighash.
    pub sighash: String,
    pub spends: Vec<SpendReq>,
    /// Hex of the proven PCZT bytes (well under the relay's 128 KiB message cap).
    pub pczt_hex: String,
}

/// One aggregate FROST signature the devices produced for a requested spend.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SigResp {
    pub index: u32,
    /// 128-hex of the 64-byte redpallas signature.
    pub sig: String,
}

/// What the devices return over the relay: exactly one aggregate signature per requested spend.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SignResponse {
    pub kind: String,
    pub sigs: Vec<SigResp>,
}

/// The `kind` tags, so both sides agree on the discriminators.
pub use konclave_seal::formats::SIGN_REQUEST_V0 as REQUEST_KIND;
pub const RESPONSE_KIND: &str = "net-sign-response";
/// A SignRequest SEALED to the registered devices (#63): the plaintext request is ECIES-sealed to
/// each device's comms pubkey, so the relay carries only ciphertext instead of the cleartext
/// recipient + amount. A device finds the box addressed to its pubkey and opens it.
pub use konclave_seal::formats::SIGN_REQUEST_V1 as SEALED_REQUEST_KIND;

/// The sealed wire message, HYBRID so its size is flat in the signer count (#63): `body` is the
/// request encrypted ONCE under a random symmetric key (hex of `seal_body`), and each `boxes` entry
/// seals that 32-byte key to one device's comms pubkey (hex of `seal(pub, key, aad = pub)`), keyed by
/// the pubkey. A device opens its box for the key, then `open_body`s the shared body.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SealedRequest {
    pub kind: String,
    pub body: String,
    pub boxes: std::collections::BTreeMap<String, String>,
}

/// The largest message the relay accepts. The signing request crosses it as ONE message, so this is
/// also the ceiling on how large a payment the devices can be asked to sign (#821).
pub const RELAY_MAX_DATA: usize = konclave_http::RELAY_MAX_DATA;

/// The published PCZT's size model (#1283). It lives in `konclave-seal`, beside the sealing it is
/// measured through, so the seal's own capacity test and this crate read one copy.
pub use konclave_seal::sign_request::{PCZT_BYTES_PER_ACTION, PCZT_FIXED_BYTES};

/// The address length the per-action part already covers: a mainnet unified address of three receivers,
/// in characters. The transaction carries the address of each paid line as it was given, so every
/// character past this one is one more byte ([`address_bytes_over_model`]).
pub const PCZT_ADDRESS_CHARS: usize = 213;

/// What the paid addresses add to the modelled size: for each line, the characters of its address past
/// [`PCZT_ADDRESS_CHARS`]. Zero for ordinary addresses.
pub fn address_bytes_over_model<'a>(addresses: impl IntoIterator<Item = &'a str>) -> usize {
    addresses
        .into_iter()
        .map(|a| a.len().saturating_sub(PCZT_ADDRESS_CHARS))
        .sum()
}

// The relay sizes what it keeps of a room from this number and cannot see the estimate it comes from,
// so a change to the estimate stops the build here until the relay's number follows it (#1283).
// `the_largest_signable_transaction_per_vault_size` checks the action count the same way.
// To mutate either constant when checking the size tests, switch this assertion off first. With it on,
// the build fails here and no size test has run, so that failure proves nothing about the tests.
const _: () = assert!(
    PCZT_FIXED_BYTES + PCZT_BYTES_PER_ACTION * konclave_http::MAX_UNSEALED_ACTIONS
        == konclave_http::MAX_UNSEALED_PCZT
);

/// Which encoding of the signing request a send publishes (#821). `V1` is the JSON request, sealed
/// to the devices or, with none registered, in clear text. `V2` is `konclave_seal::sign_request`'s
/// binary request, which drops the hex and the per-spend list and so carries a larger transaction;
/// it is always sealed, so it needs at least one registered device.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestVersion {
    V1,
    V2,
}

/// The length of the signing request for a transaction of `actions` actions at the modelled size plus
/// `extra` bytes, sealed by the real sealing to `devices` devices (none: the plaintext request, for `V1`). For `V1`
/// every action is taken to be a real spend with a large index; for `V2` the request carries a
/// content hash. Each is the largest a request of that many actions can be in its version.
fn sealed_len_at_model(
    actions: usize,
    devices: usize,
    version: RequestVersion,
    extra: usize,
) -> usize {
    let pczt = vec![0x5a; PCZT_FIXED_BYTES + PCZT_BYTES_PER_ACTION * actions + extra];
    let keys: Vec<[u8; 32]> = (0..devices)
        .map(|_| konclave_seal::DeviceKey::generate().public_bytes())
        .collect();
    // The sealing of a well-formed request to fresh keys does not fail; if it ever did, the length
    // of nothing would answer "fits", so it answers "does not fit" instead. A PCZT over the seal's
    // own ceiling is refused by `seal_v2`, which answers the same.
    let wire = match version {
        RequestVersion::V1 => {
            let req = SignRequest {
                kind: REQUEST_KIND.into(),
                sighash: "cd".repeat(32),
                spends: (0..actions)
                    .map(|i| SpendReq {
                        index: u32::MAX - i as u32,
                        alpha: "ab".repeat(32),
                    })
                    .collect(),
                pczt_hex: hexenc(&pczt),
            };
            let pubs: Vec<String> = keys.iter().map(|k| hexenc(k)).collect();
            seal_request_wire_in(&req, &pubs, version)
        }
        RequestVersion::V2 => {
            let req = konclave_seal::sign_request::SignRequestV2 {
                sighash: [0xcd; 32],
                content: Some([0xef; 32]),
                pczt,
            };
            konclave_seal::sign_request::seal_v2(&req, &keys)
        }
    };
    wire.map_or(usize::MAX, |w| w.len())
}

/// The most actions a transaction can carry and still have its signing request, in `version` and
/// sealed to `devices` devices, fit the relay at the modelled size (#821). Asked of the real sealing,
/// not of a formula beside it, and remembered per version and device count up to
/// [`crate::helper::MAX_SEATS`]. For ordinary addresses: a proposal and its send both ask
/// [`max_signable_actions_paying`], which also counts the length of each address.
///
/// It depends on the vault: each device adds a box to the request, so a 2-of-3 can sign a larger
/// transaction than a 32-seat vault. A count, so it can be asked of the UNPROVEN transaction at
/// proposal time; the exact answer is the sealed request's own length, which the send checks before
/// publishing. `V2` answers 0 with no device (it is never sent unsealed) and, through the seal's own
/// refusal, above the most devices it seals to. Pinned per device count by
/// `the_largest_signable_transaction_per_vault_size`.
pub fn max_signable_actions_in(devices: usize, version: RequestVersion) -> usize {
    const SEATS: usize = crate::helper::MAX_SEATS as usize;
    static KNOWN: [[std::sync::OnceLock<usize>; SEATS + 1]; 2] =
        [const { [const { std::sync::OnceLock::new() }; SEATS + 1] }; 2];
    if version == RequestVersion::V2 && devices == 0 {
        return 0;
    }
    let derive = || largest_fitting(devices, version, 0);
    match KNOWN[version as usize].get(devices) {
        Some(cell) => *cell.get_or_init(derive),
        None => derive(),
    }
}

/// The most actions whose request, at the modelled size plus `extra` bytes, fits the relay.
fn largest_fitting(devices: usize, version: RequestVersion, extra: usize) -> usize {
    (1..)
        .find(|&n| sealed_len_at_model(n, devices, version, extra) > RELAY_MAX_DATA)
        .map_or(0, |over| over - 1)
}

/// The one cap a proposal and its send both ask: [`max_signable_actions`], with the length of each
/// paid address counted. Zero when the addresses alone fill the request.
pub fn max_signable_actions_paying<'a>(
    devices: usize,
    addresses: impl IntoIterator<Item = &'a str>,
) -> usize {
    match address_bytes_over_model(addresses) {
        0 => max_signable_actions(devices),
        extra => largest_fitting(devices, RequestVersion::V1, extra),
    }
}

/// The cap of the first request, which every device reads.
pub fn max_signable_actions(devices: usize) -> usize {
    max_signable_actions_in(devices, RequestVersion::V1)
}

/// What the devices a request is sealed to say they read, for choosing its version (#821): `V1`
/// whenever it carries the payment and the payment is not content-bound; otherwise `V2`, if at least
/// `threshold` of them declare it. Counted over the request's recipients, never over the registry: a
/// record no request is sealed to reads nothing, and a request that goes out unsealed has none. The declarations are unauthenticated hints (see
/// [`crate::helper::DeviceRecord::reads_sign_request`]): a false one can only keep a payment from
/// being signed, never change what is signed.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RequestReaders {
    /// Per distinct recipient key: the newest request version it says it reads.
    pub declared: Vec<Option<u16>>,
    pub threshold: u16,
}

impl RequestReaders {
    /// Of `recipients`, the keys a request is sealed to (none when it goes out unsealed). A key named
    /// twice counts once, and a key on several records reads only what every one of them declares.
    pub fn for_recipients(
        records: &[crate::helper::DeviceRecord],
        recipients: &[String],
        threshold: u16,
    ) -> RequestReaders {
        let mut keys: Vec<&String> = Vec::new();
        for key in recipients {
            if !keys.iter().any(|k| crate::helper::same_key(k, key)) {
                keys.push(key);
            }
        }
        let declared = keys
            .iter()
            .map(|key| {
                records
                    .iter()
                    .filter(|r| crate::helper::same_key(&r.comms, key))
                    .map(|r| r.reads_sign_request)
                    .reduce(|a, b| a.zip(b).map(|(a, b)| a.min(b)))
                    .flatten()
            })
            .collect();
        RequestReaders {
            declared,
            threshold,
        }
    }

    fn reads_v2(v: &Option<u16>) -> bool {
        v.is_some_and(|v| v >= 2)
    }

    fn a_quorum_reads_v2(&self) -> bool {
        self.declared.iter().filter(|v| Self::reads_v2(v)).count() >= self.threshold.max(1) as usize
    }

    /// The most actions a send of this vault can carry, sealed to `devices` devices: the largest
    /// count [`Self::version_for`] gives a version, so the two can never disagree.
    pub fn cap(&self, devices: usize, content_bound: bool) -> usize {
        let mut caps =
            [RequestVersion::V1, RequestVersion::V2].map(|v| max_signable_actions_in(devices, v));
        caps.sort_unstable_by(|a, b| b.cmp(a));
        caps.into_iter()
            .find(|&n| self.version_for(n, devices, content_bound).is_some())
            .unwrap_or(0)
    }

    /// The version a transaction of `actions` actions goes out in, sealed to `devices` devices, or
    /// `None` when neither version can carry it to enough devices. The first whenever it carries the
    /// payment and the payment is not content-bound, even if every device says it reads the second:
    /// that report is not authenticated, so a member could claim it for every seat and stall every
    /// payment on a request no device reads.
    pub fn version_for(
        &self,
        actions: usize,
        devices: usize,
        content_bound: bool,
    ) -> Option<RequestVersion> {
        self.choose(Some(actions), devices, content_bound)
    }

    /// The version for a transaction whose actions cannot be counted: the first, whose size check
    /// then judges it, unless the payment is content-bound, which never goes out in the first.
    pub fn version_for_uncounted(&self, content_bound: bool) -> Option<RequestVersion> {
        self.choose(None, 0, content_bound)
    }

    /// The one rule behind both: `None` actions is a count that could not be made.
    fn choose(
        &self,
        actions: Option<usize>,
        devices: usize,
        content_bound: bool,
    ) -> Option<RequestVersion> {
        let v1_carries =
            actions.is_none_or(|a| a <= max_signable_actions_in(devices, RequestVersion::V1));
        if !content_bound && v1_carries {
            return Some(RequestVersion::V1);
        }
        let v2_fits = actions? <= max_signable_actions_in(devices, RequestVersion::V2);
        (self.a_quorum_reads_v2() && v2_fits).then_some(RequestVersion::V2)
    }
}

/// A transaction too large to be signed in one request: it carries `actions` and the request can
/// carry at most `max`. `payroll` says which plan it is, so the app words the remedy for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TooLarge {
    pub actions: usize,
    pub max: usize,
    pub payroll: bool,
}

/// The marker a [`TooLarge`] refusal carries through [`ToolError`], so the coordinator can answer it
/// as a refusal of its own and not as a failed send.
const TOO_LARGE: &str = "too-large";

impl TooLarge {
    /// The refusal as the send path returns it.
    pub fn into_error(self) -> ToolError {
        let kind = if self.payroll { "payroll" } else { "payment" };
        ToolError::parse(
            format!("{TOO_LARGE}:{kind}:{}:{}", self.actions, self.max),
            format!(
                "this transaction needs {} actions and one signing request can carry at most {}",
                self.actions, self.max
            ),
        )
    }

    /// The refusal `e` is, if it is one.
    pub fn of(e: &ToolError) -> Option<TooLarge> {
        let ToolError::Parse { what, .. } = e else {
            return None;
        };
        let mut parts = what.strip_prefix(TOO_LARGE)?.strip_prefix(':')?.split(':');
        let payroll = match parts.next()? {
            "payroll" => true,
            "payment" => false,
            _ => return None,
        };
        let actions = parts.next()?.parse().ok()?;
        let max = parts.next()?.parse().ok()?;
        parts.next().is_none().then_some(TooLarge {
            actions,
            max,
            payroll,
        })
    }
}

/// Inject-ready signatures: one `(action_index, 64-byte redpallas signature)` per real spend.
pub type SpendSigs = Vec<(usize, [u8; 64])>;

fn hexenc(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

fn hexdec(s: &str, what: &str) -> Result<Vec<u8>, String> {
    konclave_seal::hex::decode(s).ok_or_else(|| format!("{what}: invalid hex"))
}

impl SignRequest {
    /// Build the request the devices sign, from a proven PCZT's extract output and its bytes.
    pub fn from_signing_input(input: &SigningInput, pczt_bytes: &[u8]) -> SignRequest {
        SignRequest {
            kind: REQUEST_KIND.to_string(),
            sighash: hexenc(&input.sighash),
            spends: input
                .randomizers
                .iter()
                .map(|r| SpendReq {
                    index: r.action_index as u32,
                    alpha: hexenc(&r.alpha),
                })
                .collect(),
            pczt_hex: hexenc(pczt_bytes),
        }
    }
}

impl SignResponse {
    /// Validate that the devices signed EXACTLY the requested spends - no missing, extra, or
    /// duplicate index - and decode each signature into the `(action_index, 64-byte sig)` form
    /// `konclave-signer inject` consumes. Any mismatch is an error, so a partially-signed or
    /// tampered response can never be injected into a broadcast (a boundary, §6.8).
    pub fn into_sigs(&self, req: &SignRequest) -> Result<SpendSigs, String> {
        if self.kind != RESPONSE_KIND {
            return Err(format!("unexpected response kind {:?}", self.kind));
        }
        if self.sigs.len() != req.spends.len() {
            return Err(format!(
                "expected {} signatures, got {}",
                req.spends.len(),
                self.sigs.len()
            ));
        }
        let mut out = Vec::with_capacity(self.sigs.len());
        for spend in &req.spends {
            let matches: Vec<&SigResp> = self
                .sigs
                .iter()
                .filter(|s| s.index == spend.index)
                .collect();
            match matches.as_slice() {
                [one] => {
                    let bytes = hexdec(&one.sig, "signature")?;
                    let arr: [u8; 64] = bytes.try_into().map_err(|_| {
                        format!("signature for index {} is not 64 bytes", spend.index)
                    })?;
                    out.push((spend.index as usize, arr));
                }
                [] => return Err(format!("no signature for spend index {}", spend.index)),
                _ => {
                    return Err(format!(
                        "duplicate signatures for spend index {}",
                        spend.index
                    ))
                }
            }
        }
        Ok(out)
    }
}

/// Publish the signing request into the relay room (the helper's first move). Returns the
/// sequence it was posted at, so a caller can start polling for the response strictly after it.
pub fn publish_request<T: Transport>(
    client: &RelayClient<T>,
    req: &SignRequest,
) -> Result<u64, String> {
    let data = serde_json::to_string(req).map_err(|e| format!("encode request: {e}"))?;
    client.post(&data)
}

/// Build the wire message for a signing request, SEALED to the registered devices (#63). With one or
/// more `device_pubs`, the request is sealed to each device's comms pubkey, so the relay sees only
/// ciphertext. With NONE registered, a `V1` request falls back to the plaintext request - the compat
/// path so a device on a build that predates registration still receives a request it understands -
/// and a `V2` request is refused: it is never sent unsealed. A `V2` request carries the same sighash
/// and PCZT as `req`, and no content hash until a proposal is bound to one (#567).
pub fn seal_request_wire_in(
    req: &SignRequest,
    device_pubs: &[String],
    version: RequestVersion,
) -> Result<String, String> {
    if version == RequestVersion::V2 {
        let fixed = |h: &str, what: &str| -> Result<[u8; 32], String> {
            hexdec(h, what)?
                .try_into()
                .map_err(|_| format!("{what} is not 32 bytes"))
        };
        let keys = device_pubs
            .iter()
            .map(|p| fixed(p, "device pubkey"))
            .collect::<Result<Vec<_>, _>>()?;
        let v2 = konclave_seal::sign_request::SignRequestV2 {
            sighash: fixed(&req.sighash, "sighash")?,
            content: None,
            pczt: hexdec(&req.pczt_hex, "pczt")?,
        };
        return konclave_seal::sign_request::seal_v2(&v2, &keys);
    }
    if device_pubs.is_empty() {
        return serde_json::to_string(req).map_err(|e| format!("encode request: {e}"));
    }
    let plaintext = serde_json::to_string(req).map_err(|e| format!("encode request: {e}"))?;
    // The hybrid envelope now lives in `konclave_seal::envelope` (re-exported as `crate::envelope`), because sealing the viewing key
    // (#481) needs the identical shape and two copies of a wire format is the worst kind to have:
    // both ends must agree byte for byte, and a drift surfaces as "wrong key or tampering" with no
    // way to tell which end is wrong.
    let env =
        crate::envelope::seal_to_devices(SEALED_REQUEST_KIND, plaintext.as_bytes(), device_pubs)?
            .ok_or_else(|| "no devices to seal to".to_string())?;
    serde_json::to_string(&env).map_err(|e| format!("encode sealed request: {e}"))
}

/// The first request, which every device reads.
pub fn seal_request_wire(req: &SignRequest, device_pubs: &[String]) -> Result<String, String> {
    seal_request_wire_in(req, device_pubs, RequestVersion::V1)
}

/// The most candidate answers one poll looks at. Each is verified by trial-injecting it, a
/// subprocess, so the work of one poll is bounded here. Only a message that decodes and covers the
/// request counts; such messages posted by another room writer still use the cap and delay the real
/// answer, and the relay's room can drop old messages under a flood. Authenticating room writes is
/// what removes that, not this number.
pub const MAX_CANDIDATES_PER_POLL: usize = 16;

/// What verifying one candidate answer found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// The signatures verify against the request: this is the devices' answer.
    Valid,
    /// The check ran and the signatures do not verify: noise, passed over.
    Invalid,
    /// The check itself did not run (the signer could not start, an I/O failure). Says nothing
    /// about the candidate.
    CouldNotRun,
}

impl From<bool> for Verdict {
    fn from(ok: bool) -> Verdict {
        if ok {
            Verdict::Valid
        } else {
            Verdict::Invalid
        }
    }
}

/// How many polls one candidate whose check did not run is read again before it is passed over.
/// A transient fault (the signer could not start once) clears within that; a fault that repeats on
/// one message must not hold the cursor and hide every answer behind it.
pub const MAX_RETRIES_PER_CANDIDATE: u8 = 3;

/// What [`collect_response_retrying`] remembers between polls: the candidate whose check did not
/// run, and how many more polls it may be read again.
#[derive(Debug, Default)]
pub struct Retries {
    held: Option<(u64, u8)>,
}

/// One poll, with no memory between polls: a candidate whose check did not run is read again on the
/// next call. The send uses [`collect_response_retrying`], which also bounds how often.
pub fn collect_response<T: Transport, V: Into<Verdict>>(
    client: &RelayClient<T>,
    req: &SignRequest,
    since: u64,
    verify: impl Fn(&SpendSigs) -> V,
) -> Result<(Option<SpendSigs>, u64), String> {
    collect_response_retrying(client, req, since, verify, &mut Retries::default())
}

/// Look for the devices' signing response after `since`. Returns `(Some(sigs), next)` once a
/// valid response has arrived - decoded into the inject-ready `(action_index, sig)` pairs - or
/// `(None, next)` while still waiting. A message that does not decode, does not cover the request
/// exactly or does not verify is passed over as noise, so only a verified response is accepted and a
/// partial or tampered reply can't slip through to a broadcast.
///
/// The cap of a poll counts only the candidates that cost a check (they decode and cover the
/// request); the rest cost nothing and do not use it up. A candidate whose check did not run is not
/// judged: `next` stops just before it so the next poll reads it again, at most
/// [`MAX_RETRIES_PER_CANDIDATE`] more times, after which it is passed over.
/// The caller owns the retry loop and its delay, keeping this synchronous and testable.
pub fn collect_response_retrying<T: Transport, V: Into<Verdict>>(
    client: &RelayClient<T>,
    req: &SignRequest,
    since: u64,
    verify: impl Fn(&SpendSigs) -> V,
    retries: &mut Retries,
) -> Result<(Option<SpendSigs>, u64), String> {
    let (candidates, next) = client.matching(
        since,
        |d| decode_covering(d, req).is_some(),
        MAX_CANDIDATES_PER_POLL,
    )?;
    // Look at every candidate of the poll, in order, and take the first that is real. Pass over one
    // that does not VERIFY and go on to the next (#391). Only a real, verified response is accepted;
    // a bad one is noise, never fatal.
    for msg in candidates {
        let Some(sigs) = decode_covering(&msg.data, req) else {
            continue;
        };
        match verify(&sigs).into() {
            Verdict::Valid => {
                retries.held = None;
                return Ok((Some(sigs), next));
            }
            Verdict::Invalid => {}
            Verdict::CouldNotRun => {
                let left = match retries.held {
                    Some((seq, left)) if seq == msg.seq => left,
                    _ => MAX_RETRIES_PER_CANDIDATE,
                };
                // Held only for a message strictly after `since` (a relay that answered otherwise is
                // not trusted to number its messages), so the cursor never moves backwards.
                if left > 0 && msg.seq > since {
                    retries.held = Some((msg.seq, left - 1));
                    return Ok((None, msg.seq - 1));
                }
                retries.held = None;
            }
        }
    }
    Ok((None, next))
}

/// A message that decodes as an answer covering `req` exactly, or `None`. Costs no subprocess.
fn decode_covering(data: &str, req: &SignRequest) -> Option<SpendSigs> {
    if !data.contains(RESPONSE_KIND) {
        return None;
    }
    serde_json::from_str::<SignResponse>(data)
        .ok()
        .and_then(|resp| resp.into_sigs(req).ok())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::signer::{Randomizer, SigningInput};

    // The extract output of the real Ironwood (V6) test vector: sighash + four per-spend alphas.
    fn ironwood_input() -> SigningInput {
        let h = |s: &str| -> [u8; 32] { hexdec(s, "t").unwrap().try_into().unwrap() };
        SigningInput {
            sighash: h("332de126200c22131337474ae50367218ec87815c23d297dcdc8278ecb8903b0"),
            randomizers: vec![
                Randomizer {
                    action_index: 0,
                    alpha: h("63267dad44b3621cd5246056295def55bd012cb053de4ba7af406e35d4ba4734"),
                },
                Randomizer {
                    action_index: 1,
                    alpha: h("1b27bf7dd00d209b49cd36397efd8c4bad9484eddc4670584de057aee5345f13"),
                },
                Randomizer {
                    action_index: 2,
                    alpha: h("913221d4e7411e6a0504b980867180a8915b35421297010400009ddcc35ade28"),
                },
                Randomizer {
                    action_index: 3,
                    alpha: h("cf92a74546950873969d7540a65ccaaaf849f73f62ca7ae50ccab671cb023512"),
                },
            ],
        }
    }

    #[test]
    fn a_sealed_request_hides_the_payment_from_the_relay_but_opens_for_a_registered_device() {
        use konclave_seal::{device_key_from_share, open};
        let req = SignRequest::from_signing_input(&ironwood_input(), &[0xde, 0xad, 0xbe, 0xef]);

        // Two devices register their share-derived comms pubkeys.
        let dev_a = device_key_from_share(b"device A share");
        let dev_b = device_key_from_share(b"device B share");
        let pub_a = hexenc(&dev_a.public_bytes());
        let pub_b = hexenc(&dev_b.public_bytes());

        let wire = seal_request_wire(&req, &[pub_a.clone(), pub_b.clone()]).unwrap();

        // THE POINT: the relay sees only ciphertext - the sighash and the PCZT must not appear.
        assert!(wire.contains(SEALED_REQUEST_KIND), "sealed wire kind");
        assert!(
            !wire.contains(&req.sighash),
            "the sighash must not leak to the relay"
        );
        assert!(
            !wire.contains(&req.pczt_hex),
            "the PCZT must not leak to the relay"
        );

        // Device A opens its own box for the key (AAD = its pubkey), then opens the shared body.
        let sealed: SealedRequest = serde_json::from_str(&wire).unwrap();
        let box_a = hexdec(sealed.boxes.get(&pub_a).unwrap(), "box").unwrap();
        let key: [u8; 32] = open(&dev_a, &box_a, &dev_a.public_bytes())
            .unwrap()
            .try_into()
            .expect("a box holds the 32-byte body key");
        let body = hexdec(&sealed.body, "body").unwrap();
        let got: SignRequest =
            serde_json::from_slice(&konclave_seal::open_body(&key, &body).unwrap()).unwrap();
        assert_eq!(got, req);
        assert!(
            sealed.boxes.contains_key(&pub_b),
            "device B has its own box too"
        );

        // A device NOT in the set cannot open A's box.
        let mallory = device_key_from_share(b"outsider share");
        assert!(open(&mallory, &box_a, &dev_a.public_bytes()).is_err());
    }

    #[test]
    fn a_sealed_request_stays_flat_in_the_signer_count() {
        // The regression the live test caught (#63): sealing the whole body PER device blew the
        // relay's 128 KiB cap. Hybrid sealing keeps the wire ~one body plus a tiny box per device,
        // so adding signers adds key-boxes, not whole bodies.
        use konclave_seal::device_key_from_share;
        // A realistic ~8 KiB PCZT (the real send was ~12 KiB; two boxes of it already hit 99 KiB).
        let req = SignRequest::from_signing_input(&ironwood_input(), &vec![0x5a; 8192]);
        let pubs = |n: usize| -> Vec<String> {
            (0..n)
                .map(|i| hexenc(&device_key_from_share(&[i as u8, 0xab]).public_bytes()))
                .collect()
        };
        let w2 = seal_request_wire(&req, &pubs(2)).unwrap().len();
        let w8 = seal_request_wire(&req, &pubs(8)).unwrap().len();
        // Six more signers add six small key-boxes, a tiny fraction of the body - NOT six more
        // bodies (which is what the old per-device sealing did, and what overflowed the cap).
        assert!(
            w8 - w2 < w2 / 5,
            "wire grew {} bytes for +6 signers (2-signer wire is {}); that is not flat",
            w8 - w2,
            w2,
        );
    }

    #[test]
    fn no_registered_keys_falls_back_to_a_plaintext_request() {
        // Compat during rollout: with nobody registered, the request is the normal plaintext, so a
        // device on a build that predates registration still receives a request it understands.
        let req = SignRequest::from_signing_input(&ironwood_input(), &[1, 2, 3]);
        let wire = seal_request_wire(&req, &[]).unwrap();
        let back: SignRequest = serde_json::from_str(&wire).unwrap();
        assert_eq!(back, req);
    }

    #[test]
    fn request_carries_sighash_spends_and_pczt() {
        let req = SignRequest::from_signing_input(&ironwood_input(), &[0xde, 0xad, 0xbe, 0xef]);
        assert_eq!(req.kind, REQUEST_KIND);
        assert_eq!(
            req.sighash,
            "332de126200c22131337474ae50367218ec87815c23d297dcdc8278ecb8903b0"
        );
        assert_eq!(req.spends.len(), 4);
        assert_eq!(req.spends[0].index, 0);
        assert_eq!(req.spends[3].index, 3);
        assert_eq!(req.pczt_hex, "deadbeef");
    }

    #[test]
    fn request_round_trips_through_json() {
        let req = SignRequest::from_signing_input(&ironwood_input(), &[1, 2, 3]);
        let json = serde_json::to_string(&req).unwrap();
        let back: SignRequest = serde_json::from_str(&json).unwrap();
        assert_eq!(req, back);
    }

    fn response_for(req: &SignRequest) -> SignResponse {
        SignResponse {
            kind: RESPONSE_KIND.to_string(),
            sigs: req
                .spends
                .iter()
                .map(|s| SigResp {
                    index: s.index,
                    sig: "ab".repeat(64),
                })
                .collect(),
        }
    }

    #[test]
    fn matching_response_decodes_to_one_sig_per_spend() {
        let req = SignRequest::from_signing_input(&ironwood_input(), &[]);
        let sigs = response_for(&req).into_sigs(&req).unwrap();
        assert_eq!(sigs.len(), 4);
        assert_eq!(sigs[0], (0, [0xabu8; 64]));
        assert_eq!(sigs[3].0, 3);
    }

    #[test]
    fn response_must_cover_every_spend_exactly() {
        let req = SignRequest::from_signing_input(&ironwood_input(), &[]);

        // Missing one signature.
        let mut short = response_for(&req);
        short.sigs.pop();
        assert!(short.into_sigs(&req).is_err());

        // A signature for an index that was not requested.
        let mut wrong = response_for(&req);
        wrong.sigs[0].index = 99;
        assert!(wrong.into_sigs(&req).is_err());

        // A duplicate for one index (and none for another) - same count, still rejected.
        let mut dup = response_for(&req);
        dup.sigs[1].index = 0;
        assert!(dup.into_sigs(&req).is_err());

        // Wrong response kind.
        let mut badkind = response_for(&req);
        badkind.kind = "something-else".to_string();
        assert!(badkind.into_sigs(&req).is_err());

        // Malformed signature hex (wrong length).
        let mut badsig = response_for(&req);
        badsig.sigs[0].sig = "ab".repeat(10);
        assert!(badsig.into_sigs(&req).is_err());
    }

    /// A response comes out of a room anyone who can compute the room may write to: whatever its
    /// signature field holds, the answer is an error.
    #[test]
    fn a_signature_that_is_not_ascii_hex_is_an_error() {
        let req = SignRequest::from_signing_input(&ironwood_input(), &[]);
        for bad in [
            "€€".to_string(),
            "ab€c".to_string(),
            "€".repeat(64),
            format!("{}€", "ab".repeat(63)),
            "+f".repeat(64),
        ] {
            let mut r = response_for(&req);
            r.sigs[0].sig = bad.clone();
            assert!(r.into_sigs(&req).is_err(), "{bad:?}");
        }
    }

    // ---- The relay handshake, end to end in-process (helper <-> relay <-> device) ----

    use crate::relay::RelayState;
    use crate::relay_client::{RelayClient, Transport};
    use std::sync::Arc;

    /// A test transport routing straight to a real `RelayState` (no sockets, fixed clock), so the
    /// handshake test exercises the client, the relay, and this flow together.
    struct LocalRelay {
        state: Arc<RelayState>,
    }
    impl Transport for LocalRelay {
        fn post(&self, url: &str, body: &[u8]) -> Result<Vec<u8>, String> {
            let raw = &url[url.find("/api/relay/").unwrap()..];
            let path = raw.split('?').next().unwrap();
            let r = self.state.handle("POST", path, raw, body, 1000);
            (r.status == 200)
                .then_some(r.body)
                .ok_or(format!("relay {}", r.status))
        }
        fn get(&self, url: &str) -> Result<Vec<u8>, String> {
            let raw = &url[url.find("/api/relay/").unwrap()..];
            let path = raw.split('?').next().unwrap();
            let r = self.state.handle("GET", path, raw, &[], 1000);
            (r.status == 200)
                .then_some(r.body)
                .ok_or(format!("relay {}", r.status))
        }
    }
    fn client(state: Arc<RelayState>, from: &str) -> RelayClient<LocalRelay> {
        RelayClient::new(LocalRelay { state }, "", "vault-room", from)
    }

    #[test]
    fn a_response_that_fails_verification_is_skipped_not_accepted() {
        // #391: an outsider who knows the (public) room can post a structurally-valid but
        // cryptographically-bogus net-sign-response. It must NOT be accepted (and then kill the
        // send at inject) - the collector must skip it when `verify` rejects it.
        let state = Arc::new(RelayState::new());
        let helper = client(state.clone(), "helper");
        let attacker = client(state, "attacker");
        let req = SignRequest::from_signing_input(&ironwood_input(), &[0xaa, 0xbb]);
        publish_request(&helper, &req).unwrap();

        // The attacker posts a well-formed-but-bogus response into the room.
        let bogus = response_for(&req);
        attacker
            .post(&serde_json::to_string(&bogus).unwrap())
            .unwrap();

        // With a verifier that rejects it, the collector returns NOTHING - the bogus message is
        // skipped, the send keeps waiting for the real one.
        let (got, _next) = collect_response(&helper, &req, 0, |_| false).unwrap();
        assert!(
            got.is_none(),
            "a response that does not verify must be skipped, not accepted"
        );
    }

    #[test]
    fn a_verified_response_is_accepted() {
        let state = Arc::new(RelayState::new());
        let helper = client(state.clone(), "helper");
        let device = client(state, "device");
        let req = SignRequest::from_signing_input(&ironwood_input(), &[0xaa, 0xbb]);
        publish_request(&helper, &req).unwrap();
        device
            .post(&serde_json::to_string(&response_for(&req)).unwrap())
            .unwrap();

        let (got, _next) = collect_response(&helper, &req, 0, |_| true).unwrap();
        assert!(got.is_some(), "a response that verifies is accepted");
    }

    #[test]
    fn a_malformed_response_is_skipped_not_fatal() {
        // A garbage message containing the response marker must be skipped, never abort the send.
        let state = Arc::new(RelayState::new());
        let helper = client(state.clone(), "helper");
        let attacker = client(state, "attacker");
        let req = SignRequest::from_signing_input(&ironwood_input(), &[0xaa, 0xbb]);
        publish_request(&helper, &req).unwrap();
        attacker
            .post(&format!(
                "{{\"kind\":\"{RESPONSE_KIND}\",\"garbage\":true}}"
            ))
            .unwrap();

        let (got, _next) = collect_response(&helper, &req, 0, |_| true).unwrap();
        assert!(
            got.is_none(),
            "a malformed response must be skipped, not fatal"
        );
    }

    /// A message that carries the response marker and is not the response is passed over, and the
    /// real one after it is still looked at.
    #[test]
    fn a_message_that_is_not_the_answer_is_passed_over() {
        let state = Arc::new(RelayState::new());
        let helper = client(state.clone(), "helper");
        let other_writer = client(state.clone(), "other_writer");
        let device = client(state, "device");
        let req = SignRequest::from_signing_input(&ironwood_input(), &[0xaa, 0xbb]);
        let posted = publish_request(&helper, &req).unwrap();

        // Ahead of the real answer, in the same poll: one that does not parse, and one that parses and
        // covers the request but carries signatures that do not verify.
        other_writer
            .post(&format!(
                "{{\"kind\":\"{RESPONSE_KIND}\",\"garbage\":true}}"
            ))
            .unwrap();
        let mut bogus = response_for(&req);
        for s in &mut bogus.sigs {
            s.sig = "cd".repeat(64);
        }
        other_writer
            .post(&serde_json::to_string(&bogus).unwrap())
            .unwrap();
        device
            .post(&serde_json::to_string(&response_for(&req)).unwrap())
            .unwrap();

        let real = |sigs: &SpendSigs| sigs.iter().all(|(_, sig)| *sig == [0xabu8; 64]);
        let (got, _) = collect_response(&helper, &req, posted, real).unwrap();
        assert!(got.is_some(), "the devices' answer was not looked at");
    }

    /// One poll's reading is bounded here, and the next poll reads what the previous one left: each
    /// candidate is looked at once and none is skipped. This bounds the coordinator's work.
    #[test]
    fn candidates_past_one_polls_reading_are_read_by_the_next() {
        let state = Arc::new(RelayState::new());
        let helper = client(state.clone(), "helper");
        let other_writer = client(state.clone(), "other_writer");
        let device = client(state, "device");
        let req = SignRequest::from_signing_input(&ironwood_input(), &[0xaa, 0xbb]);
        let mut since = publish_request(&helper, &req).unwrap();

        let mut bogus = response_for(&req);
        for s in &mut bogus.sigs {
            s.sig = "cd".repeat(64);
        }
        let junk = serde_json::to_string(&bogus).unwrap();
        for _ in 0..40 {
            other_writer.post(&junk).unwrap();
        }
        device
            .post(&serde_json::to_string(&response_for(&req)).unwrap())
            .unwrap();

        let checked = std::cell::Cell::new(0usize);
        let mut per_poll = vec![];
        let mut found = None;
        for _ in 0..10 {
            checked.set(0);
            let (got, next) = collect_response(&helper, &req, since, |sigs| {
                checked.set(checked.get() + 1);
                sigs.iter().all(|(_, sig)| *sig == [0xabu8; 64])
            })
            .unwrap();
            per_poll.push(checked.get());
            since = next;
            if got.is_some() {
                found = got;
                break;
            }
        }
        assert!(found.is_some(), "the real answer was reached: {per_poll:?}");
        assert!(
            per_poll.iter().all(|n| *n <= MAX_CANDIDATES_PER_POLL),
            "every poll stayed within the cap: {per_poll:?}"
        );
        assert_eq!(
            per_poll.iter().sum::<usize>(),
            41,
            "all 40 junk messages and then the real one were each looked at once: {per_poll:?}"
        );
    }

    /// The cap bounds what costs a trial inject. A message that carries the answer's kind but does
    /// not decode, or does not cover the request, costs nothing to pass over, so it must not use up
    /// the cap: a run of them ahead of the devices' answer must not push that answer to a later poll.
    #[test]
    fn messages_that_cost_nothing_to_pass_over_do_not_use_up_the_cap() {
        let state = Arc::new(RelayState::new());
        let helper = client(state.clone(), "helper");
        let other_writer = client(state.clone(), "other_writer");
        let device = client(state, "device");
        let req = SignRequest::from_signing_input(&ironwood_input(), &[0xaa, 0xbb]);
        let since = publish_request(&helper, &req).unwrap();

        let undecodable = format!("{{\"kind\":\"{RESPONSE_KIND}\",\"x\":1}}");
        let mut short = response_for(&req);
        short.sigs.clear();
        let uncovering = serde_json::to_string(&short).unwrap();
        for i in 0..(MAX_CANDIDATES_PER_POLL + 4) {
            let m = if i % 2 == 0 {
                &undecodable
            } else {
                &uncovering
            };
            other_writer.post(m).unwrap();
        }
        device
            .post(&serde_json::to_string(&response_for(&req)).unwrap())
            .unwrap();

        let checked = std::cell::Cell::new(0usize);
        let (got, _) = collect_response(&helper, &req, since, |sigs| {
            checked.set(checked.get() + 1);
            sigs.iter().all(|(_, sig)| *sig == [0xabu8; 64])
        })
        .unwrap();
        assert!(
            got.is_some(),
            "one poll reaches the answer behind messages that cost nothing"
        );
        assert_eq!(checked.get(), 1, "only the real answer cost a check");
    }

    /// A check that did not run says nothing about the candidate. The answer it was looking at is
    /// read again on the next poll, not passed over: otherwise one failed start of the signer, at the
    /// moment the devices' answer is read, loses that answer and the send times out.
    #[test]
    fn an_answer_whose_check_did_not_run_is_read_again() {
        let state = Arc::new(RelayState::new());
        let helper = client(state.clone(), "helper");
        let device = client(state, "device");
        let req = SignRequest::from_signing_input(&ironwood_input(), &[0xaa, 0xbb]);
        let mut since = publish_request(&helper, &req).unwrap();
        device
            .post(&serde_json::to_string(&response_for(&req)).unwrap())
            .unwrap();

        let calls = std::cell::Cell::new(0usize);
        let verify = |_: &SpendSigs| {
            calls.set(calls.get() + 1);
            if calls.get() == 1 {
                Verdict::CouldNotRun
            } else {
                Verdict::Valid
            }
        };
        let mut found = None;
        for _ in 0..3 {
            let (got, next) = collect_response(&helper, &req, since, verify).unwrap();
            since = next;
            if got.is_some() {
                found = got;
                break;
            }
        }
        assert!(
            found.is_some(),
            "the answer was read again after a check that did not run"
        );
        assert_eq!(calls.get(), 2);
    }

    /// A candidate whose check never runs is not read forever: after a few polls it is passed over,
    /// so a fault that repeats on one message cannot hold the cursor and hide what follows it.
    #[test]
    fn a_candidate_whose_check_never_runs_is_passed_over_after_a_few_polls() {
        let state = Arc::new(RelayState::new());
        let helper = client(state.clone(), "helper");
        let other_writer = client(state.clone(), "other_writer");
        let device = client(state, "device");
        let req = SignRequest::from_signing_input(&ironwood_input(), &[0xaa, 0xbb]);
        let mut since = publish_request(&helper, &req).unwrap();
        let mut odd = response_for(&req);
        for s in &mut odd.sigs {
            s.sig = "cd".repeat(64);
        }
        other_writer
            .post(&serde_json::to_string(&odd).unwrap())
            .unwrap();
        device
            .post(&serde_json::to_string(&response_for(&req)).unwrap())
            .unwrap();

        let verify = |sigs: &SpendSigs| {
            if sigs.iter().all(|(_, sig)| *sig == [0xabu8; 64]) {
                Verdict::Valid
            } else {
                Verdict::CouldNotRun
            }
        };
        let mut retries = Retries::default();
        let mut found = None;
        for _ in 0..(MAX_RETRIES_PER_CANDIDATE as usize + 2) {
            let (got, next) =
                collect_response_retrying(&helper, &req, since, verify, &mut retries).unwrap();
            since = next;
            if got.is_some() {
                found = got;
                break;
            }
        }
        assert!(
            found.is_some(),
            "the real answer behind a stuck candidate was reached"
        );
    }

    /// How often a candidate whose check did not run is read again is a number somebody chose.
    #[test]
    fn a_candidate_is_read_again_the_chosen_number_of_times() {
        assert_eq!(MAX_RETRIES_PER_CANDIDATE, 3);
    }

    /// The number of candidates one poll looks at is a number somebody chose, and a test says it, so
    /// that neither a larger nor a smaller one goes unnoticed.
    #[test]
    fn one_poll_looks_at_the_chosen_number_of_candidates() {
        assert_eq!(MAX_CANDIDATES_PER_POLL, 16);
        let state = Arc::new(RelayState::new());
        let helper = client(state.clone(), "helper");
        let other_writer = client(state, "other_writer");
        let req = SignRequest::from_signing_input(&ironwood_input(), &[0xaa, 0xbb]);
        let since = publish_request(&helper, &req).unwrap();
        let mut bogus = response_for(&req);
        for s in &mut bogus.sigs {
            s.sig = "cd".repeat(64);
        }
        let junk = serde_json::to_string(&bogus).unwrap();
        for _ in 0..(MAX_CANDIDATES_PER_POLL + 5) {
            other_writer.post(&junk).unwrap();
        }
        let checked = std::cell::Cell::new(0usize);
        let (got, _) = collect_response(&helper, &req, since, |_| {
            checked.set(checked.get() + 1);
            false
        })
        .unwrap();
        assert!(got.is_none());
        assert_eq!(
            checked.get(),
            MAX_CANDIDATES_PER_POLL,
            "the first poll looked at the chosen number"
        );
    }

    /// A message that decodes but does not cover the request exactly is passed over inside the poll,
    /// and the real answer behind it, in the same poll, is still found.
    #[test]
    fn a_message_that_decodes_but_does_not_cover_the_request_is_passed_over() {
        let state = Arc::new(RelayState::new());
        let helper = client(state.clone(), "helper");
        let other_writer = client(state.clone(), "other_writer");
        let device = client(state, "device");
        let req = SignRequest::from_signing_input(&ironwood_input(), &[0xaa, 0xbb]);
        let since = publish_request(&helper, &req).unwrap();

        let mut short = response_for(&req);
        short.sigs.clear();
        other_writer
            .post(&serde_json::to_string(&short).unwrap())
            .unwrap();
        device
            .post(&serde_json::to_string(&response_for(&req)).unwrap())
            .unwrap();

        let real = |sigs: &SpendSigs| sigs.iter().all(|(_, sig)| *sig == [0xabu8; 64]);
        let (got, _) = collect_response(&helper, &req, since, real).unwrap();
        assert!(
            got.is_some(),
            "the devices' answer was behind a message that does not cover the request"
        );
    }

    #[test]
    fn helper_publishes_and_collects_the_devices_signatures() {
        let state = Arc::new(RelayState::new());
        let helper = client(state.clone(), "helper");
        let device = client(state, "device");

        let req = SignRequest::from_signing_input(&ironwood_input(), &[0xaa, 0xbb]);

        // Helper posts the request.
        publish_request(&helper, &req).unwrap();

        // Before the device responds, the helper is still waiting (no response yet).
        let (waiting, since) = collect_response(&helper, &req, 0, |_| true).unwrap();
        assert!(waiting.is_none(), "no signatures until the devices respond");

        // The device reads the request off the relay and posts a (simulated) aggregate response.
        let p = device.poll(0).unwrap();
        let got: SignRequest = serde_json::from_str(
            &p.messages
                .iter()
                .find(|m| m.data.contains(REQUEST_KIND))
                .unwrap()
                .data,
        )
        .unwrap();
        assert_eq!(
            got, req,
            "the device sees exactly what the helper published"
        );
        let resp = response_for(&got); // stand-in aggregate signatures (message-flow test)
        device.post(&serde_json::to_string(&resp).unwrap()).unwrap();

        // The helper collects and assembles the inject-ready pairs.
        let (sigs, _) = collect_response(&helper, &req, since, |_| true).unwrap();
        let sigs = sigs.expect("the devices' response is now present");
        assert_eq!(sigs.len(), 4);
        assert_eq!(sigs[0], (0, [0xabu8; 64]));
    }

    /// #358: the signing room is PERMANENT per vault, so the previous payment's response is still
    /// in it. Polling from 0 finds that one, and it is structurally valid - same real-spend index,
    /// same 64 bytes - so `into_sigs` accepts it and only the cryptography catches it, at inject
    /// time, as `InvalidExternalSignature`. Every send after the first one in a room failed that
    /// way. The cursor `publish_request` returns is the whole fix.
    #[test]
    fn a_previous_payments_response_is_never_mistaken_for_this_ones() {
        let state = Arc::new(RelayState::new());
        let helper = client(state.clone(), "helper");
        let device = client(state, "device");

        // A payment that already completed left its response in the room.
        let old_req = SignRequest::from_signing_input(&ironwood_input(), &[0x11, 0x22]);
        publish_request(&helper, &old_req).unwrap();
        device
            .post(&serde_json::to_string(&response_for(&old_req)).unwrap())
            .unwrap();

        // Now a NEW payment publishes its request into the same room.
        let req = SignRequest::from_signing_input(&ironwood_input(), &[0xaa, 0xbb]);
        let posted = publish_request(&helper, &req).unwrap();

        // Polling from the start hands back the OLD payment's signatures, which is the bug: they
        // decode, they cover every requested index, and nothing here can tell they are wrong.
        let (stale, _) = collect_response(&helper, &req, 0, |_| true).unwrap();
        assert!(
            stale.is_some(),
            "polling from 0 accepts the previous payment's response - this is what broke"
        );

        // Polling strictly after our own request waits for a real answer instead.
        let (waiting, since) = collect_response(&helper, &req, posted, |_| true).unwrap();
        assert!(
            waiting.is_none(),
            "no signatures until THIS payment is signed"
        );

        // And when the devices do answer, it is collected normally.
        device
            .post(&serde_json::to_string(&response_for(&req)).unwrap())
            .unwrap();
        let (sigs, _) = collect_response(&helper, &req, since, |_| true).unwrap();
        assert!(sigs.is_some(), "this payment's own response is collected");
    }

    // #821, #1283. The numbers themselves, so a sealing or a size model that grows or shrinks shows
    // up here as a changed limit rather than quietly moving what a vault may propose. A 2-of-3 signs
    // a 20-line payroll (21 actions with its change) in the first request; a vault of 19 devices or
    // more is held to 20 actions.
    #[test]
    fn the_largest_signable_transaction_per_vault_size() {
        for (devices, max) in [
            (0, 44),
            (1, 21),
            (2, 21),
            (3, 21),
            (5, 21),
            (10, 21),
            (18, 21),
            (19, 20),
            (20, 20),
            (31, 20),
            (32, 20),
        ] {
            assert_eq!(max_signable_actions(devices), max, "{devices} devices");
        }
        // The relay sizes a room from the unsealed cap (`relay-server`, `LARGEST_CEREMONY_BYTES`).
        assert_eq!(max_signable_actions(0), konclave_http::MAX_UNSEALED_ACTIONS);
        // And each answer is the edge: it fits, one more does not.
        for devices in [0, 3, 32] {
            let max = max_signable_actions(devices);
            assert!(sealed_len_at_model(max, devices, RequestVersion::V1, 0) <= RELAY_MAX_DATA);
            assert!(sealed_len_at_model(max + 1, devices, RequestVersion::V1, 0) > RELAY_MAX_DATA);
        }
        // Past the seats the app offers it is still answered, never cached out of bounds.
        assert!(max_signable_actions(64) <= 20);
    }

    /// The length of each paid address is counted: nothing up to the covered length, one byte for each
    /// character past it, summed over the lines, down to a cap of zero.
    #[test]
    fn the_cap_counts_the_length_of_each_address() {
        let of = |chars: usize| "u".repeat(chars);
        let covered = of(PCZT_ADDRESS_CHARS);
        let ordinary = vec![covered.as_str(); 20];
        assert_eq!(address_bytes_over_model(ordinary.iter().copied()), 0);
        for devices in [0, 1, 3, 19, 32] {
            assert_eq!(
                max_signable_actions_paying(devices, ordinary.iter().copied()),
                max_signable_actions(devices)
            );
        }
        // The covered length by number, not by the constant: a smaller one would charge ordinary
        // addresses and lower the cap, a larger one would let long addresses through uncounted.
        assert_eq!(
            address_bytes_over_model([of(213).as_str(), of(214).as_str()]),
            1
        );
        assert_eq!(
            max_signable_actions_paying(18, [of(213).as_str(); 20]),
            21,
            "a 20-line payroll to ordinary addresses, at the last device count that allows 21"
        );
        let one_more = of(PCZT_ADDRESS_CHARS + 1);
        assert_eq!(
            address_bytes_over_model([one_more.as_str(), "short", one_more.as_str()]),
            2
        );
        let long = of(PCZT_ADDRESS_CHARS + PCZT_BYTES_PER_ACTION);
        let three = max_signable_actions_paying(3, [long.as_str(); 3]);
        assert!(three < max_signable_actions(3) && three + 4 >= max_signable_actions(3));
        assert_eq!(max_signable_actions_paying(3, [of(40_227).as_str()]), 0);
    }

    // #821. The second request carries more than the first for every vault size, and each answer is
    // its edge. The numbers are asked of the function, never pinned: for the model as it stands
    // (#1283) they run from 69 actions at one device to 65 at 31 and 32.
    #[test]
    fn the_second_request_carries_more_and_each_cap_is_its_edge() {
        let seats = crate::helper::MAX_SEATS as usize;
        assert_eq!(
            max_signable_actions_in(0, RequestVersion::V2),
            0,
            "never unsealed"
        );
        let over = konclave_seal::sign_request::MAX_BOXES + 1;
        assert_eq!(max_signable_actions_in(over, RequestVersion::V2), 0);
        for devices in 1..=seats {
            let max = max_signable_actions_in(devices, RequestVersion::V2);
            assert!(
                max > max_signable_actions_in(devices, RequestVersion::V1),
                "{devices}"
            );
            assert!(sealed_len_at_model(max, devices, RequestVersion::V2, 0) <= RELAY_MAX_DATA);
            assert!(sealed_len_at_model(max + 1, devices, RequestVersion::V2, 0) > RELAY_MAX_DATA);
        }
    }

    // Through the path a send takes, not the model's arithmetic: a PCZT of the largest accepted size,
    // sealed in the second version to 32 real device keys, fits the relay and every device opens the
    // same request. The PCZT is random bytes, so nothing about its content helps it compress.
    #[test]
    fn the_largest_second_request_fits_the_relay_and_every_device_opens_it() {
        for seats in [1, 2, crate::helper::MAX_SEATS as usize] {
            the_largest_second_request_fits_for(seats);
        }
    }

    fn the_largest_second_request_fits_for(seats: usize) {
        let keys: Vec<konclave_seal::DeviceKey> = (0..seats)
            .map(|_| konclave_seal::DeviceKey::generate())
            .collect();
        let pubs: Vec<String> = keys.iter().map(|k| hexenc(&k.public_bytes())).collect();
        let max = max_signable_actions_in(seats, RequestVersion::V2);
        let pczt: Vec<u8> = (0..PCZT_FIXED_BYTES + PCZT_BYTES_PER_ACTION * max)
            .map(|_| rand::random::<u8>())
            .collect();
        let req = SignRequest::from_signing_input(&ironwood_input(), &pczt);
        let wire = seal_request_wire_in(&req, &pubs, RequestVersion::V2).unwrap();
        assert!(wire.len() <= RELAY_MAX_DATA, "{} bytes", wire.len());
        assert!(!wire.contains(&req.pczt_hex) && !wire.contains(&req.sighash));
        for key in [&keys[0], &keys[seats - 1]] {
            let opened = konclave_seal::sign_request::read(key, &wire).unwrap();
            assert!(opened.sealed, "the second request is always sealed");
            assert_eq!(opened.pczt, pczt);
            assert_eq!(hexenc(&opened.sighash), req.sighash);
            assert_eq!(
                opened.content, None,
                "no content hash until it is bound (#567)"
            );
        }
        // A device the request was not sealed to opens nothing.
        let outsider = konclave_seal::DeviceKey::generate();
        assert!(konclave_seal::sign_request::read(&outsider, &wire).is_err());
    }

    // Each way the coordinator writes a request emits a `kind` the registry reads as the version
    // that way is meant to produce, taken from a wire the real writer made (#642).
    #[test]
    fn every_request_writer_emits_a_kind_the_registry_reads_as_its_version() {
        use konclave_seal::formats::{parse_kind, spec, Family, Kind};
        let pub1 = hexenc(&konclave_seal::DeviceKey::generate().public_bytes());
        let req = SignRequest::from_signing_input(&ironwood_input(), &[1, 2, 3]);
        let kind_of = |wire: String| {
            let j: serde_json::Value = serde_json::from_str(&wire).unwrap();
            parse_kind(j["kind"].as_str().unwrap())
        };
        let known = |version| Kind::Known {
            family: Family::SignRequest,
            version,
        };
        let plain = seal_request_wire_in(&req, &[], RequestVersion::V1).unwrap();
        let v1 =
            seal_request_wire_in(&req, std::slice::from_ref(&pub1), RequestVersion::V1).unwrap();
        let v2 = seal_request_wire_in(&req, &[pub1], RequestVersion::V2).unwrap();
        assert_eq!(kind_of(plain), known(0));
        assert_eq!(kind_of(v1), known(1));
        assert_eq!(kind_of(v2), known(2));
        assert_eq!(spec(Family::SignRequest).produced, &[0, 1, 2]);
    }

    #[test]
    fn a_second_request_never_goes_out_unsealed() {
        let req = SignRequest::from_signing_input(&ironwood_input(), &[1, 2, 3]);
        assert!(seal_request_wire_in(&req, &[], RequestVersion::V2).is_err());
    }

    fn readers(declared: &[Option<u16>], threshold: u16) -> RequestReaders {
        RequestReaders {
            declared: declared.to_vec(),
            threshold,
        }
    }

    // The second request only for a payment the first cannot carry, or a content-bound one, and only
    // if a quorum's devices read it. Until the devices' reports are authenticated, "every device reads
    // it" does not move a payment the first carries (design Q2', amended 2026-12-06).
    #[test]
    fn the_version_follows_what_the_devices_read() {
        use RequestVersion::{V1, V2};
        let d = 3;
        let v1 = max_signable_actions_in(d, V1);
        let v2 = max_signable_actions_in(d, V2);
        let all = readers(&[Some(2), Some(2), Some(2)], 2);
        let quorum = readers(&[Some(2), Some(3), None], 2);
        let below = readers(&[Some(2), Some(1), None], 2);
        let none = RequestReaders::default();

        assert_eq!(all.version_for(1, d, false), Some(V1));
        assert_eq!(all.version_for(v1, d, false), Some(V1));
        assert_eq!(all.version_for(v1 + 1, d, false), Some(V2));
        assert_eq!(all.version_for(v2, d, false), Some(V2));
        assert_eq!(all.version_for(v2 + 1, d, false), None);
        assert_eq!(all.cap(d, false), v2);

        assert_eq!(
            quorum.version_for(v1, d, false),
            Some(V1),
            "lagging device still reads it"
        );
        assert_eq!(quorum.version_for(v1 + 1, d, false), Some(V2));
        assert_eq!(quorum.version_for(v1, d, true), Some(V2), "content-bound");
        assert_eq!(quorum.cap(d, false), v2);
        assert_eq!(quorum.cap(d, true), v2);

        assert_eq!(below.version_for(v1, d, false), Some(V1));
        assert_eq!(below.version_for(v1 + 1, d, false), None);
        assert_eq!(
            below.version_for(1, d, true),
            None,
            "content-bound needs the second"
        );
        assert_eq!(below.cap(d, false), v1);
        assert_eq!(
            below.cap(d, true),
            0,
            "content-bound and nothing to carry it"
        );

        assert_eq!(none.version_for(v1, d, false), Some(V1));
        assert_eq!(none.version_for(1, d, true), None);
        assert_eq!(none.cap(d, false), v1);

        // No devices: the plaintext first request only, whatever the records say.
        assert_eq!(all.version_for(1, 0, false), Some(V1));
        assert_eq!(all.cap(0, false), max_signable_actions_in(0, V1));
        // A threshold of 0 still needs one device to read it.
        assert_eq!(readers(&[None], 0).version_for(v1 + 1, 1, false), None);
    }

    // A report is not authenticated: whoever can register for a seat can claim its device reads the
    // second request. A member who claims it for every seat must not move a payment the first carries
    // onto the second, which today's devices do not read: every payment would stall.
    #[test]
    fn a_forged_report_on_every_seat_leaves_a_first_sized_payment_on_the_first() {
        use RequestVersion::V1;
        let comms = ["aa", "bb", "cc"].map(String::from);
        let records: Vec<_> = (0u16..3)
            .map(|i| record(&comms[i as usize], i + 1, Some(2)))
            .collect();
        let forged = RequestReaders::for_recipients(&records, &comms, 2);
        for d in [1, 3, crate::helper::MAX_SEATS as usize] {
            for actions in [1, max_signable_actions_in(d, V1)] {
                assert_eq!(
                    forged.version_for(actions, d, false),
                    Some(V1),
                    "{d} devices"
                );
            }
        }
    }

    // A transaction whose actions cannot be counted goes out in the first, which its size check then
    // judges; a content-bound one never does, whatever the devices say they read.
    #[test]
    fn an_uncounted_transaction_goes_out_in_the_first_unless_it_is_content_bound() {
        let all = RequestReaders {
            declared: vec![Some(2); 3],
            threshold: 2,
        };
        let none = RequestReaders {
            declared: vec![None; 3],
            threshold: 2,
        };
        for r in [&all, &none] {
            assert_eq!(r.version_for_uncounted(false), Some(RequestVersion::V1));
            assert_eq!(r.version_for_uncounted(true), None);
        }
    }

    fn record(comms: &str, seat: u16, reads: Option<u16>) -> crate::helper::DeviceRecord {
        crate::helper::DeviceRecord {
            comms: comms.to_string(),
            seat: Some(seat),
            write: None,
            fee_from: None,
            reads_sign_request: reads,
        }
    }

    // The readers are the request's recipients, not the registry. An older 2-of-3 vault with two seats
    // registered goes out unsealed, so no device reads the second request whatever the two declare.
    #[test]
    fn only_the_devices_a_request_is_sealed_to_are_counted() {
        use RequestVersion::{V1, V2};
        let (a, b, c) = ("aa".repeat(32), "bb".repeat(32), "cc".repeat(32));
        let records = [record(&a, 1, Some(2)), record(&b, 2, Some(2))];
        let unsealed = RequestReaders::for_recipients(&records, &[], 2);
        assert_eq!(unsealed.cap(3, false), max_signable_actions_in(3, V1));
        assert_eq!(unsealed.version_for(1, 0, true), None);

        // A key named twice is one device, not two toward the quorum.
        let twice = RequestReaders::for_recipients(&records, &[a.clone(), a.to_uppercase()], 2);
        assert_eq!(twice.declared, vec![Some(2)]);
        let v1 = max_signable_actions_in(2, V1);
        assert_eq!(
            twice.version_for(v1 + 1, 2, false),
            None,
            "one device toward a quorum of two"
        );
        let quorum = RequestReaders::for_recipients(
            &[record(&a, 1, Some(2)), record(&c, 3, None)],
            &[a.clone(), a.clone(), c.clone()],
            2,
        );
        assert_eq!(
            quorum.version_for(v1 + 1, 2, false),
            None,
            "one reader is not two"
        );
        let two = RequestReaders::for_recipients(&records, &[a.clone(), b.clone()], 2);
        assert_eq!(two.version_for(v1 + 1, 2, false), Some(V2));

        // A key on two records reads only what both declare; a record nobody is sealed to is not read.
        let shared = [
            record(&a, 1, Some(2)),
            record(&a, 2, Some(1)),
            record(&b, 3, Some(2)),
        ];
        let r = RequestReaders::for_recipients(&shared, std::slice::from_ref(&a), 1);
        assert_eq!(r.declared, vec![Some(1)]);
        let r =
            RequestReaders::for_recipients(&[record(&a, 1, Some(2)), record(&a, 2, None)], &[a], 1);
        assert_eq!(r.declared, vec![None]);
    }

    #[test]
    fn the_size_model_bounds_every_vector_in_the_repo() {
        let vectors: [(&str, &[u8]); 5] = [
            (
                "ironwood_single_spend",
                include_bytes!(
                    "../../konclave-wasm/tests/vectors/ironwood_single_spend.proven.pczt"
                ),
            ),
            (
                "ironwood_dummy_sk_spend",
                include_bytes!(
                    "../../konclave-wasm/tests/vectors/ironwood_dummy_sk_spend.proven.pczt"
                ),
            ),
            (
                "orchard_v5_two_spend",
                include_bytes!(
                    "../../konclave-wasm/tests/vectors/orchard_v5_two_spend.proven.pczt"
                ),
            ),
            (
                "orchard_v5_single_spend",
                include_bytes!(
                    "../../konclave-wasm/tests/vectors/orchard_v5_single_spend.proven.pczt"
                ),
            ),
            (
                "nu7_testnet",
                include_bytes!("../../konclave-wasm/tests/vectors/nu7_testnet.proven.pczt"),
            ),
        ];
        for (name, v) in vectors {
            let published = crate::pczt::published_copy(v).unwrap().len();
            let actions = crate::pczt::action_count_of(v).unwrap();
            let model = PCZT_FIXED_BYTES + PCZT_BYTES_PER_ACTION * actions;
            assert!(published <= model, "{name}: {published} > {model}");
        }
    }

    #[test]
    fn a_too_large_refusal_survives_the_trip_through_a_tool_error() {
        for t in [
            TooLarge {
                actions: 7,
                max: 5,
                payroll: true,
            },
            TooLarge {
                actions: 12,
                max: 5,
                payroll: false,
            },
        ] {
            assert_eq!(TooLarge::of(&t.into_error()), Some(t));
        }
        // Anything else is not one, including an engine error that happens to mention the word.
        assert_eq!(TooLarge::of(&ToolError::parse("relay", "too-large")), None);
        assert_eq!(TooLarge::of(&ToolError::parse("too-large:x:7:5", "")), None);
        assert_eq!(
            TooLarge::of(&ToolError::parse("too-large:payment:7", "")),
            None
        );
        assert_eq!(
            TooLarge::of(&ToolError::parse("too-large:payment:7:5:9", "")),
            None
        );
    }
}
