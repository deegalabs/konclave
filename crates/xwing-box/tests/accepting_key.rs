//! ADR-0013 D-B: decapsulation goes only through `DecapsulationKeyRejectNonContrib`. This is a
//! source scan, not a type guarantee: it fails if any file in `src/` names x-wing's accepting
//! `DecapsulationKey`, by path (`x_wing::DecapsulationKey`) or in a `use x_wing::{..}` group.

use std::path::Path;

/// The x-wing items `src` names: each `x_wing::Item`, and each item of an `x_wing::{..}` group.
fn x_wing_items(src: &str) -> Vec<String> {
    let code: String = src
        .lines()
        .map(|l| l.split("//").next().unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n");
    let ident = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let mut items = Vec::new();
    for (at, _) in code.match_indices("x_wing::") {
        let rest = &code[at + "x_wing::".len()..];
        let group = if let Some(inner) = rest.strip_prefix('{') {
            &inner[..inner.find('}').expect("a closed use group")]
        } else {
            &rest[..rest.find(|c| !ident(c)).unwrap_or(rest.len())]
        };
        items.extend(
            group
                .split(|c| !ident(c))
                .filter(|s| !s.is_empty())
                .map(String::from),
        );
    }
    items
}

#[test]
fn src_never_names_the_accepting_decapsulation_key() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut scanned = 0;
    for entry in std::fs::read_dir(&dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|e| e == "rs") {
            let items = x_wing_items(&std::fs::read_to_string(&path).unwrap());
            assert!(
                !items.iter().any(|i| i == "DecapsulationKey"),
                "{} names x_wing::DecapsulationKey, which accepts a small-order X25519 half",
                path.display()
            );
            scanned += 1;
        }
    }
    assert!(scanned >= 3, "scanned {scanned} files");
}

#[test]
fn the_scan_sees_both_spellings() {
    assert!(x_wing_items("let k = x_wing::DecapsulationKey::from(s);")
        .contains(&"DecapsulationKey".into()));
    assert!(x_wing_items("use x_wing::{Ciphertext, DecapsulationKey};")
        .contains(&"DecapsulationKey".into()));
    assert!(
        !x_wing_items("type K = x_wing::DecapsulationKeyRejectNonContrib;")
            .contains(&"DecapsulationKey".into())
    );
    assert!(!x_wing_items("// x_wing::DecapsulationKey in a comment")
        .contains(&"DecapsulationKey".into()));
}
