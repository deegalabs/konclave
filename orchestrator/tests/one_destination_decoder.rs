//! One reader of a destination (#1187): the coordinator, the bridge, the device module and the signer
//! decide what an address is only through `konclave_seal::destination`. This scan fails the day a
//! source file of one of them decodes an address itself, or classifies one by prefix, outside the
//! places named below. Comments and every item under `#[cfg(test)]` are left out: a test may build
//! or inspect any address it likes, and a comment decides nothing.

use std::fs;
use std::path::Path;

/// What a second decoder looks like.
const PATTERNS: &[&str] = &[
    "try_from_encoded",
    "ZcashAddress",
    "unified::Address",
    "unified::{",
    "unified::*",
    "zcash_keys::address",
    "starts_with(\"u1\")",
    "starts_with(\"zs\")",
    "starts_with(\"t1\")",
    "starts_with(\"t3\")",
    "starts_with(\"tex1",
    "starts_with(\"zu1",
    "starts_with(\"tu1",
];

/// The crates whose production code is scanned.
const DIRS: &[&str] = &[
    "orchestrator/src",
    "helper-server/src",
    "konclave-wasm/src",
    "konclave-signer/src",
];

/// The places a pattern is allowed, each for a reason:
/// - the demo bridge's placeholder rule, which decides nothing a vault pays;
/// - the signer's ZIP 321 request, which must hold the library's address type to build the payment
///   the coordinator has already checked through the verdict;
/// - the coordinator's change receiver, which ENCODES the vault's own address from its viewing key
///   and reads none (the grouped import, `unified::{Address as Ua, ..}`).
const ALLOWED: &[(&str, &str)] = &[
    ("orchestrator/src/validation.rs", "starts_with(\"u1\")"),
    ("orchestrator/src/validation.rs", "starts_with(\"zs\")"),
    ("orchestrator/src/validation.rs", "starts_with(\"t1\")"),
    ("orchestrator/src/validation.rs", "starts_with(\"t3\")"),
    ("konclave-signer/src/main.rs", "ZcashAddress"),
    ("orchestrator/src/helper.rs", "unified::{"),
];

/// What each character of a source file is, for the scan.
#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Code,
    Comment,
    /// Inside a string or char literal: kept for the patterns, ignored for the structure.
    Literal,
}

/// Classify every character of `src`: line and nested block comments, strings (with escapes), raw
/// strings (`r#"..."#`, `br"..."`), and char literals told apart from lifetimes.
fn kinds(src: &[char]) -> Vec<Kind> {
    let mut k = vec![Kind::Code; src.len()];
    let ident = |c: char| c.is_alphanumeric() || c == '_';
    let mut i = 0;
    while i < src.len() {
        let c = src[i];
        let next = src.get(i + 1).copied();
        if c == '/' && next == Some('/') {
            while i < src.len() && src[i] != '\n' {
                k[i] = Kind::Comment;
                i += 1;
            }
        } else if c == '/' && next == Some('*') {
            let mut depth = 0;
            while i < src.len() {
                if src[i] == '/' && src.get(i + 1) == Some(&'*') {
                    depth += 1;
                    k[i] = Kind::Comment;
                    k[i + 1] = Kind::Comment;
                    i += 2;
                } else if src[i] == '*' && src.get(i + 1) == Some(&'/') {
                    depth -= 1;
                    k[i] = Kind::Comment;
                    k[i + 1] = Kind::Comment;
                    i += 2;
                    if depth == 0 {
                        break;
                    }
                } else {
                    k[i] = Kind::Comment;
                    i += 1;
                }
            }
        } else if (c == 'r' || (c == 'b' && next == Some('r')))
            && (i == 0 || !ident(src[i - 1]))
            && {
                let mut j = i + if c == 'b' { 2 } else { 1 };
                while src.get(j) == Some(&'#') {
                    j += 1;
                }
                src.get(j) == Some(&'"')
            }
        {
            let mut j = i + if c == 'b' { 2 } else { 1 };
            let mut hashes = 0;
            while src[j] == '#' {
                hashes += 1;
                j += 1;
            }
            j += 1;
            loop {
                if j >= src.len() {
                    break;
                }
                if src[j] == '"' && (0..hashes).all(|h| src.get(j + 1 + h) == Some(&'#')) {
                    j += 1 + hashes;
                    break;
                }
                j += 1;
            }
            for x in &mut k[i..j.min(src.len())] {
                *x = Kind::Literal;
            }
            i = j;
        } else if c == '"' {
            let mut j = i + 1;
            while j < src.len() && src[j] != '"' {
                j += if src[j] == '\\' { 2 } else { 1 };
            }
            let end = (j + 1).min(src.len());
            for x in &mut k[i..end] {
                *x = Kind::Literal;
            }
            i = end;
        } else if c == '\'' {
            // A char literal is `'x'` or an escape `'\\..'`; anything else is a lifetime.
            let end = if next == Some('\\') {
                // The escaped character itself may be a quote (`'\''`): the closing one comes after it.
                let mut j = i + 3;
                while j < src.len() && src[j] != '\'' {
                    j += 1;
                }
                Some(j + 1)
            } else if src.get(i + 2) == Some(&'\'') {
                Some(i + 3)
            } else {
                None
            };
            match end {
                Some(e) => {
                    let e = e.min(src.len());
                    for x in &mut k[i..e] {
                        *x = Kind::Literal;
                    }
                    i = e;
                }
                None => i += 1,
            }
        } else {
            i += 1;
        }
    }
    k
}

/// The production text of `src`: comments blanked, and every item under `#[cfg(test)]` (a test
/// module, or a test-only function, `use` or constant anywhere in a file) blanked to its end. The
/// structure is read with literals blanked too, so a `}` inside a string ends nothing.
/// Whether the `>` at `j` closes a generic: it does unless the code before it, past any space, is
/// the `-` of `->` or the `=` of `=>`. A literal before it (`C<'x'>`) is code that is glued to it.
fn closes_generic(structural: &[char], chars: &[char], k: &[Kind], j: usize) -> bool {
    let mut b = j;
    while b > 0 && structural[b - 1].is_whitespace() && k[b - 1] != Kind::Literal {
        b -= 1;
    }
    b == 0 || k[b - 1] == Kind::Literal || (chars[b - 1] != '-' && chars[b - 1] != '=')
}

fn production_part(src: &str) -> String {
    let chars: Vec<char> = src.chars().collect();
    let k = kinds(&chars);
    let structural: Vec<char> = chars
        .iter()
        .zip(&k)
        .map(|(&c, &kind)| if kind == Kind::Code { c } else { ' ' })
        .collect();
    let mut keep: Vec<bool> = k.iter().map(|&kind| kind != Kind::Comment).collect();
    let marker: Vec<char> = "#[cfg(test)]".chars().collect();
    let mut i = 0;
    while i + marker.len() <= structural.len() {
        if structural[i..i + marker.len()] != marker[..] {
            i += 1;
            continue;
        }
        let start = i;
        let mut j = i + marker.len();
        // Further attributes on the same item.
        loop {
            while j < structural.len() && structural[j].is_whitespace() {
                j += 1;
            }
            if structural.get(j) == Some(&'#') && structural.get(j + 1) == Some(&'[') {
                let mut depth = 0;
                while j < structural.len() {
                    match structural[j] {
                        '[' => depth += 1,
                        ']' => {
                            depth -= 1;
                            if depth == 0 {
                                j += 1;
                                break;
                            }
                        }
                        _ => {}
                    }
                    j += 1;
                }
            } else {
                break;
            }
        }
        // The item: up to a `;` or a `,` outside any bracket, or to the brace that closes its body.
        // A bracket closed that the item never opened ends it before that bracket: a test-only match
        // arm, field, variant, parameter or tail expression sits inside its parent, and what follows
        // it is the parent's, which a release builds. A `,` counts only outside generics, whose
        // angle brackets are tracked for it alone: a `<` glued to a name or `::` opens one, since
        // rustfmt (CI) spaces a comparison, and a `>` closes an open one unless it is `->` or `=>`
        // (`closes_generic`), which also covers a `>` that rustfmt puts on its own line. A
        // test-only `where` clause or closure `|a, b|` at the top of an item ends it early, which
        // shows its test code to the scan: a false alarm, never a hidden line.
        let (mut round, mut square, mut curly, mut angle) = (0i32, 0i32, 0i32, 0i32);
        let at_top = |r: i32, s: i32, c: i32| r == 0 && s == 0 && c == 0;
        while j < structural.len() {
            let prev = if j > 0 { structural[j - 1] } else { ' ' };
            match structural[j] {
                '(' => round += 1,
                '[' => square += 1,
                '{' => curly += 1,
                '<' if prev.is_alphanumeric() || prev == '_' || prev == ':' => angle += 1,
                '>' if angle > 0 && closes_generic(&structural, &chars, &k, j) => angle -= 1,
                ')' | ']' | '}' => {
                    let d = match structural[j] {
                        ')' => &mut round,
                        ']' => &mut square,
                        _ => &mut curly,
                    };
                    if *d == 0 {
                        break;
                    }
                    *d -= 1;
                    if structural[j] == '}' && at_top(round, square, curly) {
                        j += 1;
                        break;
                    }
                }
                ';' if at_top(round, square, curly) => {
                    j += 1;
                    break;
                }
                ',' if at_top(round, square, curly) && angle <= 0 => {
                    j += 1;
                    break;
                }
                _ => {}
            }
            j += 1;
        }
        let end = j.min(keep.len());
        for x in &mut keep[start..end] {
            *x = false;
        }
        i = j;
    }
    chars
        .iter()
        .zip(&keep)
        .map(|(&c, &kept)| if kept || c == '\n' { c } else { ' ' })
        .collect()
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
            for p in PATTERNS {
                if line.contains(p) && !ALLOWED.iter().any(|(f, a)| *f == rel && a == p) {
                    hits.push(format!("{rel}: {}", line.trim()));
                }
            }
        }
    }
}

fn root() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap()
}

#[test]
fn no_source_file_decodes_a_destination_but_the_seal() {
    let mut hits = Vec::new();
    for dir in DIRS {
        scan(&root().join(dir), root(), &mut hits);
    }
    assert!(
        hits.is_empty(),
        "read the destination through konclave_seal::destination::verdict, not here:\n{}",
        hits.join("\n")
    );
}

#[test]
fn the_scan_skips_test_items_and_comments_only() {
    let src = "\
/// A doc comment that names #[cfg(test)] and starts_with(\"u1\").
fn a() {}
#[cfg(test)]
fn helper(a: &str) -> bool {
    a.starts_with(\"u1\")
}
#[cfg(test)]
use zcash_address::ZcashAddress;
fn b(a: &str) -> bool { a.starts_with(\"zu1\") }
#[cfg(test)]
#[allow(dead_code)]
fn long(
    a: &str,
) -> bool {
    { a.starts_with(\"t1\") }
}
fn c() {}
#[cfg(test)]
mod tests {
    fn g(a: &str) { a.starts_with(\"tex1\"); }
}
fn d(a: &str) -> bool { a.starts_with(\"tu1\") }
#[cfg(test)]
mod more {
    const S: &str = \"}\";
    const R: &str = r#\"}}\"#;
    const C: char = '}';
    /* } */
    fn h<'a>(a: &'a str) -> bool { a.starts_with(\"t3\") }
}
fn e(a: &str) -> bool { a.starts_with(\"zs\") }
fn arm(x: u8, a: &str) -> bool {
    match x {
        #[cfg(test)]
        n if n < 3 => false,
        #[cfg(test)]
        0 => false,
        _ => a.starts_with(\"u1-arm\"),
    }
}
fn tail() -> u8 {
    let x = 1;
    #[cfg(test)]
    x
}
fn after_tail(a: &str) -> bool { a.starts_with(\"u1-tail\") }
fn param(#[cfg(test)] a: u8, b: &str) -> bool { b.starts_with(\"u1-param\") }
enum E {
    #[cfg(test)]
    A,
    B,
}
fn after_variant(a: &str) -> bool { a.starts_with(\"u1-variant\") }
struct S {
    #[cfg(test)]
    a: u8,
    b: u8,
}
fn after_field(a: &str) -> bool { a.starts_with(\"u1-field\") }
#[cfg(test)]
fn generic<A, B>(a: &str) -> bool { a.starts_with(\"u1-generic\") }
#[cfg(test)]
const Q: [char; 2] = ['\\'','\"'];
fn after_quote(a: &str) -> bool { a.starts_with(\"u1-quote\") }
fn grouped() { use zcash_address::unified::{Encoding, Address}; }
fn glob() { use zcash_address::unified::*; }
fn keys() { use zcash_keys::address::Address; }
struct Wide {
    #[cfg(test)]
    t: HashMap<
        A,
        B,
    >,
    d: KeptWIDE,
}
struct Ch {
    #[cfg(test)]
    t: C<'x'>,
    d: KeptCH,
}
";
    let part = production_part(src);
    // Each import form of the library's address type is a pattern.
    for form in ["unified::{", "unified::*", "zcash_keys::address"] {
        assert!(PATTERNS.contains(&form) && part.contains(form), "{form}");
    }
    // What only a test builds, or a comment says, is not read.
    for gone in [
        "starts_with(\"u1\")",
        "ZcashAddress",
        "starts_with(\"t1\")",
        "starts_with(\"tex1",
        "u1-generic",
    ] {
        assert!(!part.contains(gone), "{gone} read in:\n{part}");
    }
    // Everything a release builds is, before and after each test item.
    for kept in [
        "fn a()",
        "starts_with(\"zu1",
        "fn c()",
        "KeptWIDE",
        "KeptCH",
        "starts_with(\"tu1",
        "starts_with(\"zs\")",
        // What follows a test-only arm, tail, parameter, variant or field is its parent's.
        "u1-arm",
        "u1-tail",
        "u1-param",
        "u1-variant",
        "u1-field",
        "u1-quote",
    ] {
        assert!(part.contains(kept), "{kept} not read in:\n{part}");
    }
}

#[test]
fn the_scan_reads_the_whole_of_the_largest_files() {
    // The first `#[cfg(test)]` of the helper is a test-only function near the top, and of the bridge
    // a doc comment: the scan must read past both to the code below them.
    for (file, late) in [
        ("helper-server/src/main.rs", "fn serve("),
        ("orchestrator/src/server.rs", "fn inject_session("),
        ("konclave-wasm/src/lib.rs", "pub fn read_payment("),
    ] {
        let src = fs::read_to_string(root().join(file)).unwrap();
        assert!(
            production_part(&src).contains(late),
            "{file}: {late} not read"
        );
    }
}
