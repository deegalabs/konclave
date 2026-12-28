//! The dependency graph of the hybrid box is a reviewed artifact, not whatever the resolver picks.
//!
//! Three checks, each failing with the line that moved:
//! 1. the normal-dependency graph, with every crate's version and enabled features, equals the
//!    committed snapshot, once for the host and once for wasm32 (`tests/dependency-graph.txt`);
//! 2. no crate of that graph has a second version in the workspace's Cargo.lock unless the allowlist
//!    names exactly that set of versions;
//! 3. no other crate of the workspace depends on x-wing or ml-kem directly, read from the resolved
//!    graph with every feature on: the box reaches the rest only through this crate.
//!
//! To accept a deliberate change, regenerate the snapshot with
//! `XWING_BOX_WRITE_GRAPH=1 cargo test -p xwing-box --test dependency_graph` and review the diff.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::Command;

const TARGETS: [&str; 2] = ["x86_64-unknown-linux-gnu", "wasm32-unknown-unknown"];

/// The duplicates accepted at slice 2 and slice 3a. The X25519 split (dalek 2 in konclave-seal, dalek 3 under
/// x-wing) brings curve25519-dalek 4/5 and, with it, the two RustCrypto trait generations
/// (digest 0.10/0.11, crypto-common 0.1/0.2, cpufeatures 0.2/0.3); rand_core and getrandom each
/// have three versions in the workspace already.
const ALLOWED_COPIES: &[(&str, &[&str])] = &[
    ("x25519-dalek", &["2.0.1", "3.0.0"]),
    ("curve25519-dalek", &["4.1.3", "5.1.0"]),
    ("digest", &["0.10.7", "0.11.3"]),
    ("crypto-common", &["0.1.7", "0.2.2"]),
    ("cpufeatures", &["0.2.17", "0.3.1"]),
    ("rand_core", &["0.6.4", "0.9.5", "0.10.1"]),
    ("getrandom", &["0.2.17", "0.3.4", "0.4.3"]),
    // Slice 3a. The box's symmetric half is on konclave-seal's lines (chacha20poly1305 0.10,
    // hkdf 0.12, sha2 0.10). The newer lines come in through zcash_note_encryption (the AEAD chain),
    // bip32 (hmac, sha2) and the 0.11 digest line (block-buffer). Eight of the ten pairs were already
    // in the konclave-wasm module, and hmac and sha2 have one version there, so the box adds no copy
    // to the module.
    ("aead", &["0.5.2", "0.6.1"]),
    ("block-buffer", &["0.10.4", "0.12.1"]),
    ("chacha20", &["0.9.1", "0.10.2"]),
    ("chacha20poly1305", &["0.10.1", "0.11.0"]),
    ("cipher", &["0.4.4", "0.5.2"]),
    ("hmac", &["0.12.1", "0.13.0"]),
    ("inout", &["0.1.4", "0.2.5"]),
    ("poly1305", &["0.8.0", "0.9.1"]),
    ("sha2", &["0.10.9", "0.11.1"]),
    ("universal-hash", &["0.5.1", "0.6.1"]),
];

fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap()
}

/// `name version [features]` for every crate in the normal graph of this crate on `target`, with the
/// `getrandom` feature on, so the random source `OsRng` reads is in the snapshot too.
/// `edges` is `normal`, or `normal,no-proc-macro` for what is compiled into the module.
fn graph(target: &str, edges: &str) -> BTreeSet<String> {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let out = Command::new(cargo)
        .current_dir(workspace_root())
        .args([
            "tree",
            "--locked",
            "-p",
            "xwing-box",
            "--features",
            "getrandom",
            "--target",
            target,
            "-e",
            edges,
        ])
        .args(["--prefix", "none", "--format", "{p} [{f}]"])
        .args(["--color", "never"])
        .output()
        .expect("cargo tree runs");
    assert!(
        out.status.success(),
        "cargo tree failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .map(|l| l.trim_end_matches(" (*)").to_string())
        .filter(|l| !l.starts_with("xwing-box "))
        .collect()
}

fn snapshot() -> String {
    let mut s = String::new();
    for t in TARGETS {
        s.push_str(&format!("[{t}]\n"));
        for line in graph(t, "normal") {
            s.push_str(&line);
            s.push('\n');
        }
    }
    s
}

#[test]
fn graph_matches_the_reviewed_snapshot_on_native_and_wasm32() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/dependency-graph.txt");
    let now = snapshot();
    if std::env::var_os("XWING_BOX_WRITE_GRAPH").is_some() {
        std::fs::write(&path, &now).unwrap();
    }
    let reviewed = std::fs::read_to_string(&path).expect("snapshot is committed");
    let (a, b): (BTreeSet<_>, BTreeSet<_>) = (reviewed.lines().collect(), now.lines().collect());
    let gone: Vec<_> = a.difference(&b).collect();
    let new: Vec<_> = b.difference(&a).collect();
    assert!(
        reviewed == now,
        "dependency graph changed\n  no longer: {gone:?}\n  now:       {new:?}"
    );
    // The pins the ADR names, with the feature it requires on.
    for must in [
        "x-wing v0.1.1 [zeroize]",
        "ml-kem v0.3.4 [hazmat,zeroize]",
        "x25519-dalek v3.0.0 [static_secrets,zeroize]",
        "rand_core v0.10.1 []",
    ] {
        assert!(
            now.lines().filter(|l| *l == must).count() == TARGETS.len(),
            "missing: {must}"
        );
    }
    // OsRng's source: on wasm32 it must read crypto.getRandomValues (the `js` feature).
    let wasm = now.split("[wasm32-unknown-unknown]").nth(1).unwrap();
    assert!(
        wasm.lines()
            .any(|l| l == "getrandom v0.2.17 [js,js-sys,wasm-bindgen]"),
        "getrandom on wasm32 without the js source"
    );
    let host = now.split("[wasm32-unknown-unknown]").next().unwrap();
    assert!(
        host.lines().any(|l| l.starts_with("getrandom v0.2.17 [")),
        "getrandom missing on the host"
    );
}

/// name -> versions, from Cargo.lock.
fn lock_versions(lock: &str) -> BTreeMap<String, BTreeSet<String>> {
    let mut map: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut name = None;
    for line in lock.lines() {
        if let Some(n) = line.strip_prefix("name = \"") {
            name = Some(n.trim_end_matches('"').to_string());
        } else if let (Some(v), Some(n)) = (line.strip_prefix("version = \""), name.take()) {
            map.entry(n)
                .or_default()
                .insert(v.trim_end_matches('"').to_string());
        }
    }
    map
}

#[test]
fn no_copy_outside_the_allowlist() {
    let lock = std::fs::read_to_string(workspace_root().join("Cargo.lock")).unwrap();
    let versions = lock_versions(&lock);
    let allowed: BTreeMap<_, BTreeSet<String>> = ALLOWED_COPIES
        .iter()
        .map(|(n, vs)| (*n, vs.iter().map(|v| v.to_string()).collect()))
        .collect();
    let mut names: BTreeSet<String> = BTreeSet::new();
    // Proc-macro crates (syn, quote, proc-macro2) run at build time and are not in the module, so
    // their copies are not counted; their versions are still in the snapshot.
    for t in TARGETS {
        for line in graph(t, "normal,no-proc-macro") {
            names.insert(line.split(' ').next().unwrap().to_string());
        }
    }
    names.insert("getrandom".into());
    for n in &names {
        let have = &versions[n];
        match allowed.get(n.as_str()) {
            Some(want) => assert_eq!(have, want, "{n}: the allowlist names another set"),
            None => assert_eq!(have.len(), 1, "{n}: a copy outside the allowlist: {have:?}"),
        }
    }
}

/// The crates of the workspace graph that depend directly on `krate` on `target`, every feature of
/// every member on: the resolved graph, so a renamed dependency or a table-style entry still shows.
/// Normal and build edges both count; dev-dependencies do not, because a test links nothing into a
/// product.
fn direct_dependents(krate: &str, target: &str) -> BTreeSet<String> {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let out = Command::new(cargo)
        .current_dir(workspace_root())
        .args(["tree", "--locked", "--workspace", "--all-features"])
        .args([
            "--target",
            target,
            "-i",
            krate,
            "-e",
            "normal,build",
            "--depth",
            "1",
        ])
        .args(["--prefix", "none", "--format", "{p}"])
        .args(["--color", "never"])
        .output()
        .expect("cargo tree runs");
    assert!(
        out.status.success(),
        "cargo tree failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .filter_map(|l| l.split(' ').next())
        .filter(|n| *n != krate)
        .map(str::to_string)
        .collect()
}

/// One way in: across the whole workspace, with every feature on, only this crate depends on
/// x-wing, and only this crate and x-wing depend on ml-kem, on the host and on wasm32.
#[test]
fn only_this_crate_reaches_the_pq_crates() {
    for t in TARGETS {
        assert_eq!(
            direct_dependents("x-wing", t),
            BTreeSet::from(["xwing-box".to_string()]),
            "x-wing on {t}"
        );
        assert_eq!(
            direct_dependents("ml-kem", t),
            BTreeSet::from(["x-wing".to_string(), "xwing-box".to_string()]),
            "ml-kem on {t}"
        );
    }
}

/// The box is a sealing primitive outside `konclave-seal`, so who may link it is held here too:
/// today only `konclave-wasm` (under `hybrid`, to run the vectors); from slice 3 `konclave-seal`,
/// whose floored sealers are the only callers. Any other crate (the orchestrator, the coordinator)
/// would be a way to seal around the floor.
#[test]
fn only_named_crates_link_the_box() {
    let allowed = BTreeSet::from(["konclave-wasm".to_string(), "konclave-seal".to_string()]);
    for t in TARGETS {
        let have = direct_dependents("xwing-box", t);
        assert!(
            have.is_subset(&allowed),
            "xwing-box on {t} is linked by {have:?}"
        );
    }
}

/// name -> versions compiled into konclave-wasm on `target`, with or without the `hybrid` feature.
fn module_versions(target: &str, hybrid: bool) -> BTreeMap<String, BTreeSet<String>> {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let mut cmd = Command::new(cargo);
    cmd.current_dir(workspace_root())
        .args([
            "tree",
            "--locked",
            "-p",
            "konclave-wasm",
            "--target",
            target,
        ])
        .args([
            "-e",
            "normal,no-proc-macro",
            "--prefix",
            "none",
            "--format",
            "{p}",
            "--color",
            "never",
        ]);
    if hybrid {
        cmd.args(["--features", "hybrid"]);
    }
    let out = cmd.output().expect("cargo tree runs");
    assert!(
        out.status.success(),
        "cargo tree failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let mut map: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for line in String::from_utf8(out.stdout).unwrap().lines() {
        let mut parts = line.split(' ');
        let (Some(n), Some(v)) = (parts.next(), parts.next()) else {
            continue;
        };
        map.entry(n.to_string())
            .or_default()
            .insert(v.trim_start_matches('v').to_string());
    }
    map
}

/// What the module actually links, which is where the X25519 split shows: the box's own graph has
/// one version of each crate, and the second copies appear only next to konclave-seal. Every crate
/// the feature gives a second version must be on the allowlist, with versions it names. Without the
/// feature the module reaches none of the box's crates.
#[test]
fn the_hybrid_feature_adds_only_allowed_copies_to_the_module() {
    let allowed: BTreeMap<_, BTreeSet<String>> = ALLOWED_COPIES
        .iter()
        .map(|(n, vs)| (*n, vs.iter().map(|v| v.to_string()).collect()))
        .collect();
    for t in TARGETS {
        let off = module_versions(t, false);
        let on = module_versions(t, true);
        for name in ["xwing-box", "x-wing", "ml-kem"] {
            assert!(
                !off.contains_key(name),
                "{t}: {name} is in the module with the feature off"
            );
            assert!(
                on.contains_key(name),
                "{t}: {name} is missing with the feature on"
            );
        }
        let mut added = BTreeSet::new();
        for (n, vs) in &on {
            if vs.len() > 1 && off.get(n) != Some(vs) {
                added.insert(n.as_str());
                let want = allowed
                    .get(n.as_str())
                    .unwrap_or_else(|| panic!("{t}: {n} {vs:?} is a copy outside the allowlist"));
                assert!(
                    vs.is_subset(want),
                    "{t}: {n} {vs:?} is not within the allowlist {want:?}"
                );
            }
        }
        // The split the ADR accepts, named so a change in it is seen rather than absorbed. The module
        // already links two crypto-common, cpufeatures and rand_core without the feature (orchard
        // 0.16 and rand 0.10 brought the newer ones), so the feature itself adds only these three.
        let expect: BTreeSet<&str> = ["x25519-dalek", "curve25519-dalek", "digest"]
            .into_iter()
            .collect();
        assert_eq!(added, expect, "{t}: the second copies the feature adds");
    }
}

/// Package names in the normal graph of `package` on the host, with `features` on.
fn host_packages(package: &str, features: Option<&str>) -> BTreeSet<String> {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let mut cmd = Command::new(cargo);
    cmd.current_dir(workspace_root())
        .args(["tree", "--locked", "-p", package, "-e", "normal"])
        .args(["--prefix", "none", "--format", "{p}"]);
    if let Some(f) = features {
        cmd.args(["--features", f]);
    }
    let out = cmd.output().expect("cargo tree runs");
    assert!(
        out.status.success(),
        "cargo tree -p {package} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .filter_map(|l| l.split(' ').next())
        .map(str::to_string)
        .collect()
}

fn workspace_members() -> BTreeSet<String> {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let out = Command::new(cargo)
        .current_dir(workspace_root())
        .args([
            "tree",
            "--locked",
            "--workspace",
            "--depth",
            "0",
            "-e",
            "normal",
        ])
        .args(["--prefix", "none", "--format", "{p}"])
        .output()
        .expect("cargo tree runs");
    assert!(out.status.success(), "cargo tree --workspace failed");
    String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .filter_map(|l| l.split(' ').next())
        .filter(|n| !n.is_empty())
        .map(str::to_string)
        .collect()
}

/// `konclave-seal`'s `hybrid` feature is what links the box, and nothing turns it on: no product
/// crate of the workspace reaches `xwing-box` in a default build, and `konclave-seal` itself does
/// not without the feature. The `hybrid` feature of `konclave-wasm` is the module graph's own test.
#[test]
fn the_box_is_linked_only_when_the_hybrid_feature_is_asked_for() {
    assert!(!host_packages("konclave-seal", None).contains("xwing-box"));
    let on = host_packages("konclave-seal", Some("hybrid"));
    assert!(on.contains("xwing-box") && on.contains("x-wing"));
    assert!(host_packages("konclave-seal", Some("kat")).contains("xwing-box"));
    // Every member of the workspace but the box and the seal crate, read from the workspace
    // itself so a member added later (or the desktop shell) is not left out of a hand list.
    let products = workspace_members();
    for must in [
        "konclave-wasm",
        "orchestrator",
        "helper-server",
        "konclave-tauri",
    ] {
        assert!(products.contains(must), "the workspace lists {must}");
    }
    for product in products
        .iter()
        .filter(|p| !matches!(p.as_str(), "xwing-box" | "konclave-seal"))
    {
        let g = host_packages(product, None);
        for pq in ["xwing-box", "x-wing", "ml-kem"] {
            assert!(!g.contains(pq), "{product} links {pq} in a default build");
        }
    }
}
