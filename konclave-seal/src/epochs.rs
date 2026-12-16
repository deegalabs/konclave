//! The network-upgrade rules, in ONE place (#638).
//!
//! Which consensus branch a transaction is valid under, up to which height it can still be mined, and
//! where the chain's height is estimated from a clock, were three rules written twice: the device
//! (konclave-wasm) and the coordinator (orchestrator) each carried their own copy of a ten-block
//! margin, and the device picked its epoch from the clock. This module has no dependencies and no
//! feature gate, so every crate that needs the rule reads the same code: the device's gate, the
//! coordinator's send record and its build hold, and the signer. The two sides differ only in the
//! height they feed in (the device its clock's window, the coordinator the chain tip).
//!
//! The mainnet table has three rows, NU6.3, NU7 and NU8 (NU8 at its ZIP 280 height). A row is added the day an upgrade's activation height is decided; a branch with no
//! later row has no cap, and its rule reduces to what the device and the coordinator did before (`expiry + REORG_MARGIN`).
//!
//! Test tables (with a later row) are defined by the tests that need them, never here.

/// Blocks added to the last height a transaction can be mined at before it is called dead, so a
/// short reorg cannot return it to a mempool after the vault has been told it is gone. The ONE copy:
/// the device's `still_counted` and the coordinator's `settle` both read this.
pub const REORG_MARGIN: u32 = 10;

/// Blocks the coordinator allows a wallet's SCAN to be behind its tip before it believes a
/// transaction that is not listed as mined is dead because of an upgrade. The wallet reports the tip
/// it knows, not the height it scanned, so this is a scan margin and not a reorg one; it is used only
/// until the engine exposes a scanned height.
pub const SCAN_MARGIN: u32 = 100;

/// The consensus branch of NU6.3, the upgrade every record written before the branch was kept was
/// signed under (the device's signed record and the coordinator's send record both read an absent
/// branch as this one).
pub const NU6_3: u32 = 0x37a5_165b;

/// Whether a transaction whose last mineable height is `last` is still within the reorg margin as of
/// `height`. THE one expression of the margin: the device's window floor and the coordinator's
/// chain tip both go through here.
pub fn within_margin(last: u32, height: impl Into<u64>) -> bool {
    u64::from(last) + u64::from(REORG_MARGIN) >= height.into()
}

/// ZIP 318: a pool crossing expires at the same height for every wallet in a modulus period, so that
/// nothing singles it out. The modulus is given in REFERENCE blocks of 75 s (the expiry is two moduli
/// past the last boundary) and is scaled by how many blocks of the row's spacing make one reference
/// block (3 at 25 s), which is what
/// `zcash_protocol` 0.11.0 does (zip318.rs:195-211): 34,560 blocks before NU7, 103,680 from it. The
/// device read the 75 s numbers for ever; this is the ONE place that scales them.
pub const ZIP318_MODULUS: u32 = 34_560;
/// The spacing, in seconds, the modulus above is written in.
const REFERENCE_SPACING_S: i64 = 75;

/// One network upgrade, from `activation_height` until the next row's.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Epoch {
    pub activation_height: u32,
    pub branch_id: u32,
    pub tx_version: u32,
    pub version_group_id: u32,
    /// The target spacing between blocks, in seconds.
    pub spacing_s: i64,
    /// Blocks past the target height at which an ordinary transaction built under this row expires.
    pub expiry_delta: u32,
}

/// A MEASURED block time: the last one known when the build was cut. The device's clock is turned
/// into a height from here.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Anchor {
    pub height: u32,
    pub unix: i64,
    /// The consensus branch that block was MEASURED on: the branch id in the header of a v5/v6
    /// transaction in it (its coinbase), read from the chain when the anchor is cut, never copied from
    /// the table's row. What lets the table say an upgrade happened (`Table::anchor_agrees`), which
    /// catches a wrong value but not a copied one: whoever moves the anchor reads it from the block.
    pub branch_id: u32,
}

/// A network's rows, sorted by height, and its anchor.
#[derive(Clone, Copy, Debug)]
pub struct Table {
    pub epochs: &'static [Epoch],
    /// The fee eras. Deliberately NOT rows of `epochs`: a fee change does not change the consensus
    /// branch, and every reader of `epochs` takes a new row for an upgrade (D1).
    pub fees: &'static [FeeEra],
    pub anchor: Anchor,
    /// The latest activation height this build has SEEN on chain: the anchor, a block measured on that
    /// upgrade's branch, is at or past it (`anchor_agrees`). A later row is scheduled, not seen: it still drives what refuses (the build
    /// hold, the branch check, the header check), but it never ends an earlier transaction's life
    /// (`minable_until`, `capped_by_next`), because whether it activated is not known to this build,
    /// and calling a transaction dead on a schedule would let a second one be signed while the first
    /// can still be mined. Moving it past a row takes an anchor block measured on that row's branch.
    pub seen_through: u32,
}

/// ZIP 317's grace actions: the fee is never below this many marginal fees.
pub const GRACE_ACTIONS: u64 = 2;

/// ZIP 317's conventional fee: `marginal * max(GRACE_ACTIONS, logical_actions)`. `None` on overflow,
/// which no honest transaction reaches.
pub fn conventional_fee(marginal: u64, logical_actions: u64) -> Option<u64> {
    let actions = if logical_actions > GRACE_ACTIONS {
        logical_actions
    } else {
        GRACE_ACTIONS
    };
    marginal.checked_mul(actions)
}

/// The fewest actions a payment is ESTIMATED at before the wallet picks its notes: two, what a
/// single payment from one note pays (the payment and the change, #918). Measured on mainnet from
/// the transactions' sizes (each action adds 3,156 bytes): `8fd40a06` (block 3,559,748, 10,000 at
/// 5,000) and `7ac245ad` (block 3,590,637, 2,000 at 1,000) have two actions; `b232f20c` (block
/// 3,543,421) and the two-line payroll `3d60747c` (block 3,544,485) have three. A payment that
/// spends more notes can need more and then is underestimated: in the Orchard pool each spend and
/// the change take an action of their own, in Ironwood a spend shares an action with an output, so
/// there two notes still fit two actions and three do not (`spends::check_action_bound`,
/// `tests/action_bound.rs`). Only the wallet knows its note selection.
/// One figure for the payment screen, the proposal and the signing panel (#847, #692). It is an
/// estimate, not the shape a device accepts: that is `spends::check_action_bound`, from what the
/// transaction's spends and outputs need.
pub const ESTIMATE_MIN_ACTIONS: u64 = 2;

/// The actions a payment to `destinations` is estimated at: one spend, the destinations and change,
/// never fewer than `ESTIMATE_MIN_ACTIONS`. An estimate, and always will be: only the wallet knows
/// its note selection (#206, #293). What a device signs is judged by `fee_accepted`, not by this.
pub fn estimated_actions(destinations: u64) -> u64 {
    let n = destinations.max(1).saturating_add(1);
    if n > ESTIMATE_MIN_ACTIONS {
        n
    } else {
        ESTIMATE_MIN_ACTIONS
    }
}

/// Whether `fee` is exactly the conventional fee of `logical_actions` at one of `accepted`. The one
/// comparison: `Table::fee_accepted` and the device's `check_fee` both go through here.
pub fn fee_in(fee: u64, logical_actions: u64, accepted: &[u64]) -> bool {
    marginal_paid(fee, logical_actions, accepted).is_some()
}

/// The marginal fee `fee` is the conventional fee of for `logical_actions`: the rate of `accepted`
/// that `fee_in` matched. The fee a transaction pays at two different rates differs for any
/// non-zero action count, so there is at most one. The bound on what a spend must carry to be
/// counted is read from it (`spends::check_action_bound`).
pub fn marginal_paid(fee: u64, logical_actions: u64, accepted: &[u64]) -> Option<u64> {
    accepted
        .iter()
        .copied()
        .find(|m| conventional_fee(*m, logical_actions) == Some(fee))
}

/// The shape every fee table must have, checked at compile time for the production table: at least
/// one era, the first from height 0, heights strictly increasing, and each era accepting a non-zero
/// rate set that contains what it builds.
pub const fn fees_are_valid(fees: &[FeeEra]) -> bool {
    if fees.is_empty() || fees[0].from_height != 0 {
        return false;
    }
    let mut i = 0;
    while i < fees.len() {
        let e = &fees[i];
        if i > 0 && e.from_height <= fees[i - 1].from_height {
            return false;
        }
        if e.builds == 0 || e.accepts.is_empty() {
            return false;
        }
        let mut found = false;
        let mut j = 0;
        while j < e.accepts.len() {
            if e.accepts[j] == 0 {
                return false;
            }
            if e.accepts[j] == e.builds {
                found = true;
            }
            j += 1;
        }
        if !found {
            return false;
        }
        i += 1;
    }
    true
}

/// A span of heights with one marginal fee rule (ZIP 2009 moves it from 5,000 to 1,000).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FeeEra {
    pub from_height: u32,
    /// What a builder targeting this era pays per logical action.
    pub builds: u64,
    /// What a device accepts per logical action while the clock may be in this era.
    pub accepts: &'static [u64],
}

/// The consensus branch of NU7 (ZIP 259), carried by `zcash_protocol` 0.11.0 as `BranchId::Nu7`. The
/// id proposed earlier (0x77190AD8) is retired.
pub const NU7: u32 = 0x7719_0ad9;

/// The consensus branch of NU8 (ZIP 280): a row of MAINNET at the height ZIP 280 sets
/// (3,685,000). The pinned `zcash_protocol` (the 0.11.0 line at librustzcash 39f34953, the NU8
/// backport) knows NU8 at that height, so the engine builds for NU8 past it; the coordinator's build
/// hold pauses payments just before it, and its branch check refuses a build that is still NU7 after it
/// (an engine that was not updated). The device refuses an NU7 header once its clock puts the chain
/// past the height with its slack (about 11 hours after the block at 25 s). The row is scheduled, not
/// seen (`Table::seen_through`): it ends no earlier NU7 transaction's life, so an earlier attempt counts
/// to its own expiry until a build anchored past NU8 says it activated.
/// orchestrator/tests/chain_crates_drift.rs checks this row against the crates like every other.
pub const NU8: u32 = 0x42e1_3092;

/// Mainnet. NU6.3 activated at block 3,428,143. NU7 (#638) activated at block 3,543,405
/// (`zcash_protocol` 0.11.0, consensus.rs:567; Zebra 7.0.0), whose header time is 1793932442
/// (2026-11-06 02:34:02 UTC, read from three lightwalletd servers and an explorer): the anchor, so a
/// clock is turned into a height from a block at the spacing that runs now, and the slack counts
/// from the upgrade instead of from July. A clock before that time confirms no window. NU7 keeps
/// the v6 transaction format and group id; its blocks come every 25 s (ZIP 218), so an ordinary
/// transaction expires 120 blocks past its target (`NU7_DEFAULT_TX_EXPIRY_DELTA` = 3 x 40,
/// `zcash_primitives` 0.31.0).
pub const MAINNET: Table = Table {
    epochs: &[
        Epoch {
            activation_height: 3_428_143,
            branch_id: NU6_3,
            tx_version: 6,
            version_group_id: 0xD884_B698,
            spacing_s: 75,
            expiry_delta: 40,
        },
        Epoch {
            activation_height: 3_543_405,
            branch_id: NU7,
            tx_version: 6,
            version_group_id: 0xD884_B698,
            spacing_s: 25,
            expiry_delta: 120,
        },
        // NU8 (ZIP 280, branch 0x42E13092), at the height ZIP 280 sets; the crates carry it since
        // v0.27.2 (the NU8 backport, see `NU8`), and this row is what pauses payments in the blocks
        // just before the upgrade. The
        // format is v6 with the same group id (ZIP 280: v5 and v6 stay valid; `TxVersion::suggested_for_branch`
        // gives v6, ZIP 248 says use the oldest valid one), blocks stay 25 s, and the ordinary expiry is
        // `default_tx_expiry_delta(Nu8)` = `NU7_DEFAULT_TX_EXPIRY_DELTA` = 120 (librustzcash's NU8 line).
        Epoch {
            activation_height: 3_685_000,
            branch_id: NU8,
            tx_version: 6,
            version_group_id: 0xD884_B698,
            spacing_s: 25,
            expiry_delta: 120,
        },
    ],
    fees: &[
        FeeEra {
            from_height: 0,
            builds: 5_000,
            accepts: &[5_000],
        },
        // ZIP 2009 (Proposed, SHOULD): 1,000 from this height. 5,000 stays accepted afterwards, so a
        // device takes a payment from a builder that has not switched (it is still a valid fee).
        FeeEra {
            from_height: 3_590_000,
            builds: 1_000,
            accepts: &[5_000, 1_000],
        },
    ],
    anchor: Anchor {
        height: 3_543_405,
        unix: 1_793_932_442,
        branch_id: NU7,
    },
    // NU7, the anchor's own block. NU8 is scheduled, not seen.
    seen_through: 3_543_405,
};

const _: () = assert!(
    MAINNET.anchor_agrees(),
    "an upgrade is seen only through an anchor block measured on its branch"
);

const _: () = assert!(
    fees_are_valid(MAINNET.fees),
    "the mainnet fee table is malformed"
);

/// The marginal fee of the era before ZIP 2009: what every builder paid until the switch, and what a
/// builder pays whenever the ZIP 2009 rule is not in force. Read from the table, never written twice.
pub const LEGACY_MARGINAL_FEE: u64 = MAINNET.fees[0].builds;

/// The height the mainnet table starts the ZIP 2009 era at: the floor no seat's report can lower.
pub const ZIP2009_FROM: u32 = MAINNET.fees[MAINNET.fees.len() - 1].from_height;

/// Whether every era of `fees` still accepts `marginal`, so a builder that pays it is never refused by
/// a device, whatever the era its target falls in.
pub const fn every_era_accepts(fees: &[FeeEra], marginal: u64) -> bool {
    let mut i = 0;
    while i < fees.len() {
        let mut found = false;
        let mut j = 0;
        while j < fees[i].accepts.len() {
            if fees[i].accepts[j] == marginal {
                found = true;
            }
            j += 1;
        }
        if !found {
            return false;
        }
        i += 1;
    }
    true
}

// What a builder pays without permission is the legacy fee, and that holds only while every era accepts
// it: the day a table drops it from an era, the build that never asked for anything is refused by every
// device. Compile-time, like the table's shape.
const _: () = assert!(
    every_era_accepts(MAINNET.fees, LEGACY_MARGINAL_FEE),
    "an era of the mainnet fee table no longer accepts the legacy marginal fee"
);

/// THE one predicate for whether the ZIP 2009 fee is in force for a build: the vault `permitted` it
/// (every seat accepts it and the operator's switch is open), the network is mainnet (the table is
/// mainnet's), `from` is known (the height the permission holds from), and the build's `target` has
/// reached it. The signer decides its marginal with it and the coordinator's guard decides what its own
/// build may pay with it, so the two cannot disagree about when the permission applies.
pub fn zip2009_in_force(mainnet: bool, target: u32, permitted: bool, from: Option<u32>) -> bool {
    permitted && mainnet && from.is_some_and(|f| target >= f)
}

/// THE builder's fee rule: the marginal fee per logical action for a transaction targeting
/// `target_height`. The ZIP 2009 era of [`MAINNET`] applies only when `in_force` (see
/// [`zip2009_in_force`]) AND the target is inside the era; otherwise it is [`LEGACY_MARGINAL_FEE`]. It is a
/// PERMISSION, not a marginal fee passed around: the builder cannot be told a number, only whether it
/// may use the era's, so a wrong caller cannot name a fee the table does not hold.
pub fn fee_rule_for(target_height: u32, in_force: bool) -> u64 {
    if in_force {
        MAINNET.builder_marginal_fee(target_height)
    } else {
        LEGACY_MARGINAL_FEE
    }
}

/// The window of heights a device's clock allows, as `height_bounds` gives it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HeightBounds {
    pub lo: u32,
    pub est: u32,
    /// The highest height an ordinary transaction built now may expire at: `top` plus the largest
    /// expiry delta of the rows the window meets.
    pub hi: u32,
    /// The highest height the clock allows a payment to be BUILT at (`hi` without the delta).
    pub top: u32,
}

/// The earliest creation time [`Table::floor_ceiling`] reads: 2022-05-31 00:00:00 UTC, the day NU5
/// activated Orchard on mainnet (block 1,687,104). No vault predates it, so a time before it (a
/// record stamped 0, or a damaged one) has no ceiling to give.
pub const FLOOR_EPOCH_UNIX: i64 = 1_653_955_200;

/// The NU5 activation height on mainnet, where Orchard begins. No vault has a note below it, so a
/// ceiling that would land below it bounds nothing ([`Table::floor_ceiling`] gives `None`).
const NU5_HEIGHT: u32 = 1_687_104;

/// The fixed part of the margin a creation time is moved back by before it becomes a ceiling, in
/// seconds: two days, so a device clock set up to a day ahead, plus any time-zone error, still
/// lands below the real height (the lowest tolerance over every block measured since the NU7
/// anchor is 47.9 h).
const CEILING_MARGIN_S: i64 = 48 * 3_600;

/// The growing part of the same margin: one second per this many since the anchor (1%), so a
/// sustained drift of the chain from its nominal spacing below 1% does not lift the ceiling above
/// the real height. The same rate as [`SLACK_GROWTH`] uses for the window, kept apart on purpose:
/// this margin starts two days wide because a ceiling that lands too high hides notes, while a
/// window that is too wide only accepts more.
const CEILING_DRIFT: i64 = 100;

/// The margin, in blocks at the anchor's spacing, a clock's estimate is widened by: this many, plus
/// one per [`SLACK_GROWTH`] blocks since the anchor (the chain drifts from its nominal spacing).
const SLACK_BLOCKS: u32 = 144;
const SLACK_GROWTH: u32 = 100;

impl Table {
    /// The row that holds `height`: the last one activated at or below it. A height below the first
    /// row reads as the first row (the table does not model what came before it).
    pub fn epoch_of(&self, height: u32) -> &'static Epoch {
        self.epochs
            .iter()
            .rfind(|e| e.activation_height <= height)
            .unwrap_or(&self.epochs[0])
    }

    /// The row for a consensus branch, if the table knows it.
    pub fn epoch_by_branch(&self, branch_id: u32) -> Option<&'static Epoch> {
        self.epochs.iter().find(|e| e.branch_id == branch_id)
    }

    /// The height at which the row AFTER `branch_id`'s activates: the first height a transaction of
    /// this branch can no longer be mined at. None for the latest row, and for an unknown branch.
    pub fn next_activation_after(&self, branch_id: u32) -> Option<u32> {
        let i = self.epochs.iter().position(|e| e.branch_id == branch_id)?;
        self.epochs.get(i + 1).map(|e| e.activation_height)
    }

    /// Whether the table's anchor backs what it says it has seen: the anchor block's measured branch is
    /// the branch of the row the table puts that height in, and `seen_through` is no later than that
    /// row's activation (nor the anchor). If an upgrade is postponed past its row's height and a build
    /// re-anchors on a real block past that height, the block's branch is the old one and this fails,
    /// so a scheduled row cannot become a seen one on a block that did not run it.
    pub const fn anchor_agrees(&self) -> bool {
        let mut i = 0;
        let mut row: Option<&Epoch> = None;
        while i < self.epochs.len() {
            if self.epochs[i].activation_height <= self.anchor.height {
                row = Some(&self.epochs[i]);
            }
            i += 1;
        }
        match row {
            Some(r) => {
                r.branch_id == self.anchor.branch_id
                    && self.seen_through <= r.activation_height
                    && self.seen_through <= self.anchor.height
            }
            None => false,
        }
    }

    /// The height at which the row after `branch_id`'s activates, if this build has seen it activate
    /// (`seen_through`): the only upgrade that may end a transaction's life.
    fn next_seen_activation_after(&self, branch_id: u32) -> Option<u32> {
        self.next_activation_after(branch_id)
            .filter(|a| *a <= self.seen_through)
    }

    /// The last height at which a transaction of `branch_id` expiring at `expiry` can be in a block:
    /// its expiry (`0` = none, ZIP 203) or the block before the next upgrade this build has seen
    /// activate, whichever is first.
    /// None for a branch the table does not know: callers treat that as "cannot judge".
    pub fn minable_until(&self, branch_id: u32, expiry: u32) -> Option<u32> {
        self.epoch_by_branch(branch_id)?;
        let cap = self
            .next_seen_activation_after(branch_id)
            .map_or(u32::MAX, |a| a.saturating_sub(1));
        Some(if expiry == 0 { cap } else { expiry.min(cap) })
    }

    /// Whether a later upgrade, and not the transaction's own expiry, ends its life: one this build has
    /// seen activate follows the branch's row and the transaction (no expiry counts as one) outlives
    /// the block before it.
    pub fn capped_by_next(&self, branch_id: u32, expiry: u32) -> bool {
        self.next_seen_activation_after(branch_id)
            .is_some_and(|next| expiry == 0 || expiry >= next)
    }

    /// Whether the transaction may still be mined as of `height`: [`REORG_MARGIN`] past the last height
    /// it can be in a block. A branch the table does not know cannot be judged dead, so it counts.
    /// The device feeds its window's floor in, the coordinator the chain tip.
    pub fn can_still_be_mined(&self, branch_id: u32, expiry: u32, height: u32) -> bool {
        match self.minable_until(branch_id, expiry) {
            Some(last) => within_margin(last, height),
            None => true,
        }
    }

    /// The row the anchor lies in.
    fn anchor_epoch(&self) -> &'static Epoch {
        self.epoch_of(self.anchor.height)
    }

    /// What a builder targeting `target_height` pays per logical action. A validated table starts at
    /// height 0 (`fees_are_valid`), so some era always applies.
    pub fn builder_marginal_fee(&self, target_height: u32) -> u64 {
        self.fee_era_at(target_height).builds
    }

    /// The fee era that holds `height`: the last one that starts at or below it. The ONE lookup, read
    /// by the builder's rule and by the guard's set.
    pub fn fee_era_at(&self, height: u32) -> &'static FeeEra {
        self.fees
            .iter()
            .rfind(|e| e.from_height <= height)
            .unwrap_or(&self.fees[0])
    }

    /// The marginal fees a device accepts at `now_unix`: the union of `accepts` over the eras the
    /// clock window `[lo, top]` meets. Empty when the clock is before the anchor.
    pub fn accepted_marginal_fees(&self, now_unix: i64) -> Vec<u64> {
        let b = self.height_bounds(now_unix);
        if b.lo > b.top {
            return vec![];
        }
        let mut out: Vec<u64> = vec![];
        for (i, e) in self.fees.iter().enumerate() {
            let end = self
                .fees
                .get(i + 1)
                .map_or(u32::MAX, |n| n.from_height.saturating_sub(1));
            if e.from_height <= b.top && end >= b.lo {
                for a in e.accepts {
                    if !out.contains(a) {
                        out.push(*a);
                    }
                }
            }
        }
        out
    }

    /// Every marginal fee any era of the table accepts, whatever the clock. A fee that matches one
    /// of these but not the clock's set is a fee for another era: the device's clock, or the
    /// builder's height, is off, which a member is told apart from a fee no era allows.
    pub fn every_accepted_marginal_fee(&self) -> Vec<u64> {
        let mut out: Vec<u64> = vec![];
        for e in self.fees {
            for a in e.accepts {
                if !out.contains(a) {
                    out.push(*a);
                }
            }
        }
        out
    }

    /// The height from which this build accepts a marginal fee lower than the one every earlier era
    /// accepts (ZIP 2009's switch), or `None` when no era does. What a seat reports to the vault's
    /// coordinator (`fee_from`): read from the era table, never typed anywhere else.
    pub fn fee_from(&self) -> Option<u32> {
        let mut lowest = u64::MAX;
        for (i, e) in self.fees.iter().enumerate() {
            let era_lowest = e.accepts.iter().copied().min().unwrap_or(u64::MAX);
            if i > 0 && era_lowest < lowest {
                return Some(e.from_height);
            }
            lowest = lowest.min(era_lowest);
        }
        None
    }

    /// The highest accepted value: what a gate reserves.
    pub fn reserve_marginal_fee(&self, now_unix: i64) -> u64 {
        self.accepted_marginal_fees(now_unix)
            .into_iter()
            .max()
            .unwrap_or(0)
    }

    /// The fee a screen shows and reserves for a payment to `destinations`, at the highest rate the
    /// device accepts at `now_unix`, so its rate is never below the one the device would sign at
    /// (its action count is an estimate, `ESTIMATE_MIN_ACTIONS`).
    /// `None` when the clock confirms no window (before the anchor): unknown, never a default.
    pub fn estimated_fee(&self, now_unix: i64, destinations: u64) -> Option<u64> {
        match self.reserve_marginal_fee(now_unix) {
            0 => None,
            m => conventional_fee(m, estimated_actions(destinations)),
        }
    }

    /// Whether `fee` is exactly the ZIP 317 fee of `logical_actions` at one of the marginal fees the
    /// device accepts at `now_unix`. THE device rule for the fee (ZIP 2009): before the clock window
    /// reaches the switch only 5,000 a action passes, from then on 5,000 or 1,000, and nothing else.
    pub fn fee_accepted(&self, fee: u64, logical_actions: u64, now_unix: i64) -> bool {
        fee_in(fee, logical_actions, &self.accepted_marginal_fees(now_unix))
    }

    /// The height a clock reading corresponds to, walking the rows from the anchor at each row's own
    /// spacing. Monotonic in `t`: every spacing is positive. Before the anchor it extends backwards
    /// at the anchor row's spacing (callers decide what a clock before the anchor means). That
    /// backward branch is right for the window ([`Table::height_bounds`]), where the faster spacing
    /// keeps `lo` low; it is NOT what [`Table::floor_ceiling`] uses, which walks back through every
    /// row at the row's own spacing ([`Table::height_back`]). Do not unify the two: counting back at
    /// the slower spacing here would raise `lo` just after an anchor.
    pub fn height_at(&self, t: i64) -> u32 {
        let a = self.anchor;
        let mut spacing = self.anchor_epoch().spacing_s.max(1);
        if t < a.unix {
            let back = (a.unix - t + spacing - 1) / spacing;
            return i64::from(a.height).saturating_sub(back).max(0) as u32;
        }
        let (mut h, mut at) = (i64::from(a.height), a.unix);
        for next in self
            .epochs
            .iter()
            .filter(|e| e.activation_height > a.height)
        {
            let reaches = at + (i64::from(next.activation_height) - h) * spacing;
            if t < reaches {
                break;
            }
            h = i64::from(next.activation_height);
            at = reaches;
            spacing = next.spacing_s.max(1);
        }
        (h + (t - at) / spacing).clamp(0, i64::from(u32::MAX)) as u32
    }

    /// The margin a clock reading is widened by, in SECONDS, so it converts to blocks at whichever
    /// spacing applies: 144 blocks at the anchor's spacing plus one per hundred blocks since the
    /// anchor, counted at that spacing. Seconds, not blocks, so that after a faster upgrade the same
    /// time is worth more blocks.
    pub fn slack(&self, t: i64) -> i64 {
        let spacing = self.anchor_epoch().spacing_s.max(1);
        let since = ((t - self.anchor.unix).max(0) / spacing) as u32;
        spacing * i64::from(SLACK_BLOCKS + since.div_ceil(SLACK_GROWTH))
    }

    /// The height a clock reading BEFORE the anchor corresponds to, counted back from the anchor
    /// through every row at that row's own spacing, and below the first row at the first row's
    /// spacing (as [`Table::epoch_of`] reads below the table). Rounds the count of blocks up, so it
    /// errs low. Every row before the mainnet anchor came at 75 s or slower (measured from NU5 to the
    /// anchor: 75.32 to 75.37 s on average), so it lands at or below the real height.
    fn height_back(&self, t: i64) -> u32 {
        let (mut h, mut at) = (i64::from(self.anchor.height), self.anchor.unix);
        loop {
            // The row holding the blocks just below `h`.
            let below = u32::try_from((h - 1).max(0)).unwrap_or(0);
            let row = self.epoch_of(below);
            let spacing = row.spacing_s.max(1);
            let start = i64::from(row.activation_height);
            if start < h {
                let reaches = at - (h - start) * spacing;
                if t < reaches {
                    h = start;
                    at = reaches;
                    continue;
                }
            }
            // Inside this row, or below the first row: count back at this row's spacing.
            let back = (at - t + spacing - 1) / spacing;
            return h.saturating_sub(back).clamp(0, i64::from(u32::MAX)) as u32;
        }
    }

    /// How far back [`Table::floor_ceiling`] moves a creation time, in seconds: the window's
    /// [`Table::slack`], or two days plus 1% of the time since the anchor, whichever is larger (the
    /// second always is today; the first guards a smaller constant later). Divides before it
    /// multiplies and rounds up, so a far-future time cannot overflow.
    fn ceiling_margin(&self, created_unix: i64) -> i64 {
        let since = created_unix.saturating_sub(self.anchor.unix).max(0);
        let drift = since / CEILING_DRIFT + i64::from(since % CEILING_DRIFT != 0);
        self.slack(created_unix)
            .max(CEILING_MARGIN_S.saturating_add(drift))
    }

    /// The highest scan floor a vault first recorded at `created_unix` (the device's own clock when
    /// it saved the record) may carry. A vault has no note below the height of its creation, so a
    /// floor above this would make a restored wallet scan past the vault's own notes and show
    /// nothing, while a floor below it only costs scan time. So it errs low: the creation time is
    /// moved back by [`Table::ceiling_margin`] (a clock up to about two days ahead, a drift below
    /// 1%), then turned into a height forward from the anchor at each row's spacing, or back from it
    /// through every row at that row's spacing ([`Table::height_back`]). `None` for a time before
    /// Orchard ([`FLOOR_EPOCH_UNIX`]), or one whose ceiling lands below NU5: a record with no usable
    /// creation time, which bounds nothing.
    pub fn floor_ceiling(&self, created_unix: i64) -> Option<u32> {
        if created_unix < FLOOR_EPOCH_UNIX {
            return None;
        }
        let t = created_unix.saturating_sub(self.ceiling_margin(created_unix));
        let c = if t < self.anchor.unix {
            self.height_back(t)
        } else {
            self.height_at(t)
        };
        (c >= NU5_HEIGHT).then_some(c)
    }

    /// The heights a transaction built now may honestly sit at, from the DEVICE's clock alone:
    /// `lo = height_at(now - slack)`, `est = height_at(now)`, `hi = height_at(now + slack)` plus the
    /// largest expiry delta of the rows that window meets. A clock before the anchor confirms nothing
    /// (an empty window).
    pub fn height_bounds(&self, now_unix: i64) -> HeightBounds {
        if now_unix < self.anchor.unix {
            return HeightBounds {
                lo: u32::MAX,
                est: 0,
                hi: 0,
                top: 0,
            };
        }
        let s = self.slack(now_unix);
        let est = self.height_at(now_unix);
        let lo = self.height_at(now_unix - s);
        let top = self.height_at(now_unix.saturating_add(s));
        let delta = self
            .epochs
            .iter()
            .enumerate()
            .filter(|(i, e)| {
                let end = self
                    .epochs
                    .get(i + 1)
                    .map_or(u32::MAX, |n| n.activation_height - 1);
                e.activation_height <= top && end >= lo
            })
            .map(|(_, e)| e.expiry_delta)
            .max()
            .unwrap_or(0);
        HeightBounds {
            lo,
            est,
            hi: top.saturating_add(delta),
            top,
        }
    }

    /// The modulus in force for a target in `row`: [`ZIP318_MODULUS`] reference blocks, scaled by the
    /// row's spacing (a row of 25 s blocks has three blocks to the reference block).
    fn zip318_modulus(row: &Epoch) -> u32 {
        let ratio = (REFERENCE_SPACING_S / row.spacing_s.max(1)).max(1) as u32;
        ZIP318_MODULUS.saturating_mul(ratio)
    }

    /// The expiry a pool crossing built at `target` has (ZIP 318): the next-but-one modulus boundary,
    /// at the modulus of the row `target` is in. Always past `target`; saturates at `u32::MAX`.
    pub fn crossing_expiry(&self, target: u32) -> u32 {
        let m = u64::from(Self::zip318_modulus(self.epoch_of(target)));
        let h = u64::from(target);
        u32::try_from(h - h % m + 2 * m).unwrap_or(u32::MAX)
    }

    /// Whether `expiry` is the expiry of a crossing a header naming `branch_id` can carry: one of the
    /// values `crossing_expiry` gives for a target in `[lo, top]` that lies in that branch's own row.
    /// The branch decides which scale is honest. Without it a window that straddles an upgrade would
    /// accept the old scale for a header of the new branch (and the new scale for the old one), and
    /// whoever builds the transaction would pick the crossing's expiry, hence how long its notes stay
    /// reserved. An unknown branch is refused.
    pub fn is_crossing_expiry(&self, expiry: u32, branch_id: u32, lo: u32, top: u32) -> bool {
        let Some(i) = self.epochs.iter().position(|e| e.branch_id == branch_id) else {
            return false;
        };
        let row = &self.epochs[i];
        let end = self
            .epochs
            .get(i + 1)
            .map_or(u32::MAX, |next| next.activation_height - 1);
        let (a, b) = (lo.max(row.activation_height), top.min(end));
        a <= b
            && expiry.is_multiple_of(Self::zip318_modulus(row))
            && (self.crossing_expiry(a)..=self.crossing_expiry(b)).contains(&expiry)
    }

    /// Whether a header naming `branch_id` and expiring at `expiry` may be accepted when the window of
    /// heights it could be mined at is `[lo, hi]`: that window, cut at the last height the transaction
    /// can be in a block, must meet the branch's own range. Far from an upgrade only one row qualifies;
    /// around it both do, which is exactly the device's own uncertainty. An unknown branch, and an
    /// empty window, are refused.
    pub fn header_may_be_mined(&self, branch_id: u32, expiry: u32, lo: u32, hi: u32) -> bool {
        let Some(row) = self.epoch_by_branch(branch_id) else {
            return false;
        };
        let Some(last) = self.minable_until(branch_id, expiry) else {
            return false;
        };
        let top = hi.min(last);
        let start = lo.max(row.activation_height);
        let end = self
            .next_activation_after(branch_id)
            .map_or(u32::MAX, |a| a - 1);
        start <= top.min(end)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NU63: u32 = NU6_3;
    const A: u32 = 3_500_000;

    /// The NU6.3 activation block, 3,428,143, and its header time (2026-07-28 14:07:23 UTC): the
    /// mainnet anchor until the NU7 one, kept for the test tables whose anchor row runs at 75 s.
    const NU63_ANCHOR: Anchor = Anchor {
        height: 3_428_143,
        unix: 1_785_247_643,
        branch_id: NU63,
    };

    /// A table WITH a later row, for the rules that only act across an upgrade, anchored before it.
    /// Defined here, never in the production table.
    const WITH_NEXT: Table = Table {
        epochs: &[
            Epoch {
                activation_height: 3_428_143,
                branch_id: NU63,
                tx_version: 6,
                version_group_id: 0xD884_B698,
                spacing_s: 75,
                expiry_delta: 40,
            },
            Epoch {
                activation_height: A,
                branch_id: NU7,
                tx_version: 6,
                version_group_id: 0xD884_B698,
                spacing_s: 25,
                expiry_delta: 120,
            },
        ],
        fees: MAINNET.fees,
        anchor: NU63_ANCHOR,
        seen_through: u32::MAX,
    };

    /// The published mainnet height of NU7, read from `zcash_protocol` 0.11.0 (consensus.rs:567) on
    /// 2026-10-24, with Zebra 7.0.0 saying the same. The branch, version, group and spacing come from
    /// the same crate and `zcash_primitives` 0.31.0 (`NU7_DEFAULT_TX_EXPIRY_DELTA` = 3 x 40).
    const NU7_HEIGHT: u32 = 3_543_405;

    /// A table with NO later row: the rules that only matter when nothing follows (a cap that is the
    /// expiry alone, a latest row). Defined here, never in the production table, which has two rows.
    const ONE_ROW: Table = Table {
        epochs: &[MAINNET.epochs[0]],
        fees: MAINNET.fees,
        anchor: NU63_ANCHOR,
        seen_through: u32::MAX,
    };

    #[test]
    fn an_upgrade_is_seen_only_through_an_anchor_block_measured_on_its_branch() {
        assert!(MAINNET.anchor_agrees());
        // NU8 postponed past the row's height, and a later release re-anchored on a real block above
        // 3,685,000 that is still NU7 while the row says NU8: refused.
        const STALE_ROW: Table = Table {
            anchor: Anchor {
                height: 3_690_000,
                unix: 1_797_700_000,
                branch_id: NU7,
            },
            seen_through: 3_685_000,
            ..MAINNET
        };
        assert!(!STALE_ROW.anchor_agrees());
        // The same block measured on NU8 agrees.
        const SEEN_NU8: Table = Table {
            anchor: Anchor {
                branch_id: NU8,
                ..STALE_ROW.anchor
            },
            ..STALE_ROW
        };
        assert!(SEEN_NU8.anchor_agrees());
        // Seen beyond the anchor's own row: refused.
        const AHEAD: Table = Table {
            seen_through: 3_685_000,
            ..MAINNET
        };
        assert!(!AHEAD.anchor_agrees());
        // An anchor below the first row, and an empty table, back nothing.
        const BELOW: Table = Table {
            anchor: Anchor {
                height: 1,
                ..MAINNET.anchor
            },
            ..MAINNET
        };
        assert!(!BELOW.anchor_agrees());
        const EMPTY: Table = Table {
            epochs: &[],
            ..MAINNET
        };
        assert!(!EMPTY.anchor_agrees());
    }

    #[test]
    fn mainnet_schedules_nu8_for_the_hold_but_does_not_let_it_end_an_nu7_transaction() {
        // The hold and the branch check read the scheduled row.
        assert_eq!(MAINNET.next_activation_after(NU7), Some(3_685_000));
        // Nothing past the anchor is known to have activated: an NU7 transaction lives to its expiry.
        assert_eq!(MAINNET.minable_until(NU7, 3_836_160), Some(3_836_160));
        assert!(!MAINNET.capped_by_next(NU7, 3_836_160));
        assert!(MAINNET.can_still_be_mined(NU7, 3_836_160, 3_700_000));
        // NU7, seen by the anchor's own block, still ends an NU6.3 transaction.
        assert_eq!(MAINNET.minable_until(NU63, 0), Some(NU7_HEIGHT - 1));
        assert!(MAINNET.capped_by_next(NU63, NU7_HEIGHT));
    }

    #[test]
    fn this_build_reports_the_literal_height_from_which_it_accepts_the_lower_marginal() {
        // A literal on purpose: a table that moves must move this number deliberately (ZIP 2009).
        assert_eq!(MAINNET.fee_from(), Some(3_590_000));
        // A table whose eras never accept a lower rate has nothing to report.
        const FLAT: Table = Table {
            epochs: MAINNET.epochs,
            fees: &[FeeEra {
                from_height: 0,
                builds: 5_000,
                accepts: &[5_000],
            }],
            anchor: MAINNET.anchor,
            seen_through: MAINNET.seen_through,
        };
        assert_eq!(FLAT.fee_from(), None);
    }

    #[test]
    fn the_mainnet_table_has_the_nu63_row_then_the_nu7_row_then_nu8_and_is_ordered() {
        assert_eq!(MAINNET.epochs.len(), 3);
        assert_eq!(MAINNET.epochs[0].branch_id, NU63);
        assert_eq!(
            MAINNET.epochs[1],
            Epoch {
                activation_height: NU7_HEIGHT,
                branch_id: NU7,
                tx_version: 6,
                version_group_id: 0xD884_B698,
                spacing_s: 25,
                expiry_delta: 120,
            }
        );
        assert_eq!(MAINNET.anchor.height, NU7_HEIGHT);
        assert_eq!(MAINNET.anchor.unix, 1_793_932_442);
        for t in [&MAINNET, &WITH_NEXT] {
            assert!(t
                .epochs
                .windows(2)
                .all(|w| w[0].activation_height < w[1].activation_height));
            let mut b: Vec<u32> = t.epochs.iter().map(|e| e.branch_id).collect();
            b.sort();
            b.dedup();
            assert_eq!(b.len(), t.epochs.len(), "branches are distinct");
        }
    }

    #[test]
    fn minable_until_is_the_expiry_or_the_block_before_the_upgrade() {
        let t = &WITH_NEXT;
        assert_eq!(t.minable_until(NU63, A - 100), Some(A - 100));
        assert_eq!(t.minable_until(NU63, A + 5), Some(A - 1));
        assert_eq!(t.minable_until(NU63, 69_120_000), Some(A - 1));
        assert_eq!(t.minable_until(NU63, 0), Some(A - 1), "no expiry: capped");
        assert_eq!(t.minable_until(NU63, A), Some(A - 1));
        assert_eq!(t.minable_until(NU63, A - 1), Some(A - 1));
        assert_eq!(t.minable_until(NU7, A + 40), Some(A + 40));
        assert_eq!(t.minable_until(NU7, 0), Some(u32::MAX));
        assert_eq!(t.minable_until(0xdead_beef, 5), None, "unknown branch");
    }

    #[test]
    fn capped_by_next_is_true_only_for_a_transaction_that_outlives_the_block_before_it() {
        assert!(WITH_NEXT.capped_by_next(NU63, A));
        assert!(WITH_NEXT.capped_by_next(NU63, 0));
        assert!(!WITH_NEXT.capped_by_next(NU63, A - 1));
        assert!(
            !WITH_NEXT.capped_by_next(NU7, A + 100),
            "the latest row has no later upgrade"
        );
        assert!(!WITH_NEXT.capped_by_next(0xdead_beef, A));
        assert!(
            !ONE_ROW.capped_by_next(NU63, 0),
            "no later row: nothing caps it"
        );
    }

    #[test]
    fn without_a_later_row_the_cap_is_the_expiry_alone() {
        assert_eq!(ONE_ROW.minable_until(NU63, 3_500_000), Some(3_500_000));
        assert_eq!(ONE_ROW.minable_until(NU63, 0), Some(u32::MAX));
        assert_eq!(ONE_ROW.next_activation_after(NU63), None);
    }

    #[test]
    fn can_still_be_mined_flips_between_ten_and_eleven_past_the_last_height() {
        let last = A - 1;
        assert!(WITH_NEXT.can_still_be_mined(NU63, A + 50, last + REORG_MARGIN));
        assert!(!WITH_NEXT.can_still_be_mined(NU63, A + 50, last + REORG_MARGIN + 1));
        // An ordinary transaction that expires before the upgrade: the plain expiry rule.
        assert!(WITH_NEXT.can_still_be_mined(NU63, 3_000_000, 3_000_000 + REORG_MARGIN));
        assert!(!WITH_NEXT.can_still_be_mined(NU63, 3_000_000, 3_000_000 + REORG_MARGIN + 1));
        // The margin is the constant, not a number written next to it.
        assert_eq!(REORG_MARGIN, 10);
        // An unknown branch cannot be judged dead.
        assert!(WITH_NEXT.can_still_be_mined(0xdead_beef, 1, u32::MAX));
        // No expiry, no later row: never dead.
        assert!(ONE_ROW.can_still_be_mined(NU63, 0, u32::MAX - REORG_MARGIN));
    }

    #[test]
    fn epoch_of_picks_the_row_that_holds_the_height() {
        assert_eq!(WITH_NEXT.epoch_of(A - 1).branch_id, NU63);
        assert_eq!(WITH_NEXT.epoch_of(A).branch_id, NU7);
        assert_eq!(WITH_NEXT.epoch_of(0).branch_id, NU63, "below the table");
        assert_eq!(ONE_ROW.epoch_of(u32::MAX).branch_id, NU63);
    }

    #[test]
    fn height_at_is_nominal_before_an_upgrade_and_faster_after_it() {
        let a = WITH_NEXT.anchor;
        assert_eq!(WITH_NEXT.height_at(a.unix), a.height);
        assert_eq!(WITH_NEXT.height_at(a.unix + 75 * 1000), a.height + 1000);
        // The time block A is reached, then 25 s a block.
        let t_a = a.unix + 75 * i64::from(A - a.height);
        assert_eq!(WITH_NEXT.height_at(t_a), A);
        assert_eq!(WITH_NEXT.height_at(t_a - 1), A - 1);
        assert_eq!(WITH_NEXT.height_at(t_a + 25 * 10), A + 10);
        assert_eq!(WITH_NEXT.height_at(t_a + 25 * 10 + 24), A + 10);
        // Without the later row it stays at 75 s.
        assert_eq!(ONE_ROW.height_at(t_a + 25 * 10), A + 3);
    }

    #[test]
    fn height_at_and_the_window_floor_never_fall_as_the_clock_advances_across_a_boundary() {
        let a = WITH_NEXT.anchor;
        let t_a = a.unix + 75 * i64::from(A - a.height);
        let mut prev = WITH_NEXT.height_bounds(t_a - 200_000);
        let mut prev_h = WITH_NEXT.height_at(t_a - 200_000);
        let mut t = t_a - 200_000;
        while t < t_a + 400_000 {
            t += 997;
            let b = WITH_NEXT.height_bounds(t);
            let h = WITH_NEXT.height_at(t);
            assert!(h >= prev_h, "height_at fell at {t}");
            assert!(b.lo >= prev.lo, "lo fell at {t}: {} -> {}", prev.lo, b.lo);
            assert!(b.hi >= prev.hi, "hi fell at {t}: {} -> {}", prev.hi, b.hi);
            prev = b;
            prev_h = h;
        }
    }

    #[test]
    fn a_clock_before_the_anchor_is_an_empty_window() {
        let b = MAINNET.height_bounds(MAINNET.anchor.unix - 1);
        assert_eq!((b.lo, b.est, b.hi), (u32::MAX, 0, 0));
        let b = WITH_NEXT.height_bounds(WITH_NEXT.anchor.unix - 86_400);
        assert_eq!((b.lo, b.est, b.hi), (u32::MAX, 0, 0));
        // An empty window accepts nothing.
        assert!(!WITH_NEXT.header_may_be_mined(NU63, 3_500_000, b.lo, b.hi));
        assert!(!WITH_NEXT.header_may_be_mined(NU7, 3_500_100, b.lo, b.hi));
    }

    #[test]
    fn slack_converts_to_more_blocks_after_the_faster_upgrade() {
        let a = WITH_NEXT.anchor;
        let t_a = a.unix + 75 * i64::from(A - a.height);
        let s = WITH_NEXT.slack(t_a);
        // 144 blocks at 75 s, plus one per hundred of the 71,857 blocks since the anchor.
        assert_eq!(s, 75 * (144 + 719));
        let b = WITH_NEXT.height_bounds(t_a + 10 * 25 * 1000);
        // After the upgrade each second is worth three times as many blocks as before it.
        assert!(b.est - A >= 10_000);
    }

    #[test]
    fn a_window_that_crosses_the_upgrade_takes_the_larger_delta() {
        let a = WITH_NEXT.anchor;
        let t_a = a.unix + 75 * i64::from(A - a.height);
        let far_before = WITH_NEXT.height_bounds(t_a - 5_000_000);
        let t0 = t_a - 5_000_000;
        assert_eq!(
            far_before.hi,
            WITH_NEXT.height_at(t0 + WITH_NEXT.slack(t0)) + 40,
            "far from the upgrade only the old row's delta is added"
        );
        let around = WITH_NEXT.height_bounds(t_a);
        assert!(around.lo < A && around.hi > A);
        let top = WITH_NEXT.height_at(t_a + WITH_NEXT.slack(t_a));
        assert_eq!(around.hi, top + 120);
    }

    #[test]
    fn header_acceptance_by_interval_intersection() {
        let t = &WITH_NEXT;
        // Far before A: only NU6.3.
        assert!(t.header_may_be_mined(NU63, A - 5_000, A - 10_000, A - 9_000));
        assert!(!t.header_may_be_mined(NU7, A - 4_960, A - 10_000, A - 9_000));
        // The device's uncertainty reaches A: both are accepted.
        assert!(t.header_may_be_mined(NU63, A + 40, A - 100, A + 100));
        assert!(t.header_may_be_mined(NU7, A + 40, A - 100, A + 100));
        // NU7 refused while hi is below A.
        assert!(!t.header_may_be_mined(NU7, A + 40, A - 300, A - 1));
        // NU7 accepted when [lo, hi] crosses A.
        assert!(t.header_may_be_mined(NU7, A + 40, A - 300, A));
        // NU6.3 refused once lo > A - 1 (the floor is at or past A).
        assert!(!t.header_may_be_mined(NU63, A + 40, A, A + 400));
        assert!(t.header_may_be_mined(NU63, A + 40, A - 1, A + 400));
        // A ZIP 318 crossing under NU6.3 (a long expiry) is accepted before A, refused once lo > A.
        let long = A + 34_560;
        assert!(t.header_may_be_mined(NU63, long, A - 500, A - 300));
        assert!(!t.header_may_be_mined(NU63, long, A, A + 300));
        // An unknown branch is refused.
        assert!(!t.header_may_be_mined(0xdead_beef, A + 40, A - 100, A + 100));
        // An expiry below the window cuts the interval to nothing.
        assert!(!t.header_may_be_mined(NU63, A - 1_000, A - 500, A));
    }

    #[test]
    fn the_single_row_table_accepts_what_the_window_allows() {
        let b = ONE_ROW.height_bounds(ONE_ROW.anchor.unix + 86_400 * 30);
        assert!(ONE_ROW.header_may_be_mined(NU63, b.est, b.lo, b.hi));
        assert!(!ONE_ROW.header_may_be_mined(NU7, b.est, b.lo, b.hi));
    }

    #[test]
    fn a_month_after_the_mainnet_anchor_only_an_nu7_header_is_accepted() {
        let b = MAINNET.height_bounds(MAINNET.anchor.unix + 86_400 * 30);
        assert!(!MAINNET.header_may_be_mined(NU63, NU7_HEIGHT - 1, b.lo, b.hi));
        assert!(MAINNET.header_may_be_mined(NU7, b.est + 120, b.lo, b.hi));
    }

    // The rules of this file, read on the MAINNET table with its real upgrade height: the numbers the
    // design note (section 9) promised and nothing else.

    #[test]
    fn on_mainnet_an_nu63_transaction_is_capped_at_the_block_before_nu7() {
        let last = NU7_HEIGHT - 1;
        assert_eq!(MAINNET.next_activation_after(NU63), Some(NU7_HEIGHT));
        assert_eq!(MAINNET.minable_until(NU63, NU7_HEIGHT + 5), Some(last));
        assert_eq!(MAINNET.minable_until(NU63, 0), Some(last));
        assert_eq!(
            MAINNET.minable_until(NU63, NU7_HEIGHT - 100),
            Some(NU7_HEIGHT - 100)
        );
        // A ZIP 318 crossing weeks away is dead at the upgrade too.
        assert_eq!(MAINNET.minable_until(NU63, 69_120_000), Some(last));
        assert!(MAINNET.capped_by_next(NU63, NU7_HEIGHT));
        assert!(!MAINNET.capped_by_next(NU7, NU7_HEIGHT + 100));
        // Dead (no longer minable even with the reorg margin) from A + 10, still counted at A + 9.
        assert!(MAINNET.can_still_be_mined(NU63, NU7_HEIGHT + 20, NU7_HEIGHT + 9));
        assert!(!MAINNET.can_still_be_mined(NU63, NU7_HEIGHT + 20, NU7_HEIGHT + 10));
    }

    #[test]
    fn on_mainnet_a_header_is_accepted_only_under_the_branch_its_window_can_reach() {
        let (lo, hi) = (NU7_HEIGHT - 2_000, NU7_HEIGHT - 1_000);
        // Well before A: NU6.3 yes, NU7 no.
        assert!(MAINNET.header_may_be_mined(NU63, hi + 40, lo, hi));
        assert!(!MAINNET.header_may_be_mined(NU7, hi + 120, lo, hi));
        // The window straddles A (the device's own uncertainty): both are accepted.
        let (lo, hi) = (NU7_HEIGHT - 500, NU7_HEIGHT + 500);
        assert!(MAINNET.header_may_be_mined(NU63, NU7_HEIGHT - 10, lo, hi));
        assert!(MAINNET.header_may_be_mined(NU7, NU7_HEIGHT + 120, lo, hi));
        // Past A: an NU6.3 header that cannot be mined before A is refused, NU7 is accepted.
        let (lo, hi) = (NU7_HEIGHT + 1_000, NU7_HEIGHT + 2_000);
        assert!(!MAINNET.header_may_be_mined(NU63, NU7_HEIGHT + 1_020, lo, hi));
        assert!(MAINNET.header_may_be_mined(NU7, hi + 120, lo, hi));
    }

    // NU8 (ZIP 280) on mainnet. The height is the one ZIP 280 sets (3,685,000): an oracle written out
    // here, so a change to the row fails this test.
    const NU8_HEIGHT: u32 = 3_685_000;

    #[test]
    fn the_mainnet_table_ends_in_the_nu8_row_at_its_zip_280_height() {
        assert_eq!(MAINNET.epochs.len(), 3);
        // ZIP 280 / ZIP 248: v6 stays valid after NU8 and is what librustzcash suggests for the branch
        // (`TxVersion::suggested_for_branch`), with the same group id; 25 s blocks (ZIP 218 is unchanged)
        // and `default_tx_expiry_delta(Nu8) = NU7_DEFAULT_TX_EXPIRY_DELTA` = 120.
        assert_eq!(
            MAINNET.epochs[2],
            Epoch {
                activation_height: NU8_HEIGHT,
                branch_id: NU8,
                tx_version: 6,
                version_group_id: 0xD884_B698,
                spacing_s: 25,
                expiry_delta: 120,
            }
        );
        assert_eq!(MAINNET.epoch_by_branch(NU8), Some(&MAINNET.epochs[2]));
    }

    #[test]
    fn a_height_is_judged_nu7_at_3_684_999_and_nu8_at_3_685_000() {
        assert_eq!(MAINNET.epoch_of(NU8_HEIGHT - 1).branch_id, NU7);
        assert_eq!(MAINNET.epoch_of(NU8_HEIGHT).branch_id, NU8);
        assert_eq!(MAINNET.next_activation_after(NU7), Some(NU8_HEIGHT));
        assert_eq!(MAINNET.next_activation_after(NU8), None);
        // The anchor stays the NU7 block, so the clock still reads from a measured block.
        assert_eq!(MAINNET.anchor.height, NU7_HEIGHT);
    }

    #[test]
    fn an_nu7_header_is_refused_from_nu8_and_its_life_ends_there_once_nu8_is_seen() {
        // NU8 is scheduled, not seen: an NU7 transaction lives to its own expiry for the sign-twice
        // guard and the coordinator's settle, so nothing is called dead on a schedule.
        assert_eq!(MAINNET.minable_until(NU7, 0), Some(u32::MAX));
        assert_eq!(
            MAINNET.minable_until(NU7, NU8_HEIGHT + 500),
            Some(NU8_HEIGHT + 500)
        );
        assert!(!MAINNET.capped_by_next(NU7, NU8_HEIGHT + 500));
        // The same table once a build has seen NU8 activate: the block before it ends NU7.
        const SEEN: Table = Table {
            seen_through: NU8_HEIGHT,
            ..MAINNET
        };
        assert_eq!(SEEN.minable_until(NU7, 0), Some(NU8_HEIGHT - 1));
        assert_eq!(
            SEEN.minable_until(NU7, NU8_HEIGHT + 500),
            Some(NU8_HEIGHT - 1)
        );
        assert!(SEEN.capped_by_next(NU7, NU8_HEIGHT + 500));
        assert!(SEEN.can_still_be_mined(NU7, 0, NU8_HEIGHT + 9));
        assert!(!SEEN.can_still_be_mined(NU7, 0, NU8_HEIGHT + 10));
        // What refuses reads the scheduled row either way.
        // A header whose whole window lies at or after the activation is refused under NU7, accepted
        // under NU8; one wholly before it is the other way round.
        let (lo, hi) = (NU8_HEIGHT, NU8_HEIGHT + 100);
        assert!(!MAINNET.header_may_be_mined(NU7, NU8_HEIGHT + 120, lo, hi));
        assert!(MAINNET.header_may_be_mined(NU8, NU8_HEIGHT + 120, lo, hi));
        let (lo, hi) = (NU8_HEIGHT - 300, NU8_HEIGHT - 1);
        assert!(MAINNET.header_may_be_mined(NU7, NU8_HEIGHT + 100, lo, hi));
        assert!(!MAINNET.header_may_be_mined(NU8, NU8_HEIGHT + 100, lo, hi));
        // The window that straddles it (the device's own uncertainty) takes both.
        let (lo, hi) = (NU8_HEIGHT - 50, NU8_HEIGHT + 50);
        assert!(MAINNET.header_may_be_mined(NU7, NU8_HEIGHT + 100, lo, hi));
        assert!(MAINNET.header_may_be_mined(NU8, NU8_HEIGHT + 100, lo, hi));
        // Not dead on the schedule alone.
        assert!(MAINNET.can_still_be_mined(NU7, 0, NU8_HEIGHT + 10));
    }

    #[test]
    fn the_fee_eras_are_the_same_across_nu8_and_the_crossing_scale_stays_25_seconds() {
        assert_eq!(MAINNET.fees.len(), 2);
        for h in [NU8_HEIGHT - 1, NU8_HEIGHT, NU8_HEIGHT + 1] {
            assert_eq!(MAINNET.fee_era_at(h).from_height, 3_590_000);
            assert_eq!(MAINNET.builder_marginal_fee(h), 1_000);
            assert_eq!(MAINNET.fee_era_at(h).accepts, &[5_000, 1_000]);
        }
        assert_eq!(MAINNET.fee_from(), Some(3_590_000));
        // The row keeps the NU7 spacing, so the ZIP 318 modulus is the NU7 one on both sides.
        assert_eq!(MAINNET.crossing_expiry(NU8_HEIGHT - 1), 3_836_160);
        assert_eq!(MAINNET.crossing_expiry(NU8_HEIGHT), 3_836_160);
    }

    // The anchor is a MEASURED block, and these figures were measured outside this code: block
    // 3,543,405 (NU7's activation) has header time 1,793,932,442 (2026-11-06 02:34:02 UTC), read from
    // three lightwalletd servers (zec.rocks, na.zec.rocks, eu.zec.rocks) and from blockchair; block
    // 3,590,000 was mined at 1,795,101,932 (2026-11-19 15:25:32 UTC); the tip was 3,635,269 at
    // 1,796,233,973 (2026-12-02 17:52:53 UTC). The chain ran about 0.2% slower than 25 s since NU7.

    #[test]
    fn on_mainnet_the_anchor_is_the_measured_nu7_activation_block() {
        assert_eq!(MAINNET.anchor.height, NU7_HEIGHT);
        assert_eq!(MAINNET.anchor.unix, 1_793_932_442);
        assert_eq!(MAINNET.height_at(1_793_932_442), NU7_HEIGHT);
        assert_eq!(MAINNET.height_at(1_793_932_442 + 250), NU7_HEIGHT + 10);
    }

    #[test]
    fn on_mainnet_measured_blocks_lie_inside_the_window_of_their_own_time() {
        for (height, unix) in [
            (NU7_HEIGHT, 1_793_932_442),
            (3_590_000, 1_795_101_932),
            (3_635_269, 1_796_233_973),
        ] {
            let b = MAINNET.height_bounds(unix);
            assert!(b.lo <= height && height <= b.top, "{height} at {unix}");
        }
    }

    #[test]
    fn on_mainnet_the_slack_is_hours_not_a_day() {
        // At the anchor 144 blocks of 25 s; at the measured tip 25 x (144 + ceil(92,061 / 100)).
        assert_eq!(MAINNET.slack(1_793_932_442), 3_600);
        assert_eq!(MAINNET.slack(1_796_233_973), 26_625);
        // At the anchor the window reaches below NU7 and takes the larger delta, NU7's 120.
        let b = MAINNET.height_bounds(1_793_932_442);
        assert!(b.lo < NU7_HEIGHT);
        assert_eq!(b.hi, b.top + 120);
        // Monotonic from the anchor on, which the bisection of `lapses_at` relies on.
        let mut prev = 0;
        for t in (1_793_932_442..1_793_932_442 + 20_000).step_by(7) {
            let h = MAINNET.height_at(t);
            assert!(h >= prev);
            prev = h;
        }
    }

    /// Block heights and header times read from the chain (api.blockchair.com raw blocks, 2026-12-08,
    /// the anchor also from three lightwalletd servers): from before NU6.3 to the measured tip, with
    /// the stretch just after NU7 where the difficulty change left the chain up to 191 blocks behind
    /// 25 s, the lowest margin of the whole range.
    const MEASURED: [(u32, i64); 15] = [
        (3_400_000, 1_783_127_340),
        (3_428_143, 1_785_247_643),
        (3_450_000, 1_786_894_060),
        (3_475_000, 1_788_778_632),
        (3_500_000, 1_790_662_825),
        (3_525_000, 1_792_546_164),
        (NU7_HEIGHT, 1_793_932_442),
        (3_543_800, 1_793_946_312),
        (3_544_000, 1_793_951_372),
        (3_544_500, 1_793_964_102),
        (3_545_000, 1_793_976_572),
        (3_546_000, 1_794_002_108),
        (3_547_000, 1_794_026_502),
        (3_590_000, 1_795_101_932),
        (3_635_269, 1_796_233_973),
    ];

    #[test]
    fn a_scan_floor_ceiling_sits_below_every_measured_block_of_its_time() {
        for (height, unix) in MEASURED {
            let c = MAINNET.floor_ceiling(unix).expect("a time after Orchard");
            assert!(c <= height, "{c} at {unix} is above {height}");
        }
    }

    #[test]
    fn a_scan_floor_ceiling_holds_against_a_device_clock_a_day_ahead() {
        // The most natural manual error, a date set one day ahead, at every measured block: the
        // ceiling still lands at or below the real height, just after NU7 included.
        for (height, unix) in MEASURED {
            let c = MAINNET.floor_ceiling(unix + 86_400).unwrap();
            assert!(c <= height, "+24 h: {c} at {unix} is above {height}");
        }
    }

    #[test]
    fn a_scan_floor_ceiling_is_pinned_at_the_measured_blocks() {
        // Exact values, so a change in what a restore scans goes red; the two tests above catch a
        // ceiling above the real height, these catch one that drifts in either direction.
        let pins: Vec<(u32, u32)> = MEASURED
            .iter()
            .map(|&(h, t)| (h, MAINNET.floor_ceiling(t).unwrap()))
            .collect();
        assert_eq!(
            pins,
            vec![
                (3_400_000, 3_397_032),
                (3_428_143, 3_425_303),
                (3_450_000, 3_447_255),
                (3_475_000, 3_472_383),
                (3_500_000, 3_497_506),
                (3_525_000, 3_522_617),
                (NU7_HEIGHT, 3_541_101),
                (3_543_800, 3_541_284),
                (3_544_000, 3_541_350),
                (3_544_500, 3_541_518),
                (3_545_000, 3_541_683),
                (3_546_000, 3_542_020),
                (3_547_000, 3_542_342),
                (3_590_000, 3_582_804),
                (3_635_269, 3_627_633),
            ]
        );
    }

    #[test]
    fn before_the_anchor_a_scan_floor_ceiling_counts_back_at_each_rows_own_spacing() {
        // Three rows, the anchor inside the newest: a time in the oldest row is counted at 75 s
        // there, 50 s through the middle row and 25 s from the anchor back to its row's start.
        const THREE: Table = Table {
            epochs: &[
                Epoch {
                    activation_height: 2_000_000,
                    branch_id: NU63,
                    tx_version: 6,
                    version_group_id: 0xD884_B698,
                    spacing_s: 75,
                    expiry_delta: 40,
                },
                Epoch {
                    activation_height: 2_100_000,
                    branch_id: 1,
                    tx_version: 6,
                    version_group_id: 0xD884_B698,
                    spacing_s: 50,
                    expiry_delta: 80,
                },
                Epoch {
                    activation_height: 2_200_000,
                    branch_id: NU7,
                    tx_version: 6,
                    version_group_id: 0xD884_B698,
                    spacing_s: 25,
                    expiry_delta: 120,
                },
            ],
            fees: MAINNET.fees,
            anchor: Anchor {
                height: 2_201_000,
                unix: 2_000_000_000,
                branch_id: NU7,
            },
            seen_through: u32::MAX,
        };
        let at_2_2m = 2_000_000_000 - 1_000 * 25;
        let at_2_1m = at_2_2m - 100_000 * 50;
        assert_eq!(THREE.height_back(at_2_2m), 2_200_000);
        assert_eq!(THREE.height_back(at_2_1m), 2_100_000);
        assert_eq!(THREE.height_back(at_2_1m - 750), 2_099_990);
        // Below the first row it goes on at the first row's spacing, never stopping at its start.
        assert_eq!(THREE.height_back(at_2_1m - 100_000 * 75 - 7_500), 1_999_900);
        // A part of a block counts as a whole one: it errs low.
        assert_eq!(THREE.height_back(at_2_2m - 1), 2_199_999);
        // On mainnet, a vault from before NU6.3 is bounded below its block, not near NU6.3.
        assert!(MAINNET.floor_ceiling(1_783_127_340).unwrap() <= 3_400_000);
    }

    #[test]
    fn a_scan_floor_ceiling_rises_with_time_and_refuses_a_time_before_orchard() {
        assert_eq!(MAINNET.floor_ceiling(0), None);
        assert_eq!(MAINNET.floor_ceiling(FLOOR_EPOCH_UNIX - 1), None);
        // A time whose ceiling would land below NU5 bounds nothing either: no vault has a note there.
        assert_eq!(MAINNET.floor_ceiling(FLOOR_EPOCH_UNIX), None);
        let first = MAINNET
            .floor_ceiling(FLOOR_EPOCH_UNIX + 30 * 86_400)
            .unwrap();
        assert!(first >= 1_687_104);
        let mut prev = 0;
        for t in (FLOOR_EPOCH_UNIX + 30 * 86_400..1_785_000_000_i64).step_by(86_399) {
            let c = MAINNET.floor_ceiling(t).unwrap();
            assert!(c >= prev, "{c} below {prev} at {t}");
            prev = c;
        }
        for t in (1_785_000_000..1_797_000_000_i64).step_by(3_601) {
            let c = MAINNET.floor_ceiling(t).unwrap();
            assert!(c >= prev, "{c} below {prev} at {t}");
            prev = c;
        }
        // A far-future time does not overflow: it saturates.
        assert_eq!(MAINNET.floor_ceiling(i64::MAX), Some(u32::MAX));
    }

    #[test]
    fn on_mainnet_a_clock_before_the_nu7_anchor_confirms_nothing() {
        let b = MAINNET.height_bounds(1_793_932_442 - 1);
        assert!(b.lo > b.top);
        assert!(MAINNET.accepted_marginal_fees(1_793_932_442 - 1).is_empty());
    }

    // ZIP 318: a pool crossing's expiry is the same for every wallet in a modulus period, and the
    // period is 34,560 blocks of 75 s before NU7 and 103,680 blocks of 25 s from it (both about 30
    // days; zcash_protocol 0.11.0 zip318.rs:195-211). The device used the first modulus for ever. The
    // values below were computed outside this code: `h - h % m + 2 * m` with m = 34,560 x (75 / spacing).

    #[test]
    fn on_mainnet_the_zip318_expiry_changes_scale_at_the_upgrade() {
        assert_eq!(MAINNET.crossing_expiry(3_500_000), 3_559_680);
        assert_eq!(MAINNET.crossing_expiry(NU7_HEIGHT - 1), 3_594_240);
        assert_eq!(MAINNET.crossing_expiry(NU7_HEIGHT), 3_732_480);
        assert_eq!(MAINNET.crossing_expiry(3_600_000), 3_732_480);
        // Always past its target, and never going back as the target rises.
        let mut prev = 0;
        for t in (NU7_HEIGHT - 5_000..NU7_HEIGHT + 5_000).step_by(37) {
            let e = MAINNET.crossing_expiry(t);
            assert!(e > t && e >= prev, "target {t}");
            prev = e;
        }
    }

    #[test]
    fn a_crossing_expiry_is_read_by_the_scale_of_the_row_its_target_is_in() {
        let (lo, top) = (NU7_HEIGHT - 100, NU7_HEIGHT + 100);
        // Targets straddling A: a builder just before it gave the old scale, just after the new one.
        assert!(MAINNET.is_crossing_expiry(3_594_240, NU63, lo, top));
        assert!(MAINNET.is_crossing_expiry(3_732_480, NU7, lo, top));
        // Wholly after A only the new scale is honest: the old one is a pre-NU7 builder's.
        assert!(MAINNET.is_crossing_expiry(3_732_480, NU7, NU7_HEIGHT + 1_000, NU7_HEIGHT + 2_000));
        assert!(!MAINNET.is_crossing_expiry(
            3_594_240,
            NU7,
            NU7_HEIGHT + 1_000,
            NU7_HEIGHT + 2_000
        ));
        // Wholly before A the new scale does not exist yet.
        assert!(MAINNET.is_crossing_expiry(
            3_594_240,
            NU63,
            NU7_HEIGHT - 2_000,
            NU7_HEIGHT - 1_000
        ));
        assert!(!MAINNET.is_crossing_expiry(
            3_732_480,
            NU63,
            NU7_HEIGHT - 2_000,
            NU7_HEIGHT - 1_000
        ));
        // Not a multiple of any modulus, or not what any target in the window gives.
        assert!(!MAINNET.is_crossing_expiry(3_594_241, NU63, lo, top));
        assert!(!MAINNET.is_crossing_expiry(
            3_559_680,
            NU7,
            NU7_HEIGHT + 1_000,
            NU7_HEIGHT + 2_000
        ));
    }

    // The branch of the header decides which row's scale applies: the window straddling A would
    // otherwise accept the old scale for a NU7 header and the new one for a NU6.3 header, and the
    // coordinator would be the one choosing a crossing's expiry (and how long its notes stay reserved).
    #[test]
    fn a_crossing_expiry_is_read_only_at_the_scale_of_the_branch_the_header_names() {
        let (lo, top) = (NU7_HEIGHT - 100, NU7_HEIGHT + 100);
        assert!(
            !MAINNET.is_crossing_expiry(3_594_240, NU7, lo, top),
            "a NU7 header with the old scale"
        );
        assert!(
            !MAINNET.is_crossing_expiry(3_732_480, NU63, lo, top),
            "a NU6.3 header with the new scale"
        );
        assert!(
            !MAINNET.is_crossing_expiry(3_594_240, 0xdead_beef, lo, top),
            "an unknown branch"
        );
    }

    // ---- fee eras (ZIP 2009). A fee era is NOT a row of `epochs` (D1). ----

    const FEE_H: u32 = 3_590_000;

    #[test]
    fn a_fee_era_does_not_touch_any_epoch_reader() {
        // The same epochs with and without fee eras answer every epoch question alike.
        const NO_FEES: Table = Table {
            epochs: MAINNET.epochs,
            fees: &[],
            anchor: MAINNET.anchor,
            seen_through: MAINNET.seen_through,
        };
        for h in (FEE_H - 300..FEE_H + 300).step_by(7) {
            assert_eq!(
                MAINNET.height_at(MAINNET.anchor.unix + i64::from(h)),
                NO_FEES.height_at(NO_FEES.anchor.unix + i64::from(h))
            );
            assert_eq!(MAINNET.epoch_of(h), NO_FEES.epoch_of(h));
        }
        for b in [NU63, NU7] {
            for exp in [0, FEE_H - 1, FEE_H, FEE_H + 1, FEE_H + 500] {
                assert_eq!(MAINNET.minable_until(b, exp), NO_FEES.minable_until(b, exp));
                assert_eq!(
                    MAINNET.capped_by_next(b, exp),
                    NO_FEES.capped_by_next(b, exp)
                );
            }
            assert_eq!(
                MAINNET.next_activation_after(b),
                NO_FEES.next_activation_after(b)
            );
        }
        assert_eq!(MAINNET.minable_until(NU8, 0), Some(u32::MAX));
        assert_eq!(MAINNET.epochs.len(), 3);
    }

    /// The unix time at which the estimate reaches `h`, for a clock-based probe.
    fn unix_for(t: &Table, h: u32) -> i64 {
        let (mut lo, mut hi) = (t.anchor.unix, t.anchor.unix + 200_000_000);
        while lo < hi {
            let m = lo + (hi - lo) / 2;
            if t.height_at(m) >= h {
                hi = m
            } else {
                lo = m + 1
            }
        }
        lo
    }

    #[test]
    fn mainnet_carries_the_zip_2009_height_and_both_eras() {
        assert_eq!(MAINNET.fees[1].from_height, 3_590_000);
        assert_eq!(MAINNET.builder_marginal_fee(FEE_H - 1), 5_000);
        assert_eq!(MAINNET.builder_marginal_fee(FEE_H), 1_000);
        assert_eq!(MAINNET.fees[0].accepts, &[5_000]);
        assert_eq!(MAINNET.fees[1].accepts, &[5_000, 1_000]);
        assert_eq!(MAINNET.every_accepted_marginal_fee(), vec![5_000, 1_000]);
        assert_eq!(MAINNET.epochs[1].spacing_s, 25);
    }

    #[test]
    fn accepted_fees_follow_the_clock_window_at_both_edges() {
        let t = &MAINNET;
        // Far before: only 5,000. Far after: phase 1 keeps 5,000 and adds 1,000.
        let before = unix_for(t, FEE_H - 20_000);
        assert_eq!(t.accepted_marginal_fees(before), vec![5_000]);
        assert_eq!(t.reserve_marginal_fee(before), 5_000);
        let after = unix_for(t, FEE_H + 20_000);
        let a = t.accepted_marginal_fees(after);
        assert!(a.contains(&5_000) && a.contains(&1_000));
        assert_eq!(t.reserve_marginal_fee(after), 5_000);
        // The edges: scan clock readings and check the window rule against height_bounds.
        let mut saw_both = false;
        let mut s = unix_for(t, FEE_H - 6_000);
        let end = unix_for(t, FEE_H + 6_000);
        while s < end {
            let b = t.height_bounds(s);
            let acc = t.accepted_marginal_fees(s);
            assert_eq!(acc.contains(&1_000), b.top >= FEE_H, "top edge at {s}");
            assert!(acc.contains(&5_000));
            saw_both |= acc.len() == 2;
            assert_eq!(
                acc.iter().max().copied().unwrap(),
                t.reserve_marginal_fee(s)
            );
            s += 600;
        }
        assert!(saw_both);
    }

    #[test]
    fn an_empty_window_accepts_no_fee() {
        let t = &MAINNET;
        assert!(t.accepted_marginal_fees(t.anchor.unix - 1).is_empty());
        assert_eq!(t.reserve_marginal_fee(t.anchor.unix - 1), 0);
    }

    #[test]
    fn phase_two_table_stops_accepting_5000_once_the_window_leaves_the_old_era() {
        const P2: Table = Table {
            epochs: MAINNET.epochs,
            fees: &[
                FeeEra {
                    from_height: 0,
                    builds: 5_000,
                    accepts: &[5_000],
                },
                FeeEra {
                    from_height: FEE_H,
                    builds: 1_000,
                    accepts: &[1_000],
                },
            ],
            anchor: MAINNET.anchor,
            seen_through: MAINNET.seen_through,
        };
        let before = unix_for(&P2, FEE_H - 20_000);
        assert_eq!(P2.accepted_marginal_fees(before), vec![5_000]);
        let after = unix_for(&P2, FEE_H + 20_000);
        assert_eq!(P2.accepted_marginal_fees(after), vec![1_000]);
    }

    // ---- the device's fee rule, against numbers worked out by hand (not through height_bounds) ----

    /// The nominal time the mainnet estimate reaches 3,590,000: the anchor (3,543,405 at
    /// 1,793,932,442), then 46,595 blocks at 25 s. (The block was mined at 1,795,101,932, 4,615 s
    /// later: the window covers the difference.)
    const T_F: i64 = 1_793_932_442 + 46_595 * 25;

    #[test]
    fn the_switch_time_is_the_hand_computed_one() {
        assert_eq!(T_F, 1_795_097_317);
        assert_eq!(MAINNET.height_at(T_F), FEE_H);
        assert_eq!(MAINNET.height_at(T_F - 25), FEE_H - 1);
    }

    #[test]
    fn a_1000_fee_is_refused_until_the_window_reaches_the_switch() {
        // At T_F - 120,000 s, 41,795 blocks of 25 s have passed since the anchor, so the slack is
        // 25 x (144 + ceil(41,795 / 100)) = 14,050 s, and the window
        // top sits 105,950 s (4,238 blocks) short of 3,590,000: only 5,000 passes.
        let early = T_F - 120_000;
        assert_eq!(MAINNET.slack(early), 25 * (144 + 418));
        assert!(MAINNET.fee_accepted(10_000, 2, early));
        assert!(!MAINNET.fee_accepted(2_000, 2, early));
        assert!(!MAINNET.fee_accepted(3_000, 3, early));
        // At T_F - 10,000 s the slack is 25 x (144 + 462) = 15,150 s: the top is past the switch,
        // and the window straddles it, so both rates pass (about 4 h of early acceptance).
        let straddle = T_F - 10_000;
        assert_eq!(MAINNET.slack(straddle), 25 * (144 + 462));
        assert!(MAINNET.fee_accepted(10_000, 2, straddle));
        assert!(MAINNET.fee_accepted(2_000, 2, straddle));
    }

    #[test]
    fn after_the_switch_both_rates_pass_and_nothing_else_does() {
        let late = T_F + 30 * 86_400;
        for actions in [0, 1, 2, 3, 7, 50] {
            let n = actions.max(2);
            assert!(MAINNET.fee_accepted(5_000 * n, actions, late), "5000 x {n}");
            assert!(MAINNET.fee_accepted(1_000 * n, actions, late), "1000 x {n}");
            for off in [
                3_000 * n,
                5_000 * n + 1,
                1_000 * n - 1,
                0,
                5_000 * (n + 1),
                1_000 * (n + 1),
            ] {
                assert!(
                    !MAINNET.fee_accepted(off, actions, late),
                    "{off} for {actions} actions"
                );
            }
        }
    }

    #[test]
    fn the_grace_floor_and_overflow_are_exact() {
        assert_eq!(conventional_fee(5_000, 0), Some(10_000));
        assert_eq!(conventional_fee(5_000, 1), Some(10_000));
        assert_eq!(conventional_fee(5_000, 2), Some(10_000));
        assert_eq!(conventional_fee(1_000, 3), Some(3_000));
        assert_eq!(conventional_fee(u64::MAX, 3), None);
        // An overflowing count is never accepted, whatever the fee.
        assert!(!MAINNET.fee_accepted(u64::MAX, u64::MAX, T_F + 86_400));
    }

    #[test]
    fn a_clock_before_the_anchor_accepts_no_fee() {
        assert!(!MAINNET.fee_accepted(10_000, 2, MAINNET.anchor.unix - 1));
    }

    #[test]
    fn the_fee_table_shape_is_checked() {
        assert!(fees_are_valid(MAINNET.fees));
        assert!(!fees_are_valid(&[]));
        let e = |from_height, builds, accepts: &'static [u64]| FeeEra {
            from_height,
            builds,
            accepts,
        };
        assert!(
            !fees_are_valid(&[e(1, 5_000, &[5_000])]),
            "first era not at 0"
        );
        assert!(
            !fees_are_valid(&[e(0, 5_000, &[1_000])]),
            "builds outside accepts"
        );
        assert!(!fees_are_valid(&[e(0, 0, &[0])]), "zero rate");
        assert!(!fees_are_valid(&[e(0, 5_000, &[])]), "nothing accepted");
        assert!(
            !fees_are_valid(&[e(0, 5_000, &[5_000]), e(0, 1_000, &[1_000])]),
            "heights not increasing"
        );
        assert!(fees_are_valid(&[
            e(0, 5_000, &[5_000]),
            e(9, 1_000, &[1_000])
        ]));
    }

    #[test]
    fn the_builder_rate_switches_at_the_target_height() {
        assert_eq!(MAINNET.builder_marginal_fee(0), 5_000);
        assert_eq!(MAINNET.builder_marginal_fee(FEE_H - 1), 5_000);
        assert_eq!(MAINNET.builder_marginal_fee(FEE_H), 1_000);
        assert_eq!(MAINNET.builder_marginal_fee(u32::MAX), 1_000);
    }

    #[test]
    fn the_estimate_is_one_rule_at_the_reserve_rate() {
        // One payee is its output and the change: two actions, what 8fd40a06 and 7ac245ad paid.
        assert_eq!(estimated_actions(0), 2);
        assert_eq!(estimated_actions(1), 2);
        assert_eq!(estimated_actions(2), 3);
        assert_eq!(estimated_actions(3), 4);
        assert_eq!(estimated_actions(40), 41);
        // Before and after the switch the reserve is 5,000 (5,000 stays accepted): 10,000 for one.
        assert_eq!(MAINNET.estimated_fee(T_F - 10 * 86_400, 1), Some(10_000));
        assert_eq!(MAINNET.estimated_fee(T_F + 30 * 86_400, 1), Some(10_000));
        assert_eq!(MAINNET.estimated_fee(T_F + 30 * 86_400, 2), Some(15_000));
        assert_eq!(MAINNET.estimated_fee(T_F + 30 * 86_400, 5), Some(30_000));
        // No window, no estimate.
        assert_eq!(MAINNET.estimated_fee(MAINNET.anchor.unix - 1, 1), None);
        // Once a table stops accepting 5,000, the estimate follows the reserve down.
        const LATER: Table = Table {
            epochs: MAINNET.epochs,
            fees: &[
                FeeEra {
                    from_height: 0,
                    builds: 5_000,
                    accepts: &[5_000],
                },
                FeeEra {
                    from_height: FEE_H,
                    builds: 1_000,
                    accepts: &[1_000],
                },
            ],
            anchor: MAINNET.anchor,
            seen_through: MAINNET.seen_through,
        };
        assert_eq!(LATER.estimated_fee(T_F + 30 * 86_400, 1), Some(2_000));
    }

    // F2 part 1: the builder's rule against LITERAL heights and values, written here and not read
    // back from the table, so a table that moves alone, or a rule that stops reading the era, fails.
    #[test]
    fn the_builder_pays_1000_only_with_permission_and_only_inside_the_era() {
        for (height, permitted, want) in [
            (3_589_999, true, 5_000),
            (3_590_000, true, 1_000),
            (3_590_001, true, 1_000),
            (u32::MAX, true, 1_000),
            (3_589_999, false, 5_000),
            (3_590_000, false, 5_000),
            (u32::MAX, false, 5_000),
            (0, true, 5_000),
        ] {
            assert_eq!(
                fee_rule_for(height, permitted),
                want,
                "{height} {permitted}"
            );
        }
    }

    #[test]
    fn the_permission_is_in_force_only_on_mainnet_with_a_height_the_target_reached() {
        for (mainnet, target, permitted, from, want) in [
            (true, 3_590_000, true, Some(3_590_000), true),
            (true, 3_589_999, true, Some(3_590_000), false),
            (true, 3_599_999, true, Some(3_600_000), false),
            (true, 3_600_000, true, Some(3_600_000), true),
            (true, 3_600_000, true, None, false),
            (true, 3_600_000, false, Some(0), false),
            (false, 3_600_000, true, Some(0), false),
        ] {
            assert_eq!(
                zip2009_in_force(mainnet, target, permitted, from),
                want,
                "{mainnet} {target} {permitted} {from:?}"
            );
        }
    }

    #[test]
    fn a_table_that_drops_the_legacy_fee_from_an_era_is_seen() {
        assert!(every_era_accepts(MAINNET.fees, 5_000));
        const DROPS: &[FeeEra] = &[
            FeeEra {
                from_height: 0,
                builds: 5_000,
                accepts: &[5_000],
            },
            FeeEra {
                from_height: 10,
                builds: 1_000,
                accepts: &[1_000],
            },
        ];
        assert!(!every_era_accepts(DROPS, 5_000));
        assert!(!every_era_accepts(DROPS, 1_000));
    }

    #[test]
    fn the_fee_at_the_boundary_is_marginal_times_max_of_two_and_actions() {
        for n in 1..=8u64 {
            assert_eq!(
                conventional_fee(fee_rule_for(3_589_999, true), n),
                Some(5_000 * n.max(2))
            );
            assert_eq!(
                conventional_fee(fee_rule_for(3_590_000, true), n),
                Some(1_000 * n.max(2))
            );
        }
    }
}
