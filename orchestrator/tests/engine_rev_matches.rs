//! The Zcash crates come from one librustzcash rev in two builds: the workspace (the coordinator, the
//! signer and the browser module) and the engine's `zcash-devtool` (its recorded lockfile). A rev
//! moved in one and not the other gives a devtool that proves and sends for a different consensus
//! than the signer builds for. This test reads both locks and the record that names the rev, and
//! fails unless all three agree.

use std::collections::BTreeSet;
use std::path::Path;

fn read(rel: &str) -> String {
    let p = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join(rel);
    std::fs::read_to_string(&p).unwrap_or_else(|e| panic!("read {}: {e}", p.display()))
}

/// Every `source = "git+..."` line of a Cargo.lock, as written.
fn git_sources(lock: &str) -> BTreeSet<String> {
    lock.lines()
        .filter_map(|l| l.strip_prefix("source = \"git+"))
        .map(|s| s.trim_end_matches('"').to_string())
        .collect()
}

/// The value of `key = "..."` inside the `[section]` of engine/versions.lock.
fn record(lock: &str, section: &str, key: &str) -> String {
    let start = lock
        .find(&format!("\n[{section}]\n"))
        .unwrap_or_else(|| panic!("engine/versions.lock has no [{section}]"));
    let body = &lock[start + section.len() + 4..];
    let body = &body[..body.find("\n[").unwrap_or(body.len())];
    body.lines()
        .find_map(|l| {
            let (k, v) = l.split_once('=')?;
            (k.trim() == key).then(|| {
                v.split('#')
                    .next()
                    .unwrap()
                    .trim()
                    .trim_matches('"')
                    .to_string()
            })
        })
        .unwrap_or_else(|| panic!("[{section}] has no {key}"))
}

/// The `source` of each `[[package]]` named `name` in a Cargo.lock (empty string for a path crate).
fn sources_of(lock: &str, name: &str) -> Vec<String> {
    lock.split("[[package]]")
        .filter(|p| p.lines().any(|l| l == format!("name = \"{name}\"")))
        .map(|p| {
            p.lines()
                .find_map(|l| l.strip_prefix("source = \""))
                .unwrap_or("")
                .trim_end_matches('"')
                .to_string()
        })
        .collect()
}

#[test]
fn the_workspace_and_the_engine_devtool_take_the_zcash_crates_from_the_recorded_rev() {
    let versions = read("engine/versions.lock");
    let rev = record(&versions, "source.zcash-devtool-nu8", "librustzcash_rev");
    assert_eq!(rev.len(), 40, "the rev is recorded in full: {rev}");
    assert!(rev.bytes().all(|b| b.is_ascii_hexdigit()), "{rev}");
    let want: BTreeSet<String> = [format!(
        "https://github.com/zcash/librustzcash?rev={rev}#{rev}"
    )]
    .into();

    let workspace = git_sources(&read("Cargo.lock"));
    assert_eq!(
        workspace, want,
        "the workspace's git sources are the recorded rev and nothing else"
    );

    let devtool = git_sources(&read(&record(
        &versions,
        "source.zcash-devtool-nu8",
        "lockfile",
    )));
    assert_eq!(
        devtool, want,
        "the devtool's git sources are the recorded rev and nothing else"
    );

    // The set of git sources alone would pass with one crate back on crates.io: check per crate.
    let manifest = read("Cargo.toml");
    let pinned: Vec<&str> = manifest
        .lines()
        .filter(|l| !l.trim_start().starts_with('#'))
        .filter(|l| l.contains("github.com/zcash/librustzcash"))
        .collect();
    assert_eq!(pinned.len(), 14, "the 14 patched crates");
    let devtool_lock = read(&record(&versions, "source.zcash-devtool-nu8", "lockfile"));
    let workspace_lock = read("Cargo.lock");
    let source = format!("git+https://github.com/zcash/librustzcash?rev={rev}#{rev}");
    for l in pinned {
        assert!(l.contains(&format!("rev = \"{rev}\"")), "{l}");
        let name = l.split_whitespace().next().unwrap();
        for (which, lock) in [("workspace", &workspace_lock), ("devtool", &devtool_lock)] {
            assert_eq!(
                sources_of(lock, name),
                vec![source.clone()],
                "{which}: {name} resolves once, from the recorded rev"
            );
        }
    }
}
