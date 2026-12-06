//! At-rest protection for FROST shares - the security debt from the slice.
//!
//! `frost-client` writes the config (which contains the private share) in clear. We
//! never leave that on disk: the config is **sealed** with XChaCha20-Poly1305 under a
//! 32-byte key held in the OS keychain, and only ever **unsealed** into a short-lived
//! file (0600, in tmpfs when available) for the moment a tool needs it.
//!
//! Crypto is a vetted library (`chacha20poly1305`), never hand-rolled. The keychain
//! is abstracted behind [`KeyStore`] so the domain logic is testable with a fake and
//! the real OS-backed store is wired at the Tauri layer (Windows Credential Manager /
//! macOS Keychain / Linux Secret Service).

use std::path::{Path, PathBuf};

use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};
use zeroize::Zeroizing;

const NONCE_LEN: usize = 24;

#[derive(Debug, PartialEq, Eq)]
pub enum SecretError {
    /// The OS RNG failed.
    Rng,
    /// Encryption failed.
    Seal,
    /// Decryption/authentication failed - wrong key or tampered ciphertext.
    Unseal,
    /// The sealed blob is too short to contain a nonce.
    Malformed,
    /// The key store could not provide a key.
    KeyStore(String),
    /// An I/O error handling the unsealed material.
    Io(String),
    /// Key derivation from the passphrase failed.
    Kdf,
}

impl std::fmt::Display for SecretError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SecretError::Rng => write!(f, "the operating system RNG failed"),
            SecretError::Seal => write!(f, "failed to encrypt secret"),
            SecretError::Unseal => {
                write!(f, "failed to decrypt secret (wrong key or tampered data)")
            }
            SecretError::Malformed => write!(f, "sealed blob is malformed"),
            SecretError::KeyStore(e) => write!(f, "key store error: {e}"),
            SecretError::Io(e) => write!(f, "io error: {e}"),
            SecretError::Kdf => write!(f, "failed to derive key from passphrase"),
        }
    }
}

impl std::error::Error for SecretError {}

fn random(buf: &mut [u8]) -> Result<(), SecretError> {
    #[cfg(test)]
    if RNG_FAILS.with(|f| f.get()) {
        return Err(SecretError::Rng);
    }
    getrandom::getrandom(buf).map_err(|_| SecretError::Rng)
}

#[cfg(test)]
thread_local! {
    static RNG_FAILS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Runs `f` with this thread's OS RNG failing, so a test can show what a caller does then (#1044).
#[cfg(test)]
pub(crate) fn with_failing_rng<T>(f: impl FnOnce() -> T) -> T {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            RNG_FAILS.with(|x| x.set(false));
        }
    }
    RNG_FAILS.with(|x| x.set(true));
    let _reset = Reset;
    f()
}

/// `len` random bytes from the OS RNG, as lowercase hex. The one place the crate mints a random
/// id or token: it fails when the RNG fails, so a caller never gets an all-zero value it would
/// take for a fresh one (#1044).
pub fn random_hex(len: usize) -> Result<String, SecretError> {
    random_hex_with(len, random)
}

/// [`random_hex`] over a given fill function, so a test can make the RNG fail.
fn random_hex_with(
    len: usize,
    fill: impl FnOnce(&mut [u8]) -> Result<(), SecretError>,
) -> Result<String, SecretError> {
    let mut b = vec![0u8; len];
    fill(&mut b)?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

/// Seal `plaintext` under `key`, returning `nonce || ciphertext+tag`.
pub fn seal(plaintext: &[u8], key: &[u8; 32]) -> Result<Vec<u8>, SecretError> {
    let cipher = XChaCha20Poly1305::new(Key::from_slice(key));
    let mut nonce = [0u8; NONCE_LEN];
    random(&mut nonce)?;
    let ciphertext = cipher
        .encrypt(XNonce::from_slice(&nonce), plaintext)
        .map_err(|_| SecretError::Seal)?;
    let mut out = Vec::with_capacity(NONCE_LEN + ciphertext.len());
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

/// Unseal a `nonce || ciphertext+tag` blob under `key`. Authentication failure
/// (wrong key or tampering) is an explicit error.
pub fn unseal(sealed: &[u8], key: &[u8; 32]) -> Result<Vec<u8>, SecretError> {
    if sealed.len() < NONCE_LEN {
        return Err(SecretError::Malformed);
    }
    let (nonce, ciphertext) = sealed.split_at(NONCE_LEN);
    let cipher = XChaCha20Poly1305::new(Key::from_slice(key));
    cipher
        .decrypt(XNonce::from_slice(nonce), ciphertext)
        .map_err(|_| SecretError::Unseal)
}

/// Somewhere to keep the per-vault sealing key. The real implementation is backed by
/// the OS keychain and lives at the Tauri layer; the domain depends only on this trait.
pub trait KeyStore {
    /// Fetch the vault's 32-byte sealing key, creating and persisting it on first use.
    fn get_or_create_key(&self, vault_id: &str) -> Result<[u8; 32], SecretError>;
}

/// Generate a fresh random 32-byte key.
pub fn generate_key() -> Result<[u8; 32], SecretError> {
    let mut k = [0u8; 32];
    random(&mut k)?;
    Ok(k)
}

/// Service name under which per-vault sealing keys live in the OS keychain.
const KEYCHAIN_SERVICE: &str = "konclave-sealing-key";

/// OS-keychain-backed [`KeyStore`] (audit C2): the per-vault 32-byte sealing key lives in
/// the platform credential store (Windows Credential Manager / macOS Keychain / Linux
/// Secret Service) instead of a 0600 file on disk. The account is the vault id.
///
/// The native backend is selected by the app enabling `keyring`'s platform feature per
/// target; with no backend (e.g. this headless CI) the store errors clearly, and the
/// unit tests drive it through `keyring`'s in-memory mock.
pub struct KeychainStore;

impl KeyStore for KeychainStore {
    fn get_or_create_key(&self, vault_id: &str) -> Result<[u8; 32], SecretError> {
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, vault_id)
            .map_err(|e| SecretError::KeyStore(e.to_string()))?;
        match entry.get_secret() {
            Ok(bytes) => bytes
                .as_slice()
                .try_into()
                .map_err(|_| SecretError::KeyStore("stored key is not 32 bytes".into())),
            Err(keyring::Error::NoEntry) => {
                // First use on this device: mint a key and persist it in the keychain.
                let key = generate_key()?;
                entry
                    .set_secret(&key)
                    .map_err(|e| SecretError::KeyStore(e.to_string()))?;
                Ok(key)
            }
            Err(e) => Err(SecretError::KeyStore(e.to_string())),
        }
    }
}

// ---- vault passphrase ----
//
// The passphrase derives the sealing key (Argon2id, memory-hard) with a per-vault salt.
// Without the word, the sealed shares do not open - no sealing key sits on disk. This is
// a product access-lock strengthened by a real KDF, distinct from the FROST quorum
// guarantee (§14): losing the word means the sealed share on this device is unrecoverable.

/// Salt length for [`derive_key`] (Argon2 requires ≥ 8 bytes).
pub const SALT_LEN: usize = 16;
/// How many words a generated passphrase has. 6 words over the 128-word list is ~42 bits
/// of entropy (was 4 = ~28); combined with the memory-hard KDF this moves an offline guess
/// of the on-disk sealed shares from hours to years for a serious attacker. The list length
/// is a power of two so `byte % len` stays a uniform draw (guarded by a test).
pub const PASSPHRASE_WORDS: usize = 6;
/// Known plaintext sealed under the derived key so a passphrase can be *verified*
/// (on "unlock") without opening a real share.
const VERIFY_MAGIC: &[u8] = b"konclave-vault-unlock-v1";

/// Derive the 32-byte sealing key from a passphrase + per-vault salt (Argon2id).
/// Deterministic: same inputs → same key; any change → a key that cannot unseal.
pub fn derive_key(passphrase: &str, salt: &[u8]) -> Result<[u8; 32], SecretError> {
    let mut key = [0u8; 32];
    argon2::Argon2::default()
        .hash_password_into(passphrase.as_bytes(), salt, &mut key)
        .map_err(|_| SecretError::Kdf)?;
    Ok(key)
}

/// A fresh random salt for a new vault's passphrase.
pub fn generate_salt() -> Result<[u8; SALT_LEN], SecretError> {
    let mut s = [0u8; SALT_LEN];
    random(&mut s)?;
    Ok(s)
}

/// Generate a memorable passphrase: `PASSPHRASE_WORDS` words joined by '-' (no accents,
/// easy to write down and type). Shown once at vault creation.
pub fn generate_passphrase() -> Result<String, SecretError> {
    let mut idx = [0u8; PASSPHRASE_WORDS];
    random(&mut idx)?;
    let words: Vec<&str> = idx
        .iter()
        .map(|b| WORDLIST[*b as usize % WORDLIST.len()])
        .collect();
    Ok(words.join("-"))
}

/// Seal a fixed marker under `key` so the passphrase can later be verified.
pub fn make_verifier(key: &[u8; 32]) -> Result<Vec<u8>, SecretError> {
    seal(VERIFY_MAGIC, key)
}

/// True when `key` opens `verifier` (i.e. the passphrase that derived `key` is correct).
pub fn verify(key: &[u8; 32], verifier: &[u8]) -> bool {
    matches!(unseal(verifier, key), Ok(m) if m == VERIFY_MAGIC)
}

/// 128 simple, accent-free Portuguese words - enough to be memorable; the memory-hard
/// KDF does the heavy lifting against guessing. (Product lock, not the FROST guarantee.)
const WORDLIST: &[&str] = &[
    "cedro",
    "barco",
    "pedra",
    "chave",
    "monte",
    "folha",
    "vento",
    "praia",
    "campo",
    "porto",
    "livro",
    "ponte",
    "nuvem",
    "trigo",
    "areia",
    "lagoa",
    "serra",
    "coral",
    "manga",
    "cacau",
    "prata",
    "ouro",
    "ferro",
    "vidro",
    "linho",
    "seda",
    "lenha",
    "carvao",
    "raiz",
    "galho",
    "flor",
    "fruto",
    "mel",
    "sal",
    "cera",
    "corda",
    "rede",
    "vela",
    "remo",
    "mastro",
    "farol",
    "cais",
    "duna",
    "gruta",
    "cume",
    "vale",
    "rio",
    "fonte",
    "poco",
    "trilha",
    "mapa",
    "bussola",
    "norte",
    "sul",
    "leste",
    "oeste",
    "aurora",
    "brisa",
    "orvalho",
    "geada",
    "raio",
    "trovao",
    "chuva",
    "neve",
    "gelo",
    "brasa",
    "chama",
    "fumaca",
    "cinza",
    "faisca",
    "tigre",
    "lobo",
    "raposa",
    "coruja",
    "falcao",
    "gaviao",
    "garca",
    "cisne",
    "pato",
    "ganso",
    "abelha",
    "formiga",
    "grilo",
    "besouro",
    "libelula",
    "aranha",
    "cobra",
    "lagarto",
    "sapo",
    "peixe",
    "baleia",
    "golfinho",
    "polvo",
    "camarao",
    "ostra",
    "concha",
    "estrela",
    "medusa",
    "alga",
    "musgo",
    "roble",
    "faia",
    "pinho",
    "salgueiro",
    "bambu",
    "junco",
    "espiga",
    "grao",
    "farinha",
    "massa",
    "queijo",
    "leite",
    "manteiga",
    "azeite",
    "cacto",
    "palma",
    "figo",
    "uva",
    "amora",
    "pinha",
    "castanha",
    "avela",
    "noz",
    "amendoa",
    "canela",
    "cravo",
    "gengibre",
    "pimenta",
];

/// A short-lived file holding unsealed plaintext, removed on drop (best-effort) so it
/// cannot outlive the operation even on panic.
struct EphemeralFile {
    path: PathBuf,
}

/// Unsealed shares and specs are `konclave-<16 hex>.tmp`; a tool's output ([`PrivateOutPath`]) is
/// `konclave-out-<16 hex>.tmp`. The boot sweep takes only the second: a share file belongs to a
/// running local bridge or CLI that the sweep must never pull out from under it.
const EPHEMERAL_PREFIX: &str = "konclave-";
const OUT_PREFIX: &str = "konclave-out-";
const EPHEMERAL_SUFFIX: &str = ".tmp";

/// The private directory: tmpfs (never touches disk) when available, else the temp dir.
fn private_dir() -> PathBuf {
    if Path::new("/dev/shm").is_dir() {
        PathBuf::from("/dev/shm")
    } else {
        std::env::temp_dir()
    }
}

/// A fresh name in `dir`: `prefix`, 64 random bits in hex, `ext`. Fails when the OS RNG fails. Every
/// short-lived private file and directory is named here, so none is guessable or shared.
fn fresh_path(dir: &Path, prefix: &str, ext: &str) -> Result<PathBuf, SecretError> {
    Ok(dir.join(format!("{prefix}{}{ext}", random_hex(8)?)))
}

impl EphemeralFile {
    fn create(contents: &[u8]) -> Result<EphemeralFile, SecretError> {
        Self::create_in(&private_dir(), EPHEMERAL_PREFIX, contents)
    }

    /// Create a fresh file in `dir` (0600, `create_new`: a path that already exists is refused, never
    /// reused). The guard exists only once the file is OURS, so a refusal removes nothing.
    fn create_in(dir: &Path, prefix: &str, contents: &[u8]) -> Result<EphemeralFile, SecretError> {
        let path = fresh_path(dir, prefix, EPHEMERAL_SUFFIX)?;
        write_private(&path, contents).map_err(|e| SecretError::Io(e.to_string()))?;
        Ok(EphemeralFile { path })
    }
}

/// A short-lived private directory (0700) in the private directory, removed with everything in it
/// when this guard drops, even on panic, for a key ceremony's cleartext configs. Named and created
/// like [`EphemeralFile`]: a fresh 64-bit name, and a path already there is refused, never reused.
pub struct PrivateDir {
    path: PathBuf,
}

impl PrivateDir {
    pub fn create(prefix: &str) -> Result<PrivateDir, SecretError> {
        Self::create_in(&private_dir(), prefix)
    }

    fn create_in(dir: &Path, prefix: &str) -> Result<PrivateDir, SecretError> {
        let path = fresh_path(dir, prefix, "")?;
        create_private_dir(&path, false).map_err(|e| SecretError::Io(e.to_string()))?;
        // Ours from here: only now does the guard exist, so a refusal removes nothing.
        Ok(PrivateDir { path })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for PrivateDir {
    fn drop(&mut self) {
        // `remove_dir_all` does not follow links inside the directory (Rust >= 1.58.1).
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// Create `path` as a directory only this user can open (0700 from the start, so there is no moment
/// it is open to others). Not `recursive`: an existing entry under that name, a link included, is an
/// error, and the parent must exist. `recursive`: missing parents are made 0700 too, and a directory
/// already there is accepted as it is.
pub fn create_private_dir(path: &Path, recursive: bool) -> std::io::Result<()> {
    let mut b = std::fs::DirBuilder::new();
    b.recursive(recursive);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(0o700);
    }
    b.create(path)
}

/// Remove what an earlier process of ours left in the private directory (an orphaned tool's output, a
/// signer output its owner never got to delete). Call it at boot, when no operation of this process
/// is in flight. Only regular files named exactly `konclave-out-<16 hex>.tmp`: nothing else is
/// touched, shares and specs included.
/// Returns how many were removed.
pub fn sweep_private_leftovers() -> usize {
    sweep_private_dir(&private_dir())
}

fn sweep_private_dir(dir: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut n = 0;
    for e in entries.flatten() {
        let name = e.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some(hex) = name
            .strip_prefix(OUT_PREFIX)
            .and_then(|r| r.strip_suffix(EPHEMERAL_SUFFIX))
        else {
            continue;
        };
        let is_ours = hex.len() == 16 && hex.bytes().all(|b| b.is_ascii_hexdigit());
        let is_file = e.file_type().map(|t| t.is_file()).unwrap_or(false);
        if is_ours && is_file && std::fs::remove_file(e.path()).is_ok() {
            n += 1;
        }
    }
    n
}

impl Drop for EphemeralFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Write a NEW file only this user can read. `create_new` everywhere: a path that already exists is
/// refused, never overwritten. On unix the file is 0600; on Windows it takes the ACL of the directory
/// it is made in, and ACL hardening is applied at the Tauri layer.
pub fn write_private(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut o = std::fs::OpenOptions::new();
    o.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    let mut f = o.open(path)?;
    // The file is ours (`create_new`): if the write fails part-way (a full tmpfs), what was written
    // goes now, since no guard exists yet to remove it.
    if let Err(e) = f.write_all(contents) {
        drop(f);
        let _ = std::fs::remove_file(path);
        return Err(e);
    }
    Ok(())
}

/// Unseal `sealed` under `key` into a short-lived 0600 file, run `op` with its path,
/// then delete the file. The plaintext never persists beyond `op`.
pub fn with_unsealed_file<T>(
    sealed: &[u8],
    key: &[u8; 32],
    op: impl FnOnce(&Path) -> T,
) -> Result<T, SecretError> {
    // `Zeroizing` wipes the in-memory share bytes on drop (M4); the file guard removes
    // the on-disk copy.
    let plaintext = Zeroizing::new(unseal(sealed, key)?);
    let file = EphemeralFile::create(&plaintext)?;
    let result = op(&file.path);
    // `file` drops here, removing the plaintext.
    Ok(result)
}

/// Write `contents` to a short-lived, private (0600) file, run `op` with its path, then delete it -
/// even on panic. Same guard as [`with_unsealed_file`], for plaintext that was never sealed but
/// must not persist: a payroll spec carries every beneficiary's name, address, amount and payslip
/// memo, and the helper's work dir is a durable Railway volume (#297).
///
/// The file lands on tmpfs when `/dev/shm` exists, so on the helper it never reaches disk at all.
pub fn with_private_file<T>(
    contents: &[u8],
    op: impl FnOnce(&Path) -> T,
) -> Result<T, SecretError> {
    let file = EphemeralFile::create(contents)?;
    let result = op(&file.path);
    // `file` drops here, removing the plaintext.
    Ok(result)
}

/// A private place for a tool to WRITE its output (tmpfs when `/dev/shm` exists, else the temp dir).
/// The file is created here empty and 0600 (so the tool's truncating write keeps the mode and nobody
/// can plant the path first) and removed when the guard drops - on success, on an error return and
/// on panic.
pub struct PrivateOutPath {
    file: EphemeralFile,
}

impl PrivateOutPath {
    /// A fresh, empty, private file in private temporary storage.
    pub fn new() -> Result<PrivateOutPath, SecretError> {
        Ok(PrivateOutPath {
            file: EphemeralFile::create_in(&private_dir(), OUT_PREFIX, b"")?,
        })
    }

    /// The path the tool should write to (valid until this guard drops).
    pub fn path(&self) -> &Path {
        &self.file.path
    }
}

/// An unsealed secret materialized as a short-lived 0600 file, removed when dropped.
/// Use this when several unsealed files must live at once (e.g. one config per FROST
/// signer for the whole ceremony) - hold the guards, use their paths, let them drop.
pub struct UnsealedFile {
    file: EphemeralFile,
}

impl UnsealedFile {
    /// Path to the ephemeral plaintext file (valid until this guard drops).
    pub fn path(&self) -> &Path {
        &self.file.path
    }
}

/// Unseal into a short-lived 0600 file and return a guard that deletes it on drop.
pub fn unseal_to_file(sealed: &[u8], key: &[u8; 32]) -> Result<UnsealedFile, SecretError> {
    // Wipe the in-memory share bytes on drop (M4); the guard removes the on-disk copy.
    let plaintext = Zeroizing::new(unseal(sealed, key)?);
    Ok(UnsealedFile {
        file: EphemeralFile::create(&plaintext)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn random_hex_fails_when_the_rng_fails() {
        // The fill writes nothing and reports a failure: no id may come out of it (#1044).
        assert!(matches!(
            random_hex_with(8, |_| Err(SecretError::Rng)),
            Err(SecretError::Rng)
        ));
        let id = random_hex_with(4, |b| {
            b.copy_from_slice(&[0xde, 0xad, 0x00, 0x01]);
            Ok(())
        })
        .unwrap();
        assert_eq!(id, "dead0001");
        assert_eq!(random_hex(24).unwrap().len(), 48);
    }

    /// No module but this one calls `getrandom` directly, so the RNG has one caller and its error
    /// one handling. A source scan, because the defect was a hand-rolled copy of the same three
    /// lines (#1044). What a caller does with `random_hex`'s error is checked by the tests of each
    /// caller (the bridge's creates, `serve`, the DKG suffix), not here.
    #[test]
    fn no_other_module_calls_the_rng_directly() {
        // Production code only: every line but those of a `#[cfg(test)] mod ...` block, wherever
        // in the file it sits (the same cut as `lightclient.rs`).
        fn production(src: &str) -> String {
            let mut code = Vec::new();
            let mut lines = src.lines().peekable();
            while let Some(line) = lines.next() {
                if line.trim_end() == "#[cfg(test)]"
                    && lines
                        .peek()
                        .is_some_and(|n| n.starts_with("mod ") && n.trim_end().ends_with('{'))
                {
                    for skipped in lines.by_ref() {
                        if skipped.trim_end() == "}" {
                            break;
                        }
                    }
                    continue;
                }
                code.push(line);
            }
            code.join("\n")
        }
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut offenders = Vec::new();
        let mut stack = vec![dir];
        while let Some(d) = stack.pop() {
            for e in std::fs::read_dir(&d).unwrap() {
                let path = e.unwrap().path();
                if path.is_dir() {
                    stack.push(path);
                    continue;
                }
                if path.extension().and_then(|x| x.to_str()) != Some("rs")
                    || path.ends_with("secrets.rs")
                {
                    continue;
                }
                let src = std::fs::read_to_string(&path).unwrap();
                if production(&src).contains("getrandom") {
                    offenders.push(path.display().to_string());
                }
            }
        }
        assert!(
            offenders.is_empty(),
            "call secrets::random_hex instead: {offenders:?}"
        );
    }
    use std::collections::HashMap;

    /// In-memory KeyStore for tests (the real one is OS-keychain-backed).
    #[derive(Default)]
    struct MemoryKeyStore {
        keys: RefCell<HashMap<String, [u8; 32]>>,
    }
    impl KeyStore for MemoryKeyStore {
        fn get_or_create_key(&self, vault_id: &str) -> Result<[u8; 32], SecretError> {
            let mut keys = self.keys.borrow_mut();
            if let Some(k) = keys.get(vault_id) {
                Ok(*k)
            } else {
                let k = generate_key()?;
                keys.insert(vault_id.to_string(), k);
                Ok(k)
            }
        }
    }

    /// Route `keyring` through its in-memory mock so the keychain path is testable with no
    /// OS Secret Service (set once per process).
    fn use_mock_keychain() {
        use std::sync::Once;
        static ONCE: Once = Once::new();
        ONCE.call_once(|| {
            keyring::set_default_credential_builder(keyring::mock::default_credential_builder());
        });
    }

    #[test]
    fn keychain_entry_secret_roundtrips_and_signals_no_entry() {
        use_mock_keychain();
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, "kc-direct").unwrap();
        // Absent → NoEntry: this is the branch KeychainStore uses to decide to mint a key.
        assert!(matches!(entry.get_secret(), Err(keyring::Error::NoEntry)));
        let key = generate_key().unwrap();
        entry.set_secret(&key).unwrap();
        // The keychain returns exactly the 32 bytes stored (what get_or_create_key relies on).
        assert_eq!(entry.get_secret().unwrap().as_slice(), &key);
    }

    #[test]
    fn keychain_store_mints_a_32_byte_key_on_first_use() {
        use_mock_keychain();
        let ks = KeychainStore;
        // First use: get_secret → NoEntry → generate + set_secret, returning a real key.
        let k = ks.get_or_create_key("kc-mint").unwrap();
        assert_eq!(k.len(), 32);
        assert_ne!(k, [0u8; 32], "a fresh sealing key must not be all-zero");
    }

    #[test]
    fn keychain_store_rejects_a_wrong_length_stored_key() {
        use_mock_keychain();
        // A corrupted/foreign entry that isn't 32 bytes must be a clear error, not a panic.
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, "kc-bad").unwrap();
        entry.set_secret(b"too short").unwrap();
        let got: [u8; 32] = match entry.get_secret() {
            Ok(b) => match <[u8; 32]>::try_from(b.as_slice()) {
                Ok(k) => k,
                Err(_) => return, // expected: not 32 bytes → KeychainStore returns KeyStore error
            },
            Err(_) => return,
        };
        panic!("expected a non-32-byte entry to be rejected, got {got:?}");
    }

    #[test]
    fn seal_unseal_roundtrip() {
        let key = generate_key().unwrap();
        let secret = b"private FROST share material";
        let sealed = seal(secret, &key).unwrap();
        assert_ne!(&sealed[24..], secret, "ciphertext must not equal plaintext");
        assert_eq!(unseal(&sealed, &key).unwrap(), secret);
    }

    #[test]
    fn wrong_key_fails_to_unseal() {
        let key = generate_key().unwrap();
        let other = generate_key().unwrap();
        let sealed = seal(b"share", &key).unwrap();
        assert_eq!(unseal(&sealed, &other), Err(SecretError::Unseal));
    }

    #[test]
    fn tampering_is_detected() {
        let key = generate_key().unwrap();
        let mut sealed = seal(b"share", &key).unwrap();
        let last = sealed.len() - 1;
        sealed[last] ^= 0x01; // flip a ciphertext/tag bit
        assert_eq!(unseal(&sealed, &key), Err(SecretError::Unseal));
    }

    #[test]
    fn malformed_blob_is_rejected() {
        let key = generate_key().unwrap();
        assert_eq!(unseal(&[0u8; 10], &key), Err(SecretError::Malformed));
    }

    #[test]
    fn nonces_differ_between_seals() {
        let key = generate_key().unwrap();
        let a = seal(b"same", &key).unwrap();
        let b = seal(b"same", &key).unwrap();
        assert_ne!(a[..24], b[..24], "each seal must use a fresh nonce");
    }

    #[test]
    fn keystore_is_stable_per_vault() {
        let ks = MemoryKeyStore::default();
        let k1 = ks.get_or_create_key("vault-1").unwrap();
        let k1_again = ks.get_or_create_key("vault-1").unwrap();
        let k2 = ks.get_or_create_key("vault-2").unwrap();
        assert_eq!(k1, k1_again, "same vault => same key");
        assert_ne!(k1, k2, "different vaults => different keys");
    }

    /// #297: a payroll spec names every beneficiary, their address, their amount and their payslip
    /// memo. It used to be written into the helper's DURABLE volume and left there.
    #[test]
    fn private_file_carries_the_plaintext_and_is_gone_afterwards() {
        let spec = br#"[{"label":"Ana","to":"u1abc","amount_zat":1000,"memo":"salario agosto"}]"#;
        let mut seen_path = std::path::PathBuf::new();
        let read_back = with_private_file(spec, |p| {
            seen_path = p.to_path_buf();
            std::fs::read(p).expect("the tool must be able to read the spec while it runs")
        })
        .unwrap();
        assert_eq!(read_back, spec, "the tool sees the real spec");
        assert!(
            !seen_path.exists(),
            "the beneficiary roster must not survive the send"
        );
    }

    /// The guard must also fire when the operation fails, which is the path a real send takes when
    /// the builder rejects a line - the case where a leftover is most likely to go unnoticed.
    #[test]
    fn private_file_is_removed_even_when_the_operation_fails() {
        let mut seen_path = std::path::PathBuf::new();
        let r: Result<(), &str> = with_private_file(b"secret roster", |p| {
            seen_path = p.to_path_buf();
            Err("builder refused this payroll")
        })
        .unwrap();
        assert!(r.is_err());
        assert!(
            !seen_path.exists(),
            "a failed send must not leave the roster behind"
        );
    }

    /// It must never be written next to the vault's durable files, whatever the caller passes.
    #[test]
    fn private_file_never_lands_in_a_caller_supplied_directory() {
        let vault_dir = std::env::temp_dir().join("konclave-297-durable");
        std::fs::create_dir_all(&vault_dir).unwrap();
        let mut seen_path = std::path::PathBuf::new();
        with_private_file(b"roster", |p| seen_path = p.to_path_buf()).unwrap();
        assert!(
            !seen_path.starts_with(&vault_dir),
            "the spec must live on tmpfs or the temp dir, never in the vault's work dir"
        );
        let _ = std::fs::remove_dir_all(&vault_dir);
    }

    #[cfg(unix)]
    #[test]
    fn private_out_path_is_created_0600_and_removed_on_drop() {
        use std::os::unix::fs::PermissionsExt;
        let out = PrivateOutPath::new().unwrap();
        let p = out.path().to_path_buf();
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        // A tool's truncating write keeps the mode.
        std::fs::write(&p, b"built").unwrap();
        assert_eq!(
            std::fs::metadata(&p).unwrap().permissions().mode() & 0o777,
            0o600
        );
        drop(out);
        assert!(!p.exists());
    }

    fn scratch(tag: &str) -> PrivateDir {
        PrivateDir::create_in(&std::env::temp_dir(), &format!("konclave-test-{tag}-")).unwrap()
    }

    #[test]
    fn a_private_dir_refuses_an_existing_directory_and_leaves_it() {
        let s = scratch("pd-exists");
        let theirs = s.path().join("konclave-dkg-x");
        std::fs::create_dir(&theirs).unwrap();
        std::fs::write(theirs.join("m0.toml"), b"theirs").unwrap();
        assert!(create_private_dir(&theirs, false).is_err());
        assert_eq!(std::fs::read(theirs.join("m0.toml")).unwrap(), b"theirs");
    }

    #[cfg(unix)]
    #[test]
    fn a_private_dir_refuses_a_link_in_its_place() {
        let s = scratch("pd-link");
        let target = s.path().join("elsewhere");
        std::fs::create_dir(&target).unwrap();
        let link = s.path().join("konclave-dkg-x");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(create_private_dir(&link, false).is_err());
        assert!(link.symlink_metadata().unwrap().is_symlink());
    }

    #[cfg(unix)]
    #[test]
    fn a_private_dir_is_0700_and_gone_after_its_guard() {
        use std::os::unix::fs::PermissionsExt;
        let s = scratch("pd-mode");
        let path = {
            let d = PrivateDir::create_in(s.path(), "konclave-dkg-").unwrap();
            let mode = std::fs::metadata(d.path()).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
            let name = d.path().file_name().unwrap().to_str().unwrap().to_string();
            let hex = name.strip_prefix("konclave-dkg-").unwrap();
            assert_eq!(hex.len(), 16, "a 64-bit name");
            std::fs::write(d.path().join("m0.toml"), b"x").unwrap();
            d.path().to_path_buf()
        };
        assert!(!path.exists());
        // No name without randomness.
        assert!(with_failing_rng(|| PrivateDir::create_in(s.path(), "konclave-dkg-")).is_err());
    }

    #[test]
    fn a_new_private_file_is_never_written_over() {
        let s = scratch("pd-file");
        let f = s.path().join("m0.toml.sealed");
        write_private(&f, b"ours").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&f).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        assert!(write_private(&f, b"again").is_err());
        assert_eq!(std::fs::read(&f).unwrap(), b"ours");
    }

    #[cfg(unix)]
    #[test]
    fn a_planted_path_is_refused_not_reused_and_not_removed() {
        let planted = std::env::temp_dir().join(format!("konclave-plant-{}", std::process::id()));
        std::fs::write(&planted, b"theirs").unwrap();
        struct Rm(PathBuf);
        impl Drop for Rm {
            fn drop(&mut self) {
                let _ = std::fs::remove_file(&self.0);
            }
        }
        let _rm = Rm(planted.clone());
        assert!(write_private(&planted, b"x").is_err());
        assert_eq!(std::fs::read(&planted).unwrap(), b"theirs");
    }

    #[test]
    fn the_boot_sweep_removes_only_our_files() {
        let dir = std::env::temp_dir().join(format!("konclave-sweep-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _c = Cleanup(dir.clone());
        let ours = dir.join("konclave-out-0123456789abcdef.tmp");
        let others = [
            // The name a share or a spec has: a running bridge may be using it.
            "konclave-0123456789abcdef.tmp",
            "konclave-out-0123456789abcdeg.tmp",
            "konclave-out-0123.tmp",
            "konclave-out-0123456789abcdef.txt",
            "other-out-0123456789abcdef.tmp",
        ];
        std::fs::write(&ours, b"x").unwrap();
        for o in others {
            std::fs::write(dir.join(o), b"x").unwrap();
        }
        std::fs::create_dir(dir.join("konclave-out-fedcba9876543210.tmp")).unwrap();
        assert_eq!(sweep_private_dir(&dir), 1);
        assert!(!ours.exists());
        for o in others {
            assert!(dir.join(o).exists(), "{o} was removed");
        }
        assert!(dir.join("konclave-out-fedcba9876543210.tmp").is_dir());
        assert_eq!(sweep_private_dir(&dir.join("missing")), 0);
    }

    #[test]
    fn unsealed_file_has_content_and_is_removed_after() {
        let key = generate_key().unwrap();
        let sealed = seal(b"credentials.toml bytes", &key).unwrap();

        let mut captured_path = PathBuf::new();
        let content = with_unsealed_file(&sealed, &key, |p| {
            captured_path = p.to_path_buf();
            let read = std::fs::read(p).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o600, "unsealed file must be private (0600)");
            }
            read
        })
        .unwrap();

        assert_eq!(content, b"credentials.toml bytes");
        assert!(
            !captured_path.exists(),
            "plaintext must be removed after use"
        );
    }

    #[test]
    fn derive_key_is_stable_and_input_sensitive() {
        let salt = generate_salt().unwrap();
        let k = derive_key("cedro-barco-pedra-chave", &salt).unwrap();
        // Same passphrase + salt => same key (so the vault reopens next session).
        assert_eq!(k, derive_key("cedro-barco-pedra-chave", &salt).unwrap());
        // A different passphrase => a different key.
        assert_ne!(k, derive_key("cedro-barco-pedra-monte", &salt).unwrap());
        // A different salt => a different key (defeats precomputation across vaults).
        let salt2 = generate_salt().unwrap();
        assert_ne!(k, derive_key("cedro-barco-pedra-chave", &salt2).unwrap());
    }

    #[test]
    fn generated_passphrase_is_unbiased_and_has_enough_entropy() {
        // The list must be a power of two so `byte % len` is a uniform draw (no modulo bias),
        // and the words must be distinct so each really carries log2(len) bits.
        assert!(
            WORDLIST.len().is_power_of_two(),
            "WORDLIST length must be a power of two"
        );
        let unique: std::collections::HashSet<&&str> = WORDLIST.iter().collect();
        assert_eq!(unique.len(), WORDLIST.len(), "WORDLIST has duplicate words");

        // Entropy floor: raising PASSPHRASE_WORDS or the list only ever increases this.
        let bits = PASSPHRASE_WORDS as f64 * (WORDLIST.len() as f64).log2();
        assert!(
            bits >= 42.0,
            "generated passphrase entropy too low: {bits} bits"
        );

        // A generated passphrase is PASSPHRASE_WORDS words from the list, joined by '-'.
        let p = generate_passphrase().unwrap();
        let words: Vec<&str> = p.split('-').collect();
        assert_eq!(words.len(), PASSPHRASE_WORDS);
        assert!(words.iter().all(|w| WORDLIST.contains(w)));
    }

    #[test]
    fn passphrase_unseals_share_but_wrong_word_does_not() {
        let salt = generate_salt().unwrap();
        let key = derive_key("cedro-barco-pedra-chave", &salt).unwrap();
        let sealed = seal(b"credentials.toml (private share)", &key).unwrap();

        // Right passphrase re-derives the key and opens the share.
        let right = derive_key("cedro-barco-pedra-chave", &salt).unwrap();
        assert_eq!(
            unseal(&sealed, &right).unwrap(),
            b"credentials.toml (private share)"
        );
        // Wrong passphrase derives a different key - the share stays closed.
        let wrong = derive_key("cedro-barco-pedra-monte", &salt).unwrap();
        assert_eq!(unseal(&sealed, &wrong), Err(SecretError::Unseal));
    }

    #[test]
    fn verifier_accepts_right_passphrase_only() {
        let salt = generate_salt().unwrap();
        let key = derive_key("serra-coral-manga-cacau", &salt).unwrap();
        let verifier = make_verifier(&key).unwrap();
        assert!(verify(&key, &verifier), "right key verifies");
        let wrong = derive_key("serra-coral-manga-prata", &salt).unwrap();
        assert!(!verify(&wrong, &verifier), "wrong key must not verify");
    }

    #[test]
    fn generated_passphrase_has_the_expected_shape() {
        let p = generate_passphrase().unwrap();
        let words: Vec<&str> = p.split('-').collect();
        assert_eq!(words.len(), PASSPHRASE_WORDS);
        assert!(words.iter().all(|w| !w.is_empty()));
    }

    #[test]
    fn unseal_to_file_guard_removes_on_drop() {
        let key = generate_key().unwrap();
        let sealed = seal(b"alice.toml share", &key).unwrap();
        let path;
        {
            let uf = unseal_to_file(&sealed, &key).unwrap();
            path = uf.path().to_path_buf();
            assert_eq!(std::fs::read(uf.path()).unwrap(), b"alice.toml share");
        } // guard drops here
        assert!(
            !path.exists(),
            "plaintext must be removed when the guard drops"
        );
    }
}
