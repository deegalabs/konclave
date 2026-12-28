//! What `konclave-signer build-payroll` says, in a form a program reads, when the wallet library
//! refuses a line's address because of its ZIP 316 expiry (#1053).
//!
//! The library decides (`check_recipient_expiry` in `zcash_client_backend`, on the build path); this
//! module only carries its answer across the process boundary. The signer writes it and the
//! coordinator reads it, so the status, the shape and the reason code live here, once, where both
//! are compiled from. No expiry rule of our own lives anywhere (decided 2026-11-18).

use serde::{Deserialize, Serialize};

/// The exit status of `build-payroll` when the library refused a line's address for its expiry.
/// Every other failure exits 1. The JSON line on stdout is what identifies the refusal: an older
/// signer never writes it, so a build that exits with this number and no such line is read as any
/// other failure.
pub const BUILD_EXIT_DESTINATION_EXPIRED: i32 = 4;

/// The reason code an answer carries for this refusal, beside the refusal codes of a destination's
/// verdict.
pub const DESTINATION_EXPIRED_REASON: &str = "destination_expired";

/// Which way the address's expiry stops the payment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Expiry {
    /// The address's expiry height or time has passed.
    Expired,
    /// The address is still valid, and expires before the transaction would: ZIP 316 forbids the
    /// payment rather than shortening the transaction's expiry, which would leak the destination.
    ExpiresTooSoon,
}

/// One refused line: its 0-based index in the payment request, which is the order of the spec's
/// lines (a single payment is line 0), and which way its expiry stops it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct DestinationExpired {
    pub line: usize,
    pub expiry: Expiry,
}

#[derive(Serialize, Deserialize)]
struct Wire {
    destination_expired: DestinationExpired,
}

impl DestinationExpired {
    /// The one JSON line the signer prints on stdout before it exits with
    /// [`BUILD_EXIT_DESTINATION_EXPIRED`].
    pub fn to_line(self) -> String {
        serde_json::to_string(&Wire {
            destination_expired: self,
        })
        .expect("a struct of two plain fields serializes")
    }

    /// The refusal, if the signer's stdout carries one. Only the last non-empty line is read, so a
    /// progress line printed before it changes nothing.
    pub fn from_stdout(stdout: &str) -> Option<Self> {
        let last = stdout.lines().rev().find(|l| !l.trim().is_empty())?;
        serde_json::from_str::<Wire>(last.trim())
            .ok()
            .map(|w| w.destination_expired)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_line_reads_back_as_itself() {
        for d in [
            DestinationExpired {
                line: 0,
                expiry: Expiry::Expired,
            },
            DestinationExpired {
                line: 2,
                expiry: Expiry::ExpiresTooSoon,
            },
        ] {
            assert_eq!(DestinationExpired::from_stdout(&d.to_line()), Some(d));
        }
    }

    #[test]
    fn the_wire_is_pinned() {
        // The coordinator and the signer can be deployed from different commits: the shape is a
        // contract, and this pins it.
        let d = DestinationExpired {
            line: 1,
            expiry: Expiry::ExpiresTooSoon,
        };
        assert_eq!(
            d.to_line(),
            r#"{"destination_expired":{"line":1,"expiry":"expires_too_soon"}}"#
        );
    }

    #[test]
    fn anything_else_is_not_the_refusal() {
        for s in [
            "",
            "wrote payroll PCZT (1 outputs) to /tmp/x",
            r#"{"signature_rejected":3}"#,
            r#"{"destination_expired":{"line":-1,"expiry":"expired"}}"#,
            r#"{"destination_expired":{"line":0,"expiry":"later"}}"#,
            "create_pczt_from_proposal: RecipientAddressExpiry { payment_index: 0, .. }",
        ] {
            assert_eq!(DestinationExpired::from_stdout(s), None, "{s}");
        }
    }

    #[test]
    fn a_line_printed_before_it_is_ignored() {
        let d = DestinationExpired {
            line: 0,
            expiry: Expiry::Expired,
        };
        assert_eq!(
            DestinationExpired::from_stdout(&format!("syncing\n{}\n", d.to_line())),
            Some(d)
        );
    }
}
