//! The hybrid key box is made in `konclave-seal` only (#642). `seal_key_box` is the writing half of
//! the box rule (AAD = the recipient's own public key); a caller outside this crate is a second
//! writer of the v1 envelope, and the two ends drift. The envelope writer is
//! `konclave_seal::envelope::seal_to_devices`. `seal_body` is not scanned: the browser binding
//! legitimately encrypts a body through it.
//!
//! Non-test code of the other crates is read; `#[cfg(test)]` modules and `tests/` directories are
//! not.

use std::path::{Path, PathBuf};

fn without_test_modules(text: &str) -> String {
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
                assert!(k < lines.len(), "a test module never closes");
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

#[test]
fn the_key_box_is_made_in_konclave_seal_only() {
    let mut crates = vec![];
    for e in std::fs::read_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("..")).unwrap() {
        let p = e.unwrap().path();
        if p.join("Cargo.toml").is_file() && p.join("src").is_dir() {
            crates.push(p.join("src"));
        }
    }
    for must in ["konclave-wasm", "orchestrator", "helper-server"] {
        assert!(
            crates.iter().any(|c| c.to_string_lossy().contains(must)),
            "the scan reads {must}"
        );
    }
    let mut offenders = vec![];
    for c in &crates {
        let mut files = vec![];
        walk(c, &mut files);
        for f in files {
            let name = f.to_string_lossy().to_string();
            if name.contains("konclave-seal/src") {
                continue;
            }
            let text = without_test_modules(&std::fs::read_to_string(&f).unwrap());
            if text.contains("seal_key_box") {
                offenders.push(name);
            }
        }
    }
    assert!(
        offenders.is_empty(),
        "seal_key_box outside konclave-seal: {offenders:#?}"
    );
}

#[test]
fn the_scan_would_see_one() {
    assert!(without_test_modules("fn f() { seal_key_box(&p, &k); }").contains("seal_key_box"));
    assert!(!without_test_modules(
        "// seal_key_box\n#[cfg(test)]\nmod t {\n    fn a() { seal_key_box(); }\n}\n"
    )
    .contains("seal_key_box"));
}
