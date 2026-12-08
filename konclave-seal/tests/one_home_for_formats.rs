//! The sealed-format `kind` strings live in `konclave-seal/src/formats.rs` only (#642). A string
//! literal of one of them in the non-test Rust source of any crate is a second definition, and this
//! scan refuses it. Test MODULES may write them by hand.
//!
//! Rust only, for this slice. The viewing-key answer's TypeScript copy is gone (642-4); the one in
//! `ui/src/net-sign.ts` goes with slice 642-2.

use std::path::{Path, PathBuf};

/// The text with every `#[cfg(test)]` module removed (ends at the closing brace at the module's
/// own indentation, which rustfmt guarantees) and every `//` comment line dropped.
fn production_lines(text: &str) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < lines.len() {
        if lines[i].trim() == "#[cfg(test)]" {
            let mut j = i + 1;
            while j < lines.len() && lines[j].trim_start().starts_with("#[") {
                j += 1;
            }
            let decl = lines.get(j).map(|l| l.trim_start()).unwrap_or("");
            if (decl.starts_with("mod ") || decl.starts_with("pub mod ")) && decl.ends_with('{') {
                let indent = &lines[j][..lines[j].len() - decl.len()];
                let close = format!("{indent}}}");
                let mut k = j + 1;
                while k < lines.len() && lines[k] != close {
                    assert!(
                        !lines[k].starts_with(&close),
                        "ambiguous end of a test module at line {}",
                        k + 1
                    );
                    k += 1;
                }
                assert!(
                    k < lines.len(),
                    "a test module from line {} never closes",
                    j + 1
                );
                i = k + 1;
                continue;
            }
        }
        if !lines[i].trim_start().starts_with("//") {
            out.push_str(lines[i]);
            out.push('\n');
        }
        i += 1;
    }
    out
}

/// A string literal that is a sealed-format kind: the name, then the end of the literal or `-sealed`
/// or `-v<digit>`.
fn kind_literals(text: &str) -> Vec<String> {
    let mut found = vec![];
    for name in ["net-sign-request", "konclave-ufvk-sealed"] {
        let mut rest = text;
        while let Some(at) = rest.find(&format!("\"{name}")) {
            let tail = &rest[at + 1..];
            let end = tail.find('"').unwrap_or(tail.len());
            let lit = &tail[..end];
            let after = &lit[name.len()..];
            if after.is_empty()
                || after == "-sealed"
                || after
                    .strip_prefix("-v")
                    .is_some_and(|d| d.starts_with(|c: char| c.is_ascii_digit()))
            {
                found.push(lit.to_string());
            }
            rest = tail;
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

fn crate_sources() -> Vec<PathBuf> {
    let mut dirs = vec![];
    for e in std::fs::read_dir("..").unwrap() {
        let p = e.unwrap().path();
        if p.join("Cargo.toml").is_file() && p.join("src").is_dir() {
            dirs.push(p.join("src"));
        }
    }
    dirs
}

#[test]
fn format_kinds_live_in_formats_rs_only() {
    let crates = crate_sources();
    for must in [
        "konclave-wasm",
        "orchestrator",
        "helper-server",
        "konclave-seal",
    ] {
        assert!(
            crates.iter().any(|c| c.to_string_lossy().contains(must)),
            "the scan reads {must}"
        );
    }
    let mut files = vec![];
    for c in &crates {
        walk(c, &mut files);
    }
    let mut offenders = vec![];
    for f in files {
        let name = f.to_string_lossy().to_string();
        if name.ends_with("konclave-seal/src/formats.rs") || name.ends_with("_tests.rs") {
            continue;
        }
        let text = std::fs::read_to_string(&f).unwrap();
        for lit in kind_literals(&production_lines(&text)) {
            offenders.push(format!("{name}: {lit}"));
        }
    }
    assert!(
        offenders.is_empty(),
        "format kinds outside formats.rs: {offenders:#?}"
    );
}

#[test]
fn the_scan_would_see_one() {
    let lit = |s: &str| kind_literals(&production_lines(s));
    assert_eq!(
        lit("const K: &str = \"net-sign-request\";"),
        vec!["net-sign-request"]
    );
    assert_eq!(
        lit("k == \"net-sign-request-sealed\""),
        vec!["net-sign-request-sealed"]
    );
    assert_eq!(lit("\"net-sign-request-v2\""), vec!["net-sign-request-v2"]);
    assert_eq!(
        lit("\"konclave-ufvk-sealed\""),
        vec!["konclave-ufvk-sealed"]
    );
    assert_eq!(
        lit("\"konclave-ufvk-sealed-v2\""),
        vec!["konclave-ufvk-sealed-v2"]
    );
    // Other words that start the same are not kinds.
    assert!(lit("\"net-sign-request-body\"").is_empty());
    // Comments and test modules are not read.
    assert!(lit("// \"net-sign-request\"\n").is_empty());
    assert!(
        lit("#[cfg(test)]\nmod tests {\n    const K: &str = \"net-sign-request\";\n}\n").is_empty()
    );
    // Production code after a test module is.
    assert_eq!(
        lit("#[cfg(test)]\nmod tests {\n}\nfn f() { \"net-sign-request\"; }\n"),
        vec!["net-sign-request"]
    );
}
