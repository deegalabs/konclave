//! The Proposal state machine (spec LOGICA_E_REGRAS §6) - modeled explicitly and
//! auditable, never implicit. Applies to both single payments and payroll.
//!
//! ```text
//! draft ─propose→ awaiting ─quorum→ ready ─broadcast→ sent ─confirm→ confirmed
//!                      │
//!                      ├─refusal makes quorum unreachable→ rejected
//!                      ├─expire→ expired
//!                      └─cancel (proposer only)→ cancelled
//! ```
//! Rules: the proposer counts as the 1st approval; approvals needed = `t`; a member
//! cannot both approve and refuse; approval/refusal are idempotent; if refusals make
//! `t` unreachable the proposal is auto-`Rejected`.

use std::collections::BTreeSet;

/// A member is identified by their communication public key (hex).
pub type MemberId = String;

/// The nine states of a proposal.
///
/// **One named exception to "terminal admits no transition":** a proposal that reads `Superseded` or
/// `Expired` goes to `Sent` when a send of it is found mined (so does a `Ready` one, which is no
/// exception). On the local bridge those are the only source states; the hosted coordinator
/// promotes from any state but `sent` (it has `pending` and `refused`, and no `Superseded`). A
/// payment that went out is sent, whatever the book said. It is not a method of [`Proposal`]: the send record decides it
/// (`send_record::promote_from`), and the stores write it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProposalState {
    Draft,
    Awaiting,
    Ready,
    Sent,
    Confirmed,
    Rejected,
    Expired,
    Cancelled,
    /// Invalidated by multi-device reconciliation: the on-chain spendable can no longer fund this
    /// proposal's reservation (another device already spent those notes). On-chain wins (§8). This
    /// is distinct from `Cancelled` (a proposer choice) and `Expired` (a deadline) - it records
    /// that the chain, not a person or the clock, ended the proposal.
    Superseded,
}

impl ProposalState {
    /// Terminal states admit no further transitions, with the one exception named on
    /// [`ProposalState`]: `Superseded` and `Expired` go to `Sent` when their send is found mined.
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            ProposalState::Confirmed
                | ProposalState::Rejected
                | ProposalState::Expired
                | ProposalState::Cancelled
                | ProposalState::Superseded
        )
    }

    /// States shown in the "pending proposals" list (spec §6.7).
    pub fn is_open(self) -> bool {
        matches!(
            self,
            ProposalState::Awaiting | ProposalState::Ready | ProposalState::Sent
        )
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum ProposalError {
    /// Quorum threshold is invalid (must be 1 ≤ t ≤ n).
    InvalidQuorum { threshold: u16, total: u16 },
    /// The action isn't allowed from the current state.
    WrongState { state: ProposalState },
    /// Only the proposer may cancel.
    NotProposer,
    /// A member tried to both approve and refuse.
    ConflictingVote { member: MemberId },
}

impl std::fmt::Display for ProposalError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ProposalError::InvalidQuorum { threshold, total } => {
                write!(f, "invalid quorum {threshold}-of-{total}")
            }
            ProposalError::WrongState { state } => {
                write!(f, "action not allowed while proposal is {state:?}")
            }
            ProposalError::NotProposer => write!(f, "only the proposer can cancel this proposal"),
            ProposalError::ConflictingVote { member } => {
                write!(f, "member {member} already voted the other way")
            }
        }
    }
}

impl std::error::Error for ProposalError {}

/// A t-of-n quorum, fixed at vault creation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Quorum {
    pub threshold: u16,
    pub total: u16,
}

impl Quorum {
    pub fn new(threshold: u16, total: u16) -> Result<Self, ProposalError> {
        if threshold == 0 || threshold > total {
            Err(ProposalError::InvalidQuorum { threshold, total })
        } else {
            Ok(Quorum { threshold, total })
        }
    }
}

/// Whether a proposal's deadline has passed at `now_unix` (both unix seconds): the ONE reading of
/// the deadline second. The second the deadline names still belongs to the approval; the next one
/// does not. The coordinator's state and every check a send makes read it here; the store's queries
/// say the same `expiry_unix < now` in SQL, pinned to this by a test, and the screen's
/// `expiredByClock` (ui/src/desk.ts) reads it in whole seconds the same way.
pub fn past_deadline(expiry_unix: i64, now_unix: i64) -> bool {
    expiry_unix < now_unix
}

/// Where the votes leave a proposal that is still open (#575): the ONE quorum rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// Still collecting votes.
    Pending,
    /// Approvals reached the threshold.
    Ready,
    /// Refusals left fewer possible approvers than the threshold.
    Refused,
    /// The deadline passed with neither.
    Expired,
}

/// Decide an open proposal from its COUNTED votes. Both lifecycles call this - the coordinator's
/// (`HelperProposal::recompute`) and the local bridge's ([`Proposal::approve`] / [`Proposal::refuse`])
/// - so the threshold arithmetic exists once (CLAUDE.md §11). Before #575 each wrote its own.
///
/// ORDER MATTERS, and it is not chronological: refusal is decided BEFORE expiry. A refusal is a
/// decision the group made, an expiry a deadline nobody met; when both hold, the record reports the
/// decision (#328). Refusal is derived from the count every time, so a withdrawn refusal moves a
/// proposal back out of it (#369).
///
/// A zero threshold or total never decides anything: such a record is malformed, and reading it as
/// approved would be the one wrong answer.
pub fn decide(
    approvals: usize,
    refusals: usize,
    threshold: u16,
    total: u16,
    expired: bool,
) -> Decision {
    let threshold = usize::from(threshold);
    let total = usize::from(total);
    if total > 0 && threshold > 0 && total.saturating_sub(refusals) < threshold {
        return Decision::Refused;
    }
    if expired {
        return Decision::Expired;
    }
    if threshold > 0 && approvals >= threshold {
        Decision::Ready
    } else {
        Decision::Pending
    }
}

/// A proposal and its collected votes.
#[derive(Debug, Clone)]
pub struct Proposal {
    proposer: MemberId,
    quorum: Quorum,
    approvals: BTreeSet<MemberId>,
    refusals: BTreeSet<MemberId>,
    state: ProposalState,
}

impl Proposal {
    /// Propose (the 1st signature). The proposer counts as the first approval; if the
    /// quorum is 1 the proposal is immediately `Ready` (spec §3.2).
    pub fn propose(proposer: MemberId, quorum: Quorum) -> Self {
        let mut approvals = BTreeSet::new();
        approvals.insert(proposer.clone());
        let state = match decide(approvals.len(), 0, quorum.threshold, quorum.total, false) {
            Decision::Ready => ProposalState::Ready,
            _ => ProposalState::Awaiting,
        };
        Proposal {
            proposer,
            quorum,
            approvals,
            refusals: BTreeSet::new(),
            state,
        }
    }

    /// Rehydrate from persisted parts (store boundary). The stored state is trusted;
    /// further changes still go through the guarded transition methods.
    pub fn from_parts(
        proposer: MemberId,
        quorum: Quorum,
        approvals: BTreeSet<MemberId>,
        refusals: BTreeSet<MemberId>,
        state: ProposalState,
    ) -> Self {
        Proposal {
            proposer,
            quorum,
            approvals,
            refusals,
            state,
        }
    }

    /// Members who have approved, sorted.
    pub fn approved_by(&self) -> Vec<MemberId> {
        self.approvals.iter().cloned().collect()
    }

    /// Members who have refused, sorted.
    pub fn refused_by(&self) -> Vec<MemberId> {
        self.refusals.iter().cloned().collect()
    }

    pub fn state(&self) -> ProposalState {
        self.state
    }
    pub fn quorum(&self) -> Quorum {
        self.quorum
    }
    pub fn proposer(&self) -> &str {
        &self.proposer
    }
    /// Approvals collected so far.
    pub fn approvals(&self) -> usize {
        self.approvals.len()
    }
    /// Approvals still required to reach the quorum.
    pub fn remaining(&self) -> u16 {
        (self.quorum.threshold as usize).saturating_sub(self.approvals.len()) as u16
    }

    /// A member approves. Idempotent; conflicts with a prior refusal are rejected.
    pub fn approve(&mut self, member: MemberId) -> Result<(), ProposalError> {
        if self.state != ProposalState::Awaiting {
            return Err(ProposalError::WrongState { state: self.state });
        }
        if self.refusals.contains(&member) {
            return Err(ProposalError::ConflictingVote { member });
        }
        self.approvals.insert(member); // idempotent
        self.settle();
        Ok(())
    }

    /// A member refuses. If refusals make the quorum unreachable, the proposal is
    /// auto-`Rejected` (spec §6.3): unreachable when `n − refusals < t`.
    pub fn refuse(&mut self, member: MemberId) -> Result<(), ProposalError> {
        if self.state != ProposalState::Awaiting {
            return Err(ProposalError::WrongState { state: self.state });
        }
        if self.approvals.contains(&member) {
            return Err(ProposalError::ConflictingVote { member });
        }
        self.refusals.insert(member); // idempotent
        self.settle();
        Ok(())
    }

    /// Broadcast a ready proposal to the network.
    pub fn broadcast(&mut self) -> Result<(), ProposalError> {
        self.transition(ProposalState::Ready, ProposalState::Sent)
    }

    /// Mark a sent proposal confirmed on-chain (driven by sync).
    pub fn confirm(&mut self) -> Result<(), ProposalError> {
        self.transition(ProposalState::Sent, ProposalState::Confirmed)
    }

    /// Expire an awaiting or ready proposal (caller decides based on trusted, chain-derived time).
    /// This is what [`decide`] answers once the deadline has passed: `Expired` before `Ready`. Any
    /// other state does not move (a draft, sent, confirmed or otherwise closed proposal).
    ///
    /// This method does not know about held sends. The store's sweep (`Store::expire_due`) keeps a
    /// ready proposal whose send is on record and not settled out of it; a caller that expires a
    /// ready proposal itself must do the same.
    pub fn expire(&mut self) -> Result<(), ProposalError> {
        match self.state {
            ProposalState::Awaiting | ProposalState::Ready => {
                self.state = ProposalState::Expired;
                Ok(())
            }
            state => Err(ProposalError::WrongState { state }),
        }
    }

    /// Cancel - only the proposer, only while awaiting.
    pub fn cancel(&mut self, by: &str) -> Result<(), ProposalError> {
        if by != self.proposer {
            return Err(ProposalError::NotProposer);
        }
        self.transition(ProposalState::Awaiting, ProposalState::Cancelled)
    }

    /// Move an awaiting proposal to where its votes leave it, through [`decide`]. The bridge has no
    /// clock of its own here (expiry is [`Proposal::expire`], driven by its caller).
    fn settle(&mut self) {
        let d = decide(
            self.approvals.len(),
            self.refusals.len(),
            self.quorum.threshold,
            self.quorum.total,
            false,
        );
        self.state = match d {
            Decision::Ready => ProposalState::Ready,
            Decision::Refused => ProposalState::Rejected,
            Decision::Pending | Decision::Expired => ProposalState::Awaiting,
        };
    }

    fn transition(&mut self, from: ProposalState, to: ProposalState) -> Result<(), ProposalError> {
        if self.state == from {
            self.state = to;
            Ok(())
        } else {
            Err(ProposalError::WrongState { state: self.state })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(t: u16, n: u16) -> Quorum {
        Quorum::new(t, n).unwrap()
    }

    #[test]
    fn quorum_rejects_invalid() {
        assert!(Quorum::new(0, 3).is_err()); // t must be >= 1
        assert!(Quorum::new(4, 3).is_err()); // t must be <= n
        assert!(Quorum::new(2, 3).is_ok());
    }

    #[test]
    fn propose_counts_proposer_as_first_approval() {
        let p = Proposal::propose("alice".into(), q(2, 3));
        assert_eq!(p.state(), ProposalState::Awaiting);
        assert_eq!(p.approvals(), 1);
        assert_eq!(p.remaining(), 1);
    }

    #[test]
    fn quorum_of_one_is_immediately_ready() {
        let p = Proposal::propose("alice".into(), q(1, 3));
        assert_eq!(p.state(), ProposalState::Ready);
        assert_eq!(p.remaining(), 0);
    }

    #[test]
    fn reaching_quorum_becomes_ready() {
        let mut p = Proposal::propose("alice".into(), q(2, 3));
        p.approve("bob".into()).unwrap();
        assert_eq!(p.state(), ProposalState::Ready);
    }

    #[test]
    fn double_approval_is_idempotent() {
        let mut p = Proposal::propose("alice".into(), q(3, 3));
        p.approve("bob".into()).unwrap();
        p.approve("bob".into()).unwrap(); // no double count
        assert_eq!(p.approvals(), 2);
        assert_eq!(p.state(), ProposalState::Awaiting);
    }

    #[test]
    fn cannot_approve_and_refuse() {
        let mut p = Proposal::propose("alice".into(), q(2, 3));
        p.refuse("bob".into()).unwrap();
        assert_eq!(
            p.approve("bob".into()),
            Err(ProposalError::ConflictingVote {
                member: "bob".into()
            })
        );
    }

    #[test]
    fn refusal_making_quorum_unreachable_rejects() {
        // 2-of-3: one refusal still leaves 2 possible approvals (reachable). A second
        // refusal leaves only 1 possible => unreachable => Rejected.
        let mut p = Proposal::propose("alice".into(), q(2, 3));
        p.refuse("bob".into()).unwrap();
        assert_eq!(p.state(), ProposalState::Awaiting);
        p.refuse("carol".into()).unwrap();
        assert_eq!(p.state(), ProposalState::Rejected);
    }

    #[test]
    fn single_refusal_can_reject_when_margin_is_zero() {
        // 3-of-3: any refusal makes the quorum unreachable immediately.
        let mut p = Proposal::propose("alice".into(), q(3, 3));
        p.refuse("bob".into()).unwrap();
        assert_eq!(p.state(), ProposalState::Rejected);
    }

    #[test]
    fn full_happy_path() {
        let mut p = Proposal::propose("alice".into(), q(2, 3));
        p.approve("bob".into()).unwrap();
        assert_eq!(p.state(), ProposalState::Ready);
        p.broadcast().unwrap();
        assert_eq!(p.state(), ProposalState::Sent);
        p.confirm().unwrap();
        assert_eq!(p.state(), ProposalState::Confirmed);
    }

    #[test]
    fn from_parts_rehydrates_and_transitions() {
        // Rebuild an Awaiting 2-of-3 with the proposer's approval, then a 2nd approval
        // reaches quorum - proving stored state feeds back into the state machine.
        let mut approvals = BTreeSet::new();
        approvals.insert("alice".to_string());
        let mut p = Proposal::from_parts(
            "alice".into(),
            q(2, 3),
            approvals,
            BTreeSet::new(),
            ProposalState::Awaiting,
        );
        assert_eq!(p.approved_by(), vec!["alice".to_string()]);
        p.approve("bob".into()).unwrap();
        assert_eq!(p.state(), ProposalState::Ready);
        assert_eq!(
            p.approved_by(),
            vec!["alice".to_string(), "bob".to_string()]
        );
    }

    #[test]
    fn cancel_only_by_proposer() {
        let mut p = Proposal::propose("alice".into(), q(2, 3));
        assert_eq!(p.cancel("bob"), Err(ProposalError::NotProposer));
        p.cancel("alice").unwrap();
        assert_eq!(p.state(), ProposalState::Cancelled);
    }

    #[test]
    fn no_transitions_from_terminal_states() {
        let mut p = Proposal::propose("alice".into(), q(1, 3)); // Ready
        p.broadcast().unwrap();
        p.confirm().unwrap(); // Confirmed (terminal)
        assert!(p.state().is_terminal());
        assert!(matches!(
            p.approve("bob".into()),
            Err(ProposalError::WrongState { .. })
        ));
        assert!(matches!(
            p.broadcast(),
            Err(ProposalError::WrongState { .. })
        ));
        assert!(matches!(p.expire(), Err(ProposalError::WrongState { .. })));
        assert!(matches!(
            p.cancel("alice"),
            Err(ProposalError::WrongState { .. })
        ));
    }

    #[test]
    fn cannot_broadcast_before_ready() {
        let mut p = Proposal::propose("alice".into(), q(2, 3)); // Awaiting
        assert!(matches!(
            p.broadcast(),
            Err(ProposalError::WrongState { .. })
        ));
    }

    #[test]
    fn expire_from_an_open_state_agrees_with_decide_and_a_closed_one_stays() {
        // `decide` answers Expired before Ready, so a payment at quorum past its deadline expires.
        assert_eq!(decide(1, 0, 1, 3, true), Decision::Expired);
        let mut ready = Proposal::propose("alice".into(), q(1, 3)); // Ready
        ready.expire().unwrap();
        assert_eq!(ready.state(), ProposalState::Expired);
        let mut awaiting = Proposal::propose("alice".into(), q(2, 3));
        awaiting.expire().unwrap();
        assert_eq!(awaiting.state(), ProposalState::Expired);
        // A payment already sent, or expired, does not move.
        let mut sent = Proposal::propose("alice".into(), q(1, 3));
        sent.broadcast().unwrap();
        assert!(matches!(
            sent.expire(),
            Err(ProposalError::WrongState { .. })
        ));
        assert_eq!(sent.state(), ProposalState::Sent);
        assert!(matches!(
            ready.expire(),
            Err(ProposalError::WrongState { .. })
        ));
    }

    /// #575: the one quorum rule, with the ordering the coordinator depends on.
    #[test]
    fn decide_reports_refusal_before_expiry_and_needs_a_real_quorum() {
        assert_eq!(decide(1, 0, 2, 3, false), Decision::Pending);
        assert_eq!(decide(2, 0, 2, 3, false), Decision::Ready);
        assert_eq!(decide(0, 2, 2, 3, false), Decision::Refused);
        // Refused AND past the deadline: the decision wins (#328).
        assert_eq!(decide(0, 2, 2, 3, true), Decision::Refused);
        assert_eq!(decide(1, 1, 2, 3, true), Decision::Expired);
        // Approved AND past the deadline: expired, as the coordinator always read it.
        assert_eq!(decide(2, 0, 2, 3, true), Decision::Expired);
        // A malformed quorum is never approved.
        assert_eq!(decide(5, 0, 0, 3, false), Decision::Pending);
        assert_eq!(
            decide(5, 0, 2, 0, false),
            Decision::Ready,
            "no total: refusal cannot be judged, approval can"
        );
    }
}
