//! The hybrid box is sealed and opened in `konclave-seal/src/hybrid.rs` only (ADR-0013
//! Amendment 3, key commitment rule (a)). A caller of `xwing_box::seal` or `xwing_box::open`
//! elsewhere is a second writer of the box, or an opener that skips the commitment check; and the
//! envelope openers (`xwing_open_*`) are called from that file alone, under their own names.
//!
//! The scan reads every crate beside this one and under `crates/`, comment lines removed, except
//! `crates/xwing-box` itself (the box) and the two files that may name it: `hybrid.rs`, and the
//! module's vector runner `konclave-wasm/src/hybrid_kat.rs` (slice 3b-2).

use std::path::{Path, PathBuf};

const ALLOWED_BOX_CALLERS: [&str; 2] = [
    "konclave-seal/src/hybrid.rs",
    "konclave-wasm/src/hybrid_kat.rs",
];
const HOME: &str = "konclave-seal/src/hybrid.rs";

fn without_comments(text: &str) -> String {
    text.lines()
        .filter(|l| !l.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n")
}

fn words(s: &str) -> Vec<&str> {
    s.split(|c: char| !(c.is_alphanumeric() || c == '_'))
        .filter(|w| !w.is_empty())
        .collect()
}

/// What in `text` reaches the box other than through its types: a path to `open`, `seal` or `kat`,
/// a brace import of one of them, or the crate renamed.
fn box_uses(text: &str) -> Vec<String> {
    let text = without_comments(text);
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut found = vec![];
    for needle in ["xwing_box::open", "xwing_box::seal", "xwing_box::kat"] {
        if flat.contains(needle) {
            found.push(needle.to_string());
        }
    }
    let mut rest = flat.as_str();
    while let Some(at) = rest.find("xwing_box::{") {
        let tail = &rest[at + "xwing_box::{".len()..];
        let group = &tail[..tail.find('}').unwrap_or(tail.len())];
        for w in words(group) {
            if matches!(w, "open" | "seal" | "kat") {
                found.push(format!("xwing_box::{{{w}}}"));
            }
        }
        rest = tail;
    }
    for alias in ["xwing_box as", "xwing_box::{self as", "xwing_box::{self,"] {
        if flat.contains(alias) {
            found.push(alias.to_string());
        }
    }
    found
}

/// What in `text` names an envelope opener: the name itself, or an `as` alias of it.
fn opener_uses(text: &str) -> Vec<String> {
    let flat: String = without_comments(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut found = vec![];
    let ws = words(&flat);
    for (i, w) in ws.iter().enumerate() {
        if w.starts_with("xwing_open_") {
            found.push((*w).to_string());
            if ws.get(i + 1) == Some(&"as") {
                found.push(format!("{w} as {}", ws.get(i + 2).unwrap_or(&"?")));
            }
        }
    }
    found
}

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    for e in std::fs::read_dir(dir).unwrap_or_else(|_| panic!("{dir:?}")) {
        let p = e.unwrap().path();
        if p.is_dir() {
            walk(&p, out);
        } else if p.extension().is_some_and(|x| x == "rs") {
            out.push(p);
        }
    }
}

fn sources() -> Vec<(String, String)> {
    let here = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut dirs = vec![];
    for root in [here.join(".."), here.join("../crates")] {
        let Ok(rd) = std::fs::read_dir(&root) else {
            continue;
        };
        for e in rd {
            let p = e.unwrap().path();
            let is_the_box = p.file_name().is_some_and(|n| n == "xwing-box");
            if !is_the_box && p.join("Cargo.toml").is_file() && p.join("src").is_dir() {
                dirs.push(p.join("src"));
            }
        }
    }
    for must in [
        "konclave-seal",
        "konclave-wasm",
        "orchestrator",
        "helper-server",
        "konclave-signer",
    ] {
        assert!(
            dirs.iter().any(|d| d.to_string_lossy().contains(must)),
            "the scan reads {must}"
        );
    }
    let mut files = vec![];
    for d in &dirs {
        walk(d, &mut files);
    }
    files
        .into_iter()
        .map(|f| {
            let text = std::fs::read_to_string(&f).unwrap();
            (f.to_string_lossy().replace('\\', "/"), text)
        })
        .collect()
}

#[test]
fn the_box_is_sealed_and_opened_in_hybrid_rs_only() {
    let all = sources();
    assert!(
        all.iter().any(|(n, _)| n.ends_with(HOME)),
        "the home is read"
    );
    let mut offenders = vec![];
    for (name, text) in &all {
        if ALLOWED_BOX_CALLERS.iter().any(|a| name.ends_with(a)) {
            continue;
        }
        for u in box_uses(text) {
            offenders.push(format!("{name}: {u}"));
        }
    }
    assert!(
        offenders.is_empty(),
        "the box is reached from {offenders:#?}"
    );
}

#[test]
fn the_envelope_openers_are_named_in_hybrid_rs_only_and_never_aliased() {
    let mut offenders = vec![];
    for (name, text) in sources() {
        let at_home = name.ends_with(HOME);
        for u in opener_uses(&text) {
            if !at_home || u.contains(" as ") {
                offenders.push(format!("{name}: {u}"));
            }
        }
    }
    assert!(offenders.is_empty(), "an opener is named in {offenders:#?}");
}

/// Inside the home, the box is sealed from one place and opened from one place, so the opener that
/// checks the commitment is the only way a body is reached.
#[test]
fn the_home_calls_the_box_from_one_place_each() {
    let home = sources()
        .into_iter()
        .find(|(n, _)| n.ends_with(HOME))
        .unwrap()
        .1;
    let production = home.split("#[cfg(test)]").next().unwrap();
    let flat = without_comments(production);
    assert_eq!(flat.matches("xwing_box::open(").count(), 1);
    assert_eq!(flat.matches("xwing_box::seal(").count(), 1);
    assert_eq!(flat.matches("xwing_box::kat::seal_with(").count(), 1);
}

#[test]
fn the_scans_would_see_a_violation() {
    let seen = |s: &str| box_uses(s);
    assert!(!seen("let b = xwing_box::open(&seed, L, &f, &s);").is_empty());
    assert!(!seen("xwing_box::seal(pk, L, &f, m)").is_empty());
    assert!(!seen("xwing_box::kat::seal_with(a)").is_empty());
    assert!(!seen("use xwing_box::{open, BoxError};").is_empty());
    assert!(!seen("use xwing_box::{\n    BoxError,\n    seal,\n};").is_empty());
    assert!(!seen("use xwing_box as xb;").is_empty());
    // Types, the encoder and a comment about the call are not calls.
    assert!(seen("use xwing_box::{BoxError, KeyError};").is_empty());
    assert!(seen("// xwing_box::open is called in hybrid.rs").is_empty());
    assert!(seen("let k: xwing_box::KeyError = x;").is_empty());
    let o = |s: &str| opener_uses(s);
    assert_eq!(o("xwing_open_hybrid(&e, &s)"), vec!["xwing_open_hybrid"]);
    assert!(o("use hybrid::xwing_open_hybrid as open_it;")
        .iter()
        .any(|u| u.contains(" as open_it")));
    assert!(o("// xwing_open_hybrid is the one").is_empty());
}
