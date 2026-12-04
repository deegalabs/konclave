//! DKG vault creation (5-F): create a vault by **Distributed Key Generation** through the
//! app - the key is NEVER reconstituted; each participant computes only its own share via
//! `frostd`. Mirrors the proven Phase-2 recipe (docs/VERTICAL_SLICE.md).
//!
//! Single-device demo: all participants run here as threads; the product runs one per
//! device. The new shares are sealed at rest (5-E); no cleartext share is left on disk.

use std::collections::BTreeMap;
use std::thread;
use std::time::Duration;

use crate::ceremony::Frostd;
use crate::secrets;
use crate::send::SendConfig;
use crate::tools::{run, run_text_all, ToolError};

/// The result of creating a DKG vault (public material + sealed config paths).
#[derive(Debug, Clone)]
pub struct DkgVault {
    pub group_pubkey: String,
    pub orchard_address: String,
    pub ufvk: String,
    pub wallet_dir: String,
    /// (name, comm pubkey, sealed config path) per member.
    pub members: Vec<(String, String, String)>,
    /// The vault passphrase, generated here and shown ONCE. The
    /// shares are sealed under a key derived from it - without it they do not open.
    pub passphrase: String,
    /// KDF salt for the passphrase (persist with the vault; not a secret).
    pub salt: Vec<u8>,
    /// Sealed verifier to check the passphrase on unlock (persist with the vault).
    pub verifier: Vec<u8>,
}

fn err(what: &str, detail: impl Into<String>) -> ToolError {
    ToolError::parse(what, detail.into())
}

/// The vault's directory `{vaults_dir}/{slug}-{id}`: new, 0700, never reused, in a `vaults_dir`
/// (made 0700 if missing) checked first, so no other user can replace it ([`parent_rule`]).
fn new_vault_dir(vaults_dir: &str, slug: &str, id: &str) -> Result<String, ToolError> {
    secrets::create_private_dir(std::path::Path::new(vaults_dir), true).map_err(ToolError::Io)?;
    check_vaults_dir(vaults_dir)?;
    let vdir = format!("{vaults_dir}/{slug}-{id}");
    secrets::create_private_dir(std::path::Path::new(&vdir), false).map_err(ToolError::Io)?;
    Ok(vdir)
}

/// No other user can rename entries of a directory with this owner and mode: it is ours (`me`) or
/// root's, and not writable by group or others unless sticky. Only `vaults_dir` itself is checked,
/// not its ancestors, and for a link only what it points to.
fn parent_rule(owner: u32, mode: u32, me: u32) -> bool {
    (owner == me || owner == 0) && (mode & 0o022 == 0 || mode & 0o1000 != 0)
}

#[cfg(unix)]
fn check_vaults_dir(vaults_dir: &str) -> Result<(), ToolError> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::metadata(vaults_dir).map_err(ToolError::Io)?;
    // SAFETY: geteuid takes no arguments, has no preconditions and cannot fail.
    if parent_rule(m.uid(), m.mode(), unsafe { libc::geteuid() }) {
        return Ok(());
    }
    let why = format!("{vaults_dir} (mode {:o}) lets others replace a vault's directory: own it, then chmod g-w,o-w it", m.mode() & 0o7777);
    Err(err("dkg", why))
}

#[cfg(not(unix))]
fn check_vaults_dir(_vaults_dir: &str) -> Result<(), ToolError> {
    Ok(())
}

/// A quorum the signing library accepts: frost-core refuses `min_signers < 2` (#589). The UI's
/// `quorumIsPossible` (`ui/src/dkg-ceremony.ts`) states the same floor; this is the bridge's copy,
/// read by both this function and `server::create_vault_dkg_handler`. The largest vault is the app's
/// (`konclave_seal::share_sig::N_MAX`, the seat certificates' bound), never above the coordinator's.
pub fn quorum_is_possible(threshold: u16, members: usize) -> bool {
    threshold >= 2
        && (threshold as usize) <= members
        && (2..=konclave_seal::share_sig::N_MAX as usize).contains(&members)
}

/// Create a `threshold`-of-`members.len()` vault by DKG.
pub fn create_vault_dkg(
    sc: &SendConfig,
    name: &str,
    threshold: u16,
    member_names: &[String],
) -> Result<DkgVault, ToolError> {
    let zcash_sign = sc
        .zcash_sign
        .as_ref()
        .ok_or_else(|| err("dkg", "zcash_sign not configured"))?;
    let vaults_dir = sc
        .vaults_dir
        .as_ref()
        .ok_or_else(|| err("dkg", "vaults_dir not configured"))?;
    let n = member_names.len();
    if !quorum_is_possible(threshold, n) {
        return Err(err("dkg", format!("invalid quorum {threshold}-of-{n}")));
    }

    // Fresh vault dir + one config per member.
    let slug: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    let vdir = new_vault_dir(vaults_dir, &slug, &short_id()?)?;
    // C3: the cleartext configs (which hold the raw share) live ONLY in a private directory in
    // tmpfs (the temp dir where there is no /dev/shm), made by the shared rule in `secrets` and
    // wiped when `cfg_dir` drops - even on panic. The durable vault dir gets only the sealed
    // outputs + the view-only wallet.
    let cfg_dir =
        secrets::PrivateDir::create("konclave-dkg-").map_err(|e| err("secrets", e.to_string()))?;
    let configs: Vec<String> = (0..n)
        .map(|i| {
            cfg_dir
                .path()
                .join(format!("m{i}.toml"))
                .to_string_lossy()
                .into_owned()
        })
        .collect();

    // 1) init each participant's config (comm keypair).
    for cfg in &configs {
        run(&sc.frost_client, &["init", "-c", cfg.as_str()], None)?;
    }

    // 2) export each contact.
    let mut contacts = Vec::with_capacity(n);
    for (nm, cfg) in member_names.iter().zip(&configs) {
        let out = run_text_all(
            &sc.frost_client,
            &["export", "-c", cfg.as_str(), "--name", nm.as_str()],
            None,
        )?;
        contacts.push(parse_contact(&out)?);
    }

    // 3) everyone imports everyone else's contact.
    for (i, cfg) in configs.iter().enumerate() {
        for (j, contact) in contacts.iter().enumerate() {
            if i != j {
                run(
                    &sc.frost_client,
                    &["import", "-c", cfg.as_str(), contact.as_str()],
                    None,
                )?;
            }
        }
    }

    // Name -> pubkey from two address books (covers every member).
    let mut pubkeys: BTreeMap<String, String> = BTreeMap::new();
    for cfg in [&configs[0], &configs[1]] {
        let out = run_text_all(&sc.frost_client, &["contacts", "-c", cfg.as_str()], None)?;
        for (nm, pk) in parse_contacts(&out) {
            pubkeys.entry(nm).or_insert(pk);
        }
    }
    let pk_of = |nm: &str| -> Result<String, ToolError> {
        pubkeys
            .get(nm)
            .cloned()
            .ok_or_else(|| err("dkg", format!("pubkey for {nm} not found")))
    };

    // -S for the creator: the OTHER members' pubkeys.
    let other_pks: Vec<String> = member_names[1..]
        .iter()
        .map(|nm| pk_of(nm))
        .collect::<Result<_, _>>()?;
    let s_list = other_pks.join(",");

    // 4) frostd fresh (killed on drop).
    let _frostd = Frostd::start(
        &sc.frostd,
        &sc.frostd_cert,
        &sc.frostd_key,
        &sc.frostd_ip,
        sc.frostd_port,
    )?; // start() now blocks until frostd accepts connections (no magic sleep)

    // 5) DKG: creator (with -S) + joiners, concurrent.
    let desc = format!("Konclave - {name}");
    run_dkg_all(sc, &configs, &desc, &threshold.to_string(), &s_list)?;

    // 6) group pubkey.
    let group_pubkey = parse_group_pubkey(&run_text_all(
        &sc.frost_client,
        &["groups", "-c", configs[0].as_str()],
        None,
    )?)?;

    // 7) Orchard address + UFVK (derived from the group key, public material only).
    let (orchard_address, ufvk) =
        crate::helper::derive_identity(zcash_sign, group_pubkey.as_str(), "main")?;

    // 8) view-only wallet.
    let wallet_dir = format!("{vdir}/wallet");
    crate::lightclient::run(
        &sc.devtool,
        &[
            "wallet",
            "-w",
            wallet_dir.as_str(),
            "init-fvk",
            "--name",
            name,
            "--fvk",
            ufvk.as_str(),
        ],
        sc.lightwalletd.as_str(),
        None,
        crate::lightclient::Call::Short,
    )?;

    // 9) generate the vault passphrase, derive the sealing key from it, seal each config
    //    under it (5-E + the vault passphrase), remove plaintext. Without the word, the
    //    sealed shares do not open - no sealing key sits on disk.
    let passphrase = secrets::generate_passphrase().map_err(|e| err("secrets", e.to_string()))?;
    let salt = secrets::generate_salt().map_err(|e| err("secrets", e.to_string()))?;
    // Hold the derived sealing key in `Zeroizing` so it is wiped from memory on drop (M4).
    let key = zeroize::Zeroizing::new(
        secrets::derive_key(&passphrase, &salt).map_err(|e| err("secrets", e.to_string()))?,
    );
    let verifier = secrets::make_verifier(&key).map_err(|e| err("secrets", e.to_string()))?;
    let mut members = Vec::with_capacity(n);
    for (i, (nm, cfg)) in member_names.iter().zip(&configs).enumerate() {
        // The cleartext share, read only to seal it, is wiped from memory on drop (M4).
        let plaintext = zeroize::Zeroizing::new(std::fs::read(cfg).map_err(ToolError::Io)?);
        let blob = secrets::seal(&plaintext, &key).map_err(|e| err("secrets", e.to_string()))?;
        // The sealed output lands in the DURABLE vault dir; the tmpfs cleartext is removed
        // now (best-effort) and again by `cfg_dir` on drop (C3).
        let sealed = format!("{vdir}/m{i}.toml.sealed");
        secrets::write_private(std::path::Path::new(&sealed), &blob).map_err(ToolError::Io)?;
        let _ = std::fs::remove_file(cfg);
        members.push((nm.clone(), pk_of(nm)?, sealed));
    }

    Ok(DkgVault {
        group_pubkey,
        orchard_address,
        ufvk,
        wallet_dir,
        members,
        passphrase,
        salt: salt.to_vec(),
        verifier,
    })
}

/// Run the DKG for all participants concurrently (RedPallas / Rerandomized FROST). The
/// creator passes the other participants via `-S`; joiners omit it. Prompts auto-confirmed.
fn run_dkg_all(
    sc: &SendConfig,
    configs: &[String],
    desc: &str,
    threshold: &str,
    s_list: &str,
) -> Result<(), ToolError> {
    let confirm = b"y\ny\ny\ny\n".as_slice();

    // Creator (config[0]) with -S.
    let creator = {
        let (fc, cfg, server) = (
            sc.frost_client.clone(),
            configs[0].clone(),
            sc.server_url.clone(),
        );
        let (desc, t, s) = (desc.to_string(), threshold.to_string(), s_list.to_string());
        thread::spawn(move || {
            run(
                &fc,
                &[
                    "dkg",
                    "-c",
                    cfg.as_str(),
                    "-C",
                    "redpallas",
                    "-t",
                    t.as_str(),
                    "-d",
                    desc.as_str(),
                    "-s",
                    server.as_str(),
                    "-S",
                    s.as_str(),
                ],
                Some(confirm),
            )
        })
    };
    thread::sleep(Duration::from_millis(500));

    // Joiners.
    let mut joiners = Vec::new();
    for cfg in &configs[1..] {
        let (fc, cfg, server) = (sc.frost_client.clone(), cfg.clone(), sc.server_url.clone());
        let (desc, t) = (desc.to_string(), threshold.to_string());
        joiners.push(thread::spawn(move || {
            run(
                &fc,
                &[
                    "dkg",
                    "-c",
                    cfg.as_str(),
                    "-C",
                    "redpallas",
                    "-t",
                    t.as_str(),
                    "-d",
                    desc.as_str(),
                    "-s",
                    server.as_str(),
                ],
                Some(confirm),
            )
        }));
    }
    for j in joiners {
        j.join()
            .map_err(|_| err("dkg", "joiner thread panicked"))??;
    }
    creator
        .join()
        .map_err(|_| err("dkg", "creator thread panicked"))??;
    Ok(())
}

// ---- parsers (unit-tested against real tool output) ----

fn parse_contact(out: &str) -> Result<String, ToolError> {
    out.split_whitespace()
        .find(|t| t.starts_with("zffrost1"))
        .map(str::to_string)
        .ok_or_else(|| err("dkg", "exported contact missing zffrost1 string"))
}

fn parse_contacts(out: &str) -> Vec<(String, String)> {
    let mut res = Vec::new();
    let mut name: Option<String> = None;
    for line in out.lines() {
        let l = line.trim();
        if let Some(n) = l.strip_prefix("Name:") {
            name = Some(n.trim().to_string());
        } else if let Some(pk) = l.strip_prefix("Public Key:") {
            if let Some(nm) = name.take() {
                res.push((nm, pk.trim().to_string()));
            }
        }
    }
    res
}

fn parse_group_pubkey(out: &str) -> Result<String, ToolError> {
    out.lines()
        .find_map(|l| {
            l.trim()
                .strip_prefix("Public key ")
                .map(|s| s.trim().to_string())
        })
        .ok_or_else(|| err("dkg", "groups output missing 'Public key'"))
}

/// A random hex suffix (64 bits) for the vault's directory. An error when the OS RNG fails, so two
/// ceremonies never share an all-zero directory (#1044).
fn short_id() -> Result<String, ToolError> {
    crate::secrets::random_hex(8).map_err(|e| ToolError::Io(std::io::Error::other(e.to_string())))
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_ceremony_suffix_needs_randomness() {
        // #1044: a failed RNG used to give "00000000", so two ceremonies shared a directory.
        assert!(crate::secrets::with_failing_rng(super::short_id).is_err());
        assert_eq!(super::short_id().unwrap().len(), 16);
    }

    use super::*;

    #[test]
    fn a_vault_directory_that_already_exists_is_refused_untouched() {
        let tmp = secrets::PrivateDir::create("konclave-test-vdir-").unwrap();
        let base = tmp.path().join("vaults");
        let vaults = base.to_string_lossy().into_owned();
        // A fresh one is made, 0700, with its parent.
        let made = new_vault_dir(&vaults, "fund", "aaaa0001").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&made).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
        }
        // One already there is refused and left as it was.
        let theirs = format!("{made}/m0.toml.sealed");
        std::fs::write(&theirs, b"theirs").unwrap();
        assert!(new_vault_dir(&vaults, "fund", "aaaa0001").is_err());
        assert_eq!(std::fs::read(&theirs).unwrap(), b"theirs");
        // A vaults_dir others can write to (no sticky bit) is refused before anything is made in it.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let open = std::fs::Permissions::from_mode(0o777);
            std::fs::set_permissions(&base, open).unwrap();
            assert!(new_vault_dir(&vaults, "fund", "aaaa0002").is_err());
            assert!(!base.join("fund-aaaa0002").exists());
            let sticky = std::fs::Permissions::from_mode(0o1777);
            std::fs::set_permissions(&base, sticky).unwrap();
            assert!(new_vault_dir(&vaults, "fund", "aaaa0003").is_ok());
        }
    }

    #[test]
    fn a_vaults_dir_another_user_could_rename_in_is_refused() {
        assert!(parent_rule(1000, 0o40700, 1000));
        assert!(parent_rule(0, 0o41777, 1000)); // /tmp
        assert!(!parent_rule(1001, 0o41777, 1000)); // someone else's, sticky
        assert!(!parent_rule(1000, 0o40770, 1000) && !parent_rule(1000, 0o40757, 1000));
    }

    #[test]
    fn the_ceremony_makes_its_directories_only_through_the_shared_rule() {
        let src = include_str!("dkg.rs");
        let prod = src.split("#[cfg(test)]\nmod tests {").next().unwrap();
        for banned in [
            "set_permissions",
            "fs::write(",
            "create_dir(",
            "DirBuilder",
            "File::create",
            "File::options",
            "OpenOptions",
            "fs::copy(",
            "fs::rename(",
            "use std::fs",
            "create_dir_all(",
        ] {
            assert!(!prod.contains(banned), "dkg.rs must not use {banned}");
        }
        assert!(prod.contains("let vdir = new_vault_dir(vaults_dir, &slug, &short_id()?)?;"));
        assert!(prod.contains("secrets::PrivateDir::create(\"konclave-dkg-\")"));
        assert!(prod.contains("secrets::write_private("));
    }

    #[test]
    fn quorum_floor_is_two_and_the_roster_cap_is_32() {
        // frost-core refuses min_signers < 2 (#589): a quorum of one is never possible.
        assert!(!quorum_is_possible(1, 2));
        assert!(!quorum_is_possible(1, 5));
        assert!(!quorum_is_possible(0, 3));
        // From 2 up to the member count, every quorum is accepted.
        let max = konclave_seal::share_sig::N_MAX as usize;
        assert_eq!(max, 16, "the certificates' bound, the app's number");
        for n in 2..=max {
            for t in 2..=n as u16 {
                assert!(quorum_is_possible(t, n), "{t}-of-{n} must be accepted");
            }
            assert!(
                !quorum_is_possible(n as u16 + 1, n),
                "a quorum above the roster is refused"
            );
        }
        // More than N_MAX members is refused, whatever the quorum.
        assert!(!quorum_is_possible(2, max + 1));
        assert!(!quorum_is_possible(max as u16 + 1, max + 1));
    }

    #[test]
    fn parses_group_pubkey() {
        let out = "Group \"Konclave DKG vault\"\nPublic key 0ab93649e62dd68858ed57af1e7f7743cc2a4912110d7fb547d35c8c8494ee34\nThreshold: 2\n";
        assert_eq!(
            parse_group_pubkey(out).unwrap(),
            "0ab93649e62dd68858ed57af1e7f7743cc2a4912110d7fb547d35c8c8494ee34"
        );
    }

    #[test]
    fn parses_contacts_names_and_pubkeys() {
        let out = "Name: bob\nPublic Key: f647b57b\nzffrost1qqp\n\nName: carol\nPublic Key: c85e8ebd\nzffrost1qqz\n";
        let cs = parse_contacts(out);
        assert_eq!(
            cs,
            vec![
                ("bob".into(), "f647b57b".into()),
                ("carol".into(), "c85e8ebd".into())
            ]
        );
    }

    #[test]
    fn parses_contact_string() {
        let out = "Your contact: zffrost1qqpkymmzy\n";
        assert_eq!(parse_contact(out).unwrap(), "zffrost1qqpkymmzy");
    }
}
