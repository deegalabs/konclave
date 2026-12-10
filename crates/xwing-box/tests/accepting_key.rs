//! ADR-0013 D-B: decapsulation goes only through `DecapsulationKeyRejectNonContrib`. This is a
//! source scan, not a type guarantee. Every file under `src/` may name from x-wing only the items
//! on `ALLOWED`, which leaves out x-wing's accepting `DecapsulationKey`; a renamed import
//! (`x_wing as ..`) or a glob (`x_wing::*`) is refused, since either would hide what is named.

use std::path::{Path, PathBuf};

/// What `src/` may name from x-wing. Adding an item is a reviewed change to this list.
const ALLOWED: &[&str] = &[
    "Ciphertext",
    "CIPHERTEXT_SIZE",
    "DECAPSULATION_KEY_SIZE",
    "DecapsulationKeyRejectNonContrib",
    "Decapsulator",
    "encapsulation_key",
    "Encapsulate",
    "ENCAPSULATION_KEY_SIZE",
    "EncapsulationKey",
    "TryDecapsulate",
];

/// `src` with comments and string or char literals blanked, and whitespace kept only as one space
/// between two identifier characters, so `x_wing :: X`, a path split over lines and a `"//"`
/// inside a string read like any other code.
fn code_only(src: &str) -> String {
    let c: Vec<char> = src.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < c.len() {
        let rest = |k: usize| c.get(i + k).copied();
        if c[i] == '/' && rest(1) == Some('/') {
            while i < c.len() && c[i] != '\n' {
                i += 1;
            }
        } else if c[i] == '/' && rest(1) == Some('*') {
            let mut depth = 0;
            loop {
                if i + 1 >= c.len() {
                    i = c.len();
                    break;
                }
                if c[i] == '/' && c[i + 1] == '*' {
                    depth += 1;
                    i += 2;
                } else if c[i] == '*' && c[i + 1] == '/' {
                    depth -= 1;
                    i += 2;
                    if depth == 0 {
                        break;
                    }
                } else {
                    i += 1;
                }
            }
        } else if c[i] == 'r' && (rest(1) == Some('"') || rest(1) == Some('#')) {
            // A raw string: r"..", r#".."#, with any number of #.
            let mut j = i + 1;
            while c.get(j) == Some(&'#') {
                j += 1;
            }
            if c.get(j) != Some(&'"') {
                out.push(c[i]);
                i += 1;
                continue;
            }
            let hashes = j - i - 1;
            j += 1;
            while j < c.len() && !(c[j] == '"' && (1..=hashes).all(|k| c.get(j + k) == Some(&'#')))
            {
                j += 1;
            }
            i = j + 1 + hashes;
            out.push('"');
        } else if c[i] == '"' {
            i += 1;
            while i < c.len() && c[i] != '"' {
                i += if c[i] == '\\' { 2 } else { 1 };
            }
            i += 1;
            out.push('"');
        } else if c[i] == '\'' && (rest(2) == Some('\'') || rest(1) == Some('\\')) {
            // A char literal ('x', '\n', '\u{..}'), not a lifetime.
            i += 1;
            while i < c.len() && c[i] != '\'' {
                i += if c[i] == '\\' { 2 } else { 1 };
            }
            i += 1;
            out.push('\'');
        } else {
            out.push(if c[i].is_whitespace() { ' ' } else { c[i] });
            i += 1;
        }
    }
    let ident = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let words: Vec<char> = out.chars().collect();
    let mut tight = String::new();
    for (k, &ch) in words.iter().enumerate() {
        if ch == ' ' {
            let before = tight.chars().next_back().is_some_and(ident);
            let after = words[k + 1..]
                .iter()
                .find(|c| **c != ' ')
                .is_some_and(|c| ident(*c));
            if before && after && !tight.ends_with(' ') {
                tight.push(' ');
            }
        } else {
            tight.push(ch);
        }
    }
    tight
}

/// The x-wing items `src` names, nested groups included. `as` and `*` are returned as items, so
/// they fail the allowlist.
fn x_wing_items(src: &str) -> Vec<String> {
    let code = code_only(src);
    let ident = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let mut items = Vec::new();
    for (at, _) in code.match_indices("x_wing") {
        if code[..at].chars().next_back().is_some_and(ident) {
            continue;
        }
        let rest = &code[at + "x_wing".len()..];
        if rest.starts_with(" as ") {
            items.push("as".to_string());
            continue;
        }
        let Some(path) = rest.strip_prefix("::") else {
            continue;
        };
        // The path up to where it stops being a path: idents, `::`, and balanced `{..}` groups.
        let mut depth = 0usize;
        let mut end = path.len();
        for (k, ch) in path.char_indices() {
            match ch {
                '{' => depth += 1,
                '}' if depth > 0 => depth -= 1,
                ',' | '*' if depth > 0 => {}
                '*' => {}
                ':' => {}
                c if ident(c) => {}
                ' ' if depth > 0 => {}
                _ if depth > 0 => {}
                _ => {
                    end = k;
                    break;
                }
            }
            if depth == 0 && ch == '}' {
                end = k + 1;
                break;
            }
        }
        let path = &path[..end];
        if path.contains('*') {
            items.push("*".to_string());
        }
        for word in path.split(|c: char| !ident(c)).filter(|s| !s.is_empty()) {
            // `use x_wing::{A as B}` yields `as`, which is not on the list, so a rename fails too.
            items.push(word.to_string());
        }
    }
    items
}

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            rust_files(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            out.push(path);
        }
    }
}

/// Spellings that reach a type without naming it after `x_wing::`: the KEM type and its associated
/// types (`<... as x_wing::Decapsulator>::Kem` leads to the accepting key through allowed names
/// only), macros that paste an identifier, and source pulled from elsewhere.
const REFUSED_TOKENS: &[&str] = &["XWingKem", "macro_rules!", "#[path", "include!"];

/// Identifiers refused as whole words wherever they appear in code: `Kem` is re-exported by ml-kem
/// too, so a bound `K: Kem` reaches the accepting key without naming `x_wing` at all.
const REFUSED_WORDS: &[&str] = &["Kem"];

fn refused(src: &str) -> Vec<String> {
    let code = code_only(src);
    let mut bad: Vec<String> = x_wing_items(src)
        .into_iter()
        .filter(|i| !ALLOWED.contains(&i.as_str()))
        .collect();
    bad.extend(
        REFUSED_TOKENS
            .iter()
            .filter(|t| code.contains(**t))
            .map(|t| t.to_string()),
    );
    bad.extend(
        code.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .filter(|w| REFUSED_WORDS.contains(w))
            .map(str::to_string),
    );
    bad
}

/// A renamed dependency would hide `x_wing` under another name from the scan above. Read from
/// `cargo metadata`, so every spelling Cargo accepts counts: a quoted key, odd whitespace, or a
/// rename inherited from the workspace (`xw = { workspace = true }`).
#[test]
fn the_manifest_renames_no_dependency() {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let out = std::process::Command::new(cargo)
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .args([
            "metadata",
            "--no-deps",
            "--format-version",
            "1",
            "--offline",
        ])
        .output()
        .unwrap();
    assert!(out.status.success(), "cargo metadata failed");
    let meta: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let pkg = meta["packages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["name"] == "xwing-box")
        .unwrap();
    let deps = pkg["dependencies"].as_array().unwrap();
    assert!(deps.len() >= 5, "read {} dependencies", deps.len());
    let renames: Vec<String> = deps
        .iter()
        .filter(|d| !d["rename"].is_null())
        .map(|d| format!("{} as {}", d["name"], d["rename"]))
        .collect();
    assert!(renames.is_empty(), "a dependency is renamed: {renames:?}");
}

#[test]
fn src_names_only_allowed_x_wing_items() {
    let mut files = Vec::new();
    rust_files(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
        &mut files,
    );
    assert!(files.len() >= 3, "scanned {} files", files.len());
    for path in files {
        let bad = refused(&std::fs::read_to_string(&path).unwrap());
        assert!(
            bad.is_empty(),
            "{} names {bad:?} from x_wing; only {ALLOWED:?} may be named (x_wing::DecapsulationKey accepts a small-order X25519 half)",
            path.display()
        );
    }
}

#[test]
fn the_scan_sees_every_spelling() {
    for evasion in [
        "let k = x_wing::DecapsulationKey::from(s);",
        "use x_wing::{Ciphertext, DecapsulationKey};",
        "use x_wing::{Ciphertext,\n    DecapsulationKey,\n};",
        "use x_wing as xw;",
        "use x_wing::*;",
        "use x_wing::{Ciphertext, *};",
        "use x_wing::{kem::{Foo}, DecapsulationKey};",
        "let k = x_wing :: DecapsulationKey::new();",
        "let k = x_wing\n    ::DecapsulationKey::new();",
        "extern crate x_wing as xw;",
        "let s = \"//\"; let k = x_wing::DecapsulationKey::new();",
        "use x_wing::{Ciphertext as DecapsulationKeyRejectNonContrib};",
        "/* x_wing::Ciphertext */ let k = x_wing::DecapsulationKey::new();",
        "let r = r#\"//\"#; let k = x_wing::DecapsulationKey::new();",
        "let c = '\"'; let k = x_wing::DecapsulationKey::new();",
        "type K = <<D as x_wing::Decapsulator>::Kem as Kem>::DecapsulationKey;",
        "type K = <x_wing::XWingKem as Kem>::DecapsulationKey;",
        "use ml_kem::{Kem}; fn dk<E: Encapsulate<Kem = K>, K: Kem>() -> K::DecapsulationKey {}",
        "fn dk<K>() -> K::DecapsulationKey where K: Kem {}",
        "fn dk<K: Kem + Clone>() -> K::DecapsulationKey {}",
        "type K = <XWingKem as Foo>::DecapsulationKey;",
        "macro_rules! k { ($i:ident) => { x_wing::$i }; }",
        "#[path = \"../other.rs\"] mod other;",
        "include!(\"other.rs\");",
    ] {
        assert!(!refused(evasion).is_empty(), "not caught: {evasion}");
    }
    for fine in [
        "pub type DecapsulationKey = x_wing::DecapsulationKeyRejectNonContrib;",
        "use x_wing::{Ciphertext, Encapsulate, TryDecapsulate};",
        "x_wing::Decapsulator::encapsulation_key(&dk).to_bytes()",
        "// x_wing::DecapsulationKey in a comment",
        "let s = \"x_wing::DecapsulationKey in a string\";",
        "fn f<'a>(x: &'a u8) { my_x_wing::DecapsulationKey; }",
    ] {
        assert!(
            refused(fine).is_empty(),
            "refused: {fine} -> {:?}",
            refused(fine)
        );
    }
}
