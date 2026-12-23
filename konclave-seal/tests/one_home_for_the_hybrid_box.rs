//! The hybrid box is sealed and opened in `konclave-seal/src/hybrid.rs` only (ADR-0013
//! Amendment 3, key commitment rule (a)). A caller of `xwing_box::seal` or `xwing_box::open`
//! elsewhere is a second writer of the box, or an opener that skips the commitment check; and the
//! envelope openers (`xwing_open_*`) are called from that file alone, under their own names.
//!
//! The scan reads every crate beside this one and under `crates/`, comment lines removed, except
//! `crates/xwing-box` itself (the box) and `hybrid.rs`. The module's vector runner
//! `konclave-wasm/src/hybrid_kat.rs` (slice 3b-2) may reach the deterministic entry points
//! (`xwing_box::kat`, `hybrid::kat`) and nothing else of the box. The manifests are read too, so the
//! box cannot come in under another crate name.

use std::path::{Path, PathBuf};

const HOME: &str = "konclave-seal/src/hybrid.rs";
const RUNNER: &str = "konclave-wasm/src/hybrid_kat.rs";
/// What the runner may reach: the deterministic entry points, never the box's real seal or open.
const RUNNER_MAY: [&str; 4] = [
    "xwing_box::kat",
    "xwing_box::{kat}",
    "hybrid::kat",
    "hybrid::{kat}",
];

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
/// a brace or glob import of one of them, the crate aliased, or the home's deterministic facade
/// (`hybrid::kat`, which opens a key box without the commitment).
fn box_uses(text: &str) -> Vec<String> {
    let text = without_comments(text);
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut found = vec![];
    for needle in [
        "xwing_box::open",
        "xwing_box::seal",
        "xwing_box::kat",
        "xwing_box::*",
        "hybrid::kat",
        "hybrid::*",
    ] {
        if flat.contains(needle) {
            found.push(needle.to_string());
        }
    }
    for (prefix, names) in [
        ("xwing_box::{", &["open", "seal", "kat"][..]),
        ("hybrid::{", &["kat"][..]),
    ] {
        let mut rest = flat.as_str();
        while let Some(at) = rest.find(prefix) {
            let tail = &rest[at + prefix.len()..];
            let group = &tail[..group_end(tail)];
            let head = &prefix[..prefix.len() - 1];
            for w in words(group) {
                if names.contains(&w) {
                    found.push(format!("{head}{{{w}}}"));
                }
            }
            if group.contains('*') {
                found.push(format!("{head}{{*}}"));
            }
            rest = tail;
        }
    }
    // An alias of the crate or of the home's module, by `as` or by `{self as ..}`: words, so
    // `xwing_open_hybrid as` is not `hybrid as`.
    let ws = words(&flat);
    for (i, w) in ws.iter().enumerate() {
        if (*w == "xwing_box" || *w == "hybrid") && ws.get(i + 1) == Some(&"as") {
            found.push(format!("{w} as"));
        }
    }
    for prefix in ["xwing_box::{", "hybrid::{"] {
        let mut rest = flat.as_str();
        while let Some(at) = rest.find(prefix) {
            let tail = &rest[at + prefix.len()..];
            if words(&tail[..group_end(tail)]).contains(&"self") {
                found.push(format!("{prefix}self"));
            }
            rest = tail;
        }
    }
    found
}

/// Where the brace group that `tail` opens closes, nested groups included.
fn group_end(tail: &str) -> usize {
    let mut depth = 1usize;
    for (i, c) in tail.char_indices() {
        match c {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return i;
                }
            }
            _ => {}
        }
    }
    tail.len()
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

/// The box brought in under another crate name in a manifest.
fn renamed_box(manifest: &str) -> Vec<String> {
    manifest
        .lines()
        .filter(|l| !l.trim_start().starts_with('#'))
        .filter(|l| {
            l.contains("package") && (l.contains("\"xwing-box\"") || l.contains("'xwing-box'"))
        })
        .map(|l| l.trim().to_string())
        .collect()
}

/// Of what the runner reaches, what it may not.
fn runner_offences(uses: &[String]) -> Vec<String> {
    uses.iter()
        .filter(|u| !RUNNER_MAY.contains(&u.as_str()))
        .cloned()
        .collect()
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

fn crate_dirs() -> Vec<PathBuf> {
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
                dirs.push(p);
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
    dirs
}

fn sources() -> Vec<(String, String)> {
    let mut files = vec![];
    for d in crate_dirs() {
        walk(&d.join("src"), &mut files);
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
        if name.ends_with(HOME) {
            continue;
        }
        let uses = box_uses(text);
        let bad = if name.ends_with(RUNNER) {
            runner_offences(&uses)
        } else {
            uses
        };
        for u in bad {
            offenders.push(format!("{name}: {u}"));
        }
    }
    assert!(
        offenders.is_empty(),
        "the box is reached from {offenders:#?}"
    );
}

#[test]
fn no_manifest_brings_the_box_in_under_another_name() {
    let here = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut manifests = vec![here.join("../Cargo.toml")];
    manifests.extend(crate_dirs().into_iter().map(|d| d.join("Cargo.toml")));
    let mut offenders = vec![];
    for m in manifests {
        let text = std::fs::read_to_string(&m).unwrap_or_else(|_| panic!("{m:?}"));
        for l in renamed_box(&text) {
            offenders.push(format!("{}: {l}", m.display()));
        }
    }
    assert!(offenders.is_empty(), "the box is renamed in {offenders:#?}");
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
    assert!(
        home_reexports(&flat).is_empty(),
        "{:?}",
        home_reexports(&flat)
    );
}

/// What in the home names the box's `open`, `seal` or `kat` other than as the one call each: an
/// import or re-export would hand the box to a caller the scan does not read.
fn home_reexports(flat: &str) -> Vec<String> {
    let calls = [
        ("xwing_box::open", "xwing_box::open("),
        ("xwing_box::seal", "xwing_box::seal("),
        ("xwing_box::kat", "xwing_box::kat::seal_with("),
    ];
    let mut found: Vec<String> = calls
        .iter()
        .filter(|(name, call)| flat.matches(name).count() != flat.matches(call).count())
        .map(|(name, _)| name.to_string())
        .collect();
    found.extend(
        box_uses(flat)
            .into_iter()
            .filter(|u| !calls.iter().any(|(name, _)| u == name)),
    );
    found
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
    // A glob import, the deterministic facade of the home, and the crate renamed in a manifest.
    assert!(!seen("use xwing_box::*;").is_empty());
    assert!(!seen("use xwing_box::{BoxError, *};").is_empty());
    assert!(!seen("konclave_seal::hybrid::kat::open_key_box(&s, &c, &b)").is_empty());
    assert!(!seen("use konclave_seal::hybrid::{kat, BoxContext};").is_empty());
    assert!(!seen("use konclave_seal::hybrid::*;").is_empty());
    assert!(seen("use konclave_seal::hybrid::{BoxContext, HybridError};").is_empty());
    assert!(
        !renamed_box(r#"xb = { package = "xwing-box", path = "../crates/xwing-box" }"#).is_empty()
    );
    assert!(
        !renamed_box("xb = { package = 'xwing-box', path = '../crates/xwing-box' }").is_empty()
    );
    assert!(renamed_box(r#"xwing-box = { path = "../crates/xwing-box" }"#).is_empty());
    // A nested group, and the home's module aliased.
    assert!(!seen("use konclave_seal::hybrid as h;").is_empty());
    assert!(!seen("use konclave_seal::hybrid::{self as h};").is_empty());
    assert!(!seen("use konclave_seal::{hybrid as h, domains};").is_empty());
    assert!(seen("use konclave_seal::hybrid::xwing_open_hybrid as open_it;").is_empty());
    // The vector runner may reach the deterministic entry points, and nothing else of the box.
    let runner = |s: &str| runner_offences(&box_uses(s));
    assert!(runner("xwing_box::kat::seal_with(a)").is_empty());
    assert!(runner("konclave_seal::hybrid::kat::seal_hybrid_with(a)").is_empty());
    assert!(!runner("xwing_box::open(&seed, L, &f, &s)").is_empty());
    assert!(!runner("xwing_box::seal(pk, L, &f, m)").is_empty());
    assert!(!runner("use xwing_box::{kat::{seal_with, xwing_public_key}, open};").is_empty());
    assert!(!runner("use konclave_seal::hybrid as h; h::kat::open_key_box(a)").is_empty());
    // The home re-exporting the box.
    assert!(!home_reexports("pub use xwing_box::open as raw_open; xwing_box::open(a)").is_empty());
    assert!(!home_reexports("pub use xwing_box::{seal};").is_empty());
    assert!(
        home_reexports("xwing_box::open(a) xwing_box::seal(b) use xwing_box::{BoxError};")
            .is_empty()
    );
}
