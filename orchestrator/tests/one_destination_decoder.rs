//! One reader of a destination (#1187): the coordinator and the bridge decide what an address is only
//! through `konclave_seal::destination`. This scan fails the day a source file of the orchestrator or
//! the helper server decodes an address itself, or classifies one by prefix, outside the two places
//! named below. Test modules are cut off first: a test may build or inspect any address it likes.

use std::fs;
use std::path::Path;

/// What a second decoder looks like.
const PATTERNS: &[&str] = &[
    "try_from_encoded",
    "ZcashAddress",
    "unified::Address",
    "starts_with(\"u1\")",
    "starts_with(\"zs\")",
    "starts_with(\"t1\")",
    "starts_with(\"t3\")",
    "starts_with(\"tex",
    "starts_with(\"zu",
    "starts_with(\"tu",
];

/// The demo bridge's placeholder rule is the one prefix reader allowed, and only in this file.
const ALLOWED: &[(&str, &str)] = &[
    ("orchestrator/src/validation.rs", "starts_with(\"u1\")"),
    ("orchestrator/src/validation.rs", "starts_with(\"zs\")"),
    ("orchestrator/src/validation.rs", "starts_with(\"t1\")"),
    ("orchestrator/src/validation.rs", "starts_with(\"t3\")"),
];

fn production_part(src: &str) -> &str {
    match src.find("#[cfg(test)]") {
        Some(i) => &src[..i],
        None => src,
    }
}

fn scan(dir: &Path, root: &Path, hits: &mut Vec<String>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            scan(&path, root, hits);
            continue;
        }
        if path.extension().and_then(|e| e.to_str()) != Some("rs") {
            continue;
        }
        let rel = path
            .strip_prefix(root)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        let src = fs::read_to_string(&path).unwrap();
        for line in production_part(&src).lines() {
            let code = line.split("//").next().unwrap_or("");
            for p in PATTERNS {
                if code.contains(p) && !ALLOWED.iter().any(|(f, a)| *f == rel && a == p) {
                    hits.push(format!("{rel}: {}", line.trim()));
                }
            }
        }
    }
}

#[test]
fn no_source_file_decodes_a_destination_but_the_seal() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let mut hits = Vec::new();
    for dir in ["orchestrator/src", "helper-server/src"] {
        scan(&root.join(dir), root, &mut hits);
    }
    assert!(
        hits.is_empty(),
        "read the destination through konclave_seal::destination::verdict, not here:\n{}",
        hits.join("\n")
    );
}

#[test]
fn the_scan_sees_a_second_decoder() {
    // The scan itself can fail: a decoder written in a production part is caught.
    let fake = "fn f(a: &str) { let _ = zcash_address::ZcashAddress::try_from_encoded(a); }\n#[cfg(test)]\nmod tests {}";
    let part = production_part(fake);
    assert!(PATTERNS.iter().any(|p| part.contains(p)));
    let only_test =
        "fn f() {}\n#[cfg(test)]\nmod tests { fn g(a: &str) { a.starts_with(\"u1\"); } }";
    assert!(!PATTERNS
        .iter()
        .any(|p| production_part(only_test).contains(p)));
}
