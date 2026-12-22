//! The one registry of sealed-format versions (#642), built like `domains.rs`: one list, [`ALL`],
//! and tests that walk it.
//!
//! A version names layout and algorithms together. It changes when an older reader would misread
//! or mishandle the new form. Writers take their `kind` from the constants here; a reader that
//! meets a newer version of a family it knows says so ([`UnsupportedFormat`], code `update`)
//! instead of calling the blob tampered or malformed.
//!
//! The raw box and the raw body (`lib.rs`) carry no version of their own: their container's
//! version says which primitive made them.

/// A family of sealed or stored forms.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Family {
    SignRequest,
    UfvkAnswer,
    VaultExport,
    VaultRecord,
    LocalStore,
    PrfWrap,
}

/// Every family with the word a caller outside Rust asks by. [`Family::name`] and
/// [`Family::from_name`] both read this table, so they cannot drift apart.
const NAMES: [(Family, &str); 6] = [
    (Family::SignRequest, "sign-request"),
    (Family::UfvkAnswer, "ufvk-answer"),
    (Family::VaultExport, "vault-export"),
    (Family::VaultRecord, "vault-record"),
    (Family::LocalStore, "local-store"),
    (Family::PrfWrap, "prf-wrap"),
];

/// The word a creation box carries where a device box carries its family name (ADR-0013
/// Amendment 3). It is not a family: creation boxes have no registry entry of their own.
pub const CREATION_FAMILY_WORD: &str = "creation";

impl Family {
    /// The name a caller outside Rust asks by: one fixed word per family.
    pub fn from_name(name: &str) -> Option<Family> {
        NAMES.iter().find(|(_, n)| *n == name).map(|(f, _)| *f)
    }

    /// The inverse of [`Family::from_name`].
    pub fn name(self) -> &'static str {
        NAMES
            .iter()
            .find(|(f, _)| *f == self)
            .map(|(_, n)| *n)
            .expect("every family is in NAMES")
    }
}

/// One version of a family: its number, the exact `kind` string that names it where the family
/// carries a `kind`, and what it is.
pub struct Version {
    pub number: u32,
    pub kind: Option<&'static str>,
    pub doc: &'static str,
}

/// What a family opens, what its writers produce, and the prefix of its `kind` strings.
pub struct Spec {
    pub family: Family,
    /// `kind` strings of a newer version are this prefix, then `-v`, then the number.
    pub kind_prefix: Option<&'static str>,
    pub versions: &'static [Version],
    /// The versions a writer emits today (a family may have several writers).
    pub produced: &'static [u32],
}

/// The request schema is named "v1" elsewhere (`RequestVersion::V1`, `sign_request`'s `V1_*`); the
/// registry numbers the wire format instead: plaintext is 0 and sealed is 1, so that "v1" schema
/// produces registry version 0 or 1.
///
/// Version 0 of the signing request: plaintext JSON, nothing sealed.
pub const SIGN_REQUEST_V0: &str = "net-sign-request";
/// Version 1: the request sealed in the hex envelope.
pub const SIGN_REQUEST_V1: &str = "net-sign-request-sealed";
/// Version 2: the sealed request with a bound plaintext (#821).
pub const SIGN_REQUEST_V2: &str = "net-sign-request-v2";
/// Version 1 of the viewing-key answer: the hex envelope (version 0 is plaintext, with no kind).
pub const UFVK_V1: &str = "konclave-ufvk-sealed";

const fn v(number: u32, kind: Option<&'static str>, doc: &'static str) -> Version {
    Version { number, kind, doc }
}

/// Every family.
pub const ALL: [Spec; 6] = [
    Spec {
        family: Family::SignRequest,
        kind_prefix: Some("net-sign-request"),
        versions: &[
            v(0, Some(SIGN_REQUEST_V0), "plaintext JSON request"),
            v(
                1,
                Some(SIGN_REQUEST_V1),
                "request sealed in the hex envelope",
            ),
            v(
                2,
                Some(SIGN_REQUEST_V2),
                "sealed request, base64, bound plaintext",
            ),
        ],
        produced: &[0, 1, 2],
    },
    Spec {
        family: Family::UfvkAnswer,
        kind_prefix: Some("konclave-ufvk-sealed"),
        versions: &[
            v(0, None, "plaintext JSON answer, no kind"),
            v(1, Some(UFVK_V1), "answer sealed in the hex envelope"),
        ],
        // 0 is still written for a vault before protocol 3 with no device to seal to.
        produced: &[0, 1],
    },
    Spec {
        family: Family::VaultExport,
        kind_prefix: None,
        versions: &[
            v(
                1,
                None,
                "share and secret sealed, metadata in clear (read only)",
            ),
            v(2, None, "the whole payload under the passphrase"),
        ],
        produced: &[2],
    },
    Spec {
        family: Family::VaultRecord,
        kind_prefix: None,
        versions: &[v(
            1,
            None,
            "record sealed under the passphrase; `v` absent means 1",
        )],
        produced: &[1],
    },
    Spec {
        family: Family::LocalStore,
        kind_prefix: None,
        versions: &[v(1, None, "`{v:1, iv, ct}` under a key from S")],
        produced: &[1],
    },
    Spec {
        family: Family::PrfWrap,
        kind_prefix: None,
        versions: &[v(1, None, "PRF-derived wrap; `v` absent means 1")],
        produced: &[1],
    },
];

/// The spec of one family.
pub fn spec(family: Family) -> &'static Spec {
    ALL.iter()
        .find(|s| s.family == family)
        .expect("every family is in ALL")
}

/// What a `kind` string says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Known {
        family: Family,
        version: u32,
    },
    /// A family we know, at a version above the ones we open.
    Newer {
        family: Family,
    },
    NotOurs,
}

/// Read a `kind` strictly: the legacy exact strings, or `<prefix>-v<N>` with `N` canonical decimal
/// (no sign, no leading zero), at least 2 and fitting a `u32`. Anything else is not ours.
pub fn parse_kind(kind: &str) -> Kind {
    for s in &ALL {
        if let Some(ver) = s.versions.iter().find(|x| x.kind == Some(kind)) {
            return Kind::Known {
                family: s.family,
                version: ver.number,
            };
        }
        let Some(prefix) = s.kind_prefix else {
            continue;
        };
        let Some(digits) = kind.strip_prefix(prefix).and_then(|r| r.strip_prefix("-v")) else {
            continue;
        };
        let canonical = !digits.is_empty()
            && digits.bytes().all(|b| b.is_ascii_digit())
            && !digits.starts_with('0');
        match digits.parse::<u32>() {
            Ok(n) if canonical && n >= 2 && n > highest(s) => {
                return Kind::Newer { family: s.family }
            }
            _ => {}
        }
    }
    Kind::NotOurs
}

/// The one rule of "a newer kind of this family means update": true when `got` is a version of
/// `family` above the ones we open. Both readers (the signing request and the envelope) decide
/// from the clear kind with this, before anything else is read.
pub fn is_newer_of(got: &str, family: Family) -> bool {
    matches!(parse_kind(got), Kind::Newer { family: f } if f == family)
}

fn highest(s: &Spec) -> u32 {
    s.versions.iter().map(|x| x.number).max().unwrap_or(0)
}

/// Whether this build opens a version of a family.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Support {
    Open,
    Newer,
    Unknown,
}

pub fn support(family: Family, version: u32) -> Support {
    let s = spec(family);
    if s.versions.iter().any(|x| x.number == version) {
        Support::Open
    } else if version > highest(s) {
        Support::Newer
    } else {
        Support::Unknown
    }
}

impl Support {
    pub fn name(self) -> &'static str {
        match self {
            Support::Open => "open",
            Support::Newer => "newer",
            Support::Unknown => "unknown",
        }
    }
}

/// The answer of [`support`] for a family named by a caller outside Rust: "open", "newer" or
/// "unknown" (also for a family this build does not have).
pub fn support_by_name(family: &str, version: u32) -> &'static str {
    Family::from_name(family)
        .map_or(Support::Unknown, |f| support(f, version))
        .name()
}

/// The answer of [`support_by_name`] for a version as a caller outside Rust holds it: a number of
/// unknown shape, or none. Anything that is not a whole number in `0..=u32::MAX` (a fraction, a
/// negative, NaN, infinity, a number past `u32`, a string, nothing) is "unknown", never read as
/// another version.
pub fn support_by_number(family: &str, version: Option<f64>) -> &'static str {
    match version {
        Some(n) if n.fract() == 0.0 && (0.0..=f64::from(u32::MAX)).contains(&n) => {
            support_by_name(family, n as u32)
        }
        _ => Support::Unknown.name(),
    }
}

/// The versions a writer of a family named by a caller outside Rust emits today; empty for a family
/// this build does not have.
pub fn produced_by_name(family: &str) -> &'static [u32] {
    Family::from_name(family).map_or(&[], |f| spec(f).produced)
}

/// The refusal for a form made by a newer Konclave. Its code is `update`; it is never "tampered",
/// "wrong passphrase" or "malformed".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnsupportedFormat;

impl UnsupportedFormat {
    pub const CODE: &'static str = "update";
    pub const TEXT: &'static str =
        "made by a newer version of Konclave; update Konclave to read it";
}

impl std::fmt::Display for UnsupportedFormat {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(Self::TEXT)
    }
}

impl std::error::Error for UnsupportedFormat {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_higher_version_of_a_known_kind_is_newer() {
        let n = Kind::Newer {
            family: Family::SignRequest,
        };
        assert_eq!(parse_kind("net-sign-request-v3"), n);
        assert_eq!(parse_kind("net-sign-request-v4294967295"), n);
        assert_eq!(
            parse_kind("konclave-ufvk-sealed-v2"),
            Kind::Newer {
                family: Family::UfvkAnswer
            }
        );
    }

    #[test]
    fn near_misses_are_not_ours() {
        for k in [
            "net-sign-request-v0",
            "net-sign-request-v1",
            "net-sign-request-v02",
            "net-sign-request-v",
            "net-sign-request-v2x",
            "net-sign-request-V2",
            "net-sign-request-v+3",
            "net-sign-request-v03",
            "net-sign-request-V3",
            "net-sign-request-v 3",
            "net-sign-request-v-3",
            "net-sign-request-v٣",
            "konclave-ufvk-sealed-v02",
            "konclave-ufvk-sealed-v03",
            "konclave-ufvk-sealed-V2",
            "konclave-ufvk-sealed-v+2",
            "net-sign-request-v4294967296",
            "konclave-ufvk-sealed-v1",
            "konclave-ufvk-sealed-v0",
            "net-sign-response",
            "",
        ] {
            assert_eq!(parse_kind(k), Kind::NotOurs, "{k}");
        }
    }

    #[test]
    fn the_legacy_strings_are_distinct_versions() {
        let k = |f, version| Kind::Known { family: f, version };
        assert_eq!(parse_kind("net-sign-request"), k(Family::SignRequest, 0));
        assert_eq!(
            parse_kind("net-sign-request-sealed"),
            k(Family::SignRequest, 1)
        );
        assert_eq!(parse_kind("net-sign-request-v2"), k(Family::SignRequest, 2));
        assert_eq!(parse_kind("konclave-ufvk-sealed"), k(Family::UfvkAnswer, 1));
    }

    #[test]
    fn the_walk_of_all_is_written_by_hand() {
        let want: [(Family, &[u32], &[u32]); 6] = [
            (Family::SignRequest, &[0, 1, 2], &[0, 1, 2]),
            (Family::UfvkAnswer, &[0, 1], &[0, 1]),
            (Family::VaultExport, &[1, 2], &[2]),
            (Family::VaultRecord, &[1], &[1]),
            (Family::LocalStore, &[1], &[1]),
            (Family::PrfWrap, &[1], &[1]),
        ];
        assert_eq!(ALL.len(), want.len());
        for (family, opened, produced) in want {
            let s = spec(family);
            let got: Vec<u32> = s.versions.iter().map(|x| x.number).collect();
            assert_eq!(got, opened, "{family:?}");
            assert_eq!(s.produced, produced, "{family:?}");
            let top = *opened.last().unwrap();
            for ver in s.versions {
                assert!(!ver.doc.is_empty(), "{family:?} {}", ver.number);
                assert_eq!(support(family, ver.number), Support::Open);
            }
            assert!(s.produced.iter().all(|p| opened.contains(p)));
            assert_eq!(support(family, top + 1), Support::Newer, "{family:?}");
        }
        assert_eq!(support(Family::VaultExport, 0), Support::Unknown);
        assert_eq!(support(Family::VaultRecord, 0), Support::Unknown);
    }

    #[test]
    fn a_kind_names_its_own_version_and_nothing_else() {
        for s in &ALL {
            for ver in s.versions {
                if let Some(kind) = ver.kind {
                    let want = Kind::Known {
                        family: s.family,
                        version: ver.number,
                    };
                    assert_eq!(parse_kind(kind), want, "{kind}");
                }
            }
        }
    }

    #[test]
    fn a_family_name_round_trips_for_every_family() {
        assert_eq!(NAMES.len(), ALL.len());
        for s in &ALL {
            let name = s.family.name();
            assert_eq!(Family::from_name(name), Some(s.family), "{name}");
        }
        assert_eq!(Family::SignRequest.name(), "sign-request");
        assert_eq!(Family::PrfWrap.name(), "prf-wrap");
        assert_eq!(Family::from_name(CREATION_FAMILY_WORD), None);
        // A name is the whole word: no prefix, extension or case variant of one is a family.
        for near in ["", "sign", "sign-request-v3", "Sign-Request", "prf-wrap "] {
            assert_eq!(Family::from_name(near), None, "{near:?}");
        }
    }

    #[test]
    fn a_caller_outside_rust_asks_by_name() {
        assert_eq!(support_by_name("vault-export", 1), "open");
        assert_eq!(support_by_name("vault-export", 2), "open");
        assert_eq!(support_by_name("vault-export", 3), "newer");
        assert_eq!(support_by_name("vault-export", 0), "unknown");
        assert_eq!(support_by_name("vault-record", 2), "newer");
        assert_eq!(support_by_name("no-such-family", 1), "unknown");
        for s in &ALL {
            assert!(ALL.iter().filter(|o| o.family == s.family).count() == 1);
        }
        for n in [
            "sign-request",
            "ufvk-answer",
            "vault-export",
            "vault-record",
            "local-store",
            "prf-wrap",
        ] {
            assert!(Family::from_name(n).is_some(), "{n}");
        }
    }

    #[test]
    fn the_binding_answers_unknown_outside_the_version_range() {
        let p = 2f64.powi(32);
        for v in [
            Some(p + 2.0),
            Some(p + 1.0),
            Some(-4_294_967_294.0),
            Some(2.7),
            Some(-1.0),
            Some(f64::NAN),
            Some(f64::INFINITY),
            Some(f64::NEG_INFINITY),
            Some(1e20),
            None,
        ] {
            assert_eq!(support_by_number("vault-export", v), "unknown", "{v:?}");
        }
        assert_eq!(support_by_number("vault-export", Some(2.0)), "open");
        assert_eq!(support_by_number("vault-export", Some(3.0)), "newer");
        assert_eq!(
            support_by_number("vault-export", Some(f64::from(u32::MAX))),
            "newer"
        );
        assert_eq!(produced_by_name("vault-export"), &[2]);
        assert_eq!(produced_by_name("vault-record"), &[1]);
        assert!(produced_by_name("no-such-family").is_empty());
    }

    #[test]
    fn the_refusal_has_a_fixed_code_and_text() {
        assert_eq!(UnsupportedFormat::CODE, "update");
        assert_eq!(UnsupportedFormat.to_string(), UnsupportedFormat::TEXT);
    }
}
