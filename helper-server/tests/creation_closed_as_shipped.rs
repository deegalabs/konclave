//! The coordinator as it ships creates no vault. The unit tests choose whether creation is closed;
//! only the real binary shows that the build itself is.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

struct Coordinator(Child);
impl Drop for Coordinator {
    fn drop(&mut self) {
        self.0.kill().ok();
        self.0.wait().ok();
    }
}

fn ask(addr: SocketAddr, method: &str, path: &str, body: &str) -> std::io::Result<String> {
    let mut s = TcpStream::connect(addr)?;
    s.set_read_timeout(Some(Duration::from_secs(20)))?;
    write!(
        s,
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    )?;
    let mut out = String::new();
    s.read_to_string(&mut out)?;
    Ok(out)
}

#[test]
fn the_coordinator_that_ships_creates_no_vault_and_knows_one_it_has() {
    let vaults = std::env::temp_dir().join(format!("kc-closed-{}", std::process::id()));
    // Two keys that are points of the curve: anything else is refused before the question.
    let key = |x: u8| format!("{x:02x}{}", "00".repeat(31));
    let (new, known) = (key(1), key(3));
    std::fs::create_dir_all(vaults.join(&known)).unwrap();
    std::fs::write(vaults.join(&known).join("registration.json"), "{}").unwrap();
    let addr = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap();
    let _running = Coordinator(
        Command::new(env!("CARGO_BIN_EXE_helper-server"))
            .env("KONCLAVE_HELPER_ADDR", addr.to_string())
            .env("KONCLAVE_VAULTS_DIR", &vaults)
            .env("KONCLAVE_ZCASH_SIGN", "/bin/false")
            .env("KONCLAVE_DEVTOOL", "/bin/false")
            .env("KONCLAVE_SIGNER", "/bin/false")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("run the coordinator"),
    );
    let started = Instant::now();
    let health = loop {
        match ask(addr, "GET", "/api/health", "") {
            Ok(h) => break h,
            Err(e) if started.elapsed() > Duration::from_secs(30) => panic!("no answer: {e}"),
            Err(_) => std::thread::sleep(Duration::from_millis(100)),
        }
    };
    assert!(health.contains(r#""creation_closed":true"#), "{health}");

    // Neither declares a protocol: a new vault is told that creation is closed, one that has a
    // record is told what it was told before.
    let register = |key: &str| {
        let body = format!(r#"{{"group_key":"{key}","name":"v","threshold":2,"total":3}}"#);
        ask(addr, "POST", "/api/vault", &body).unwrap()
    };
    let refused = register(&new);
    assert!(refused.starts_with("HTTP/1.1 403"), "{refused}");
    assert!(refused.contains("creation_closed"), "{refused}");
    assert!(!vaults.join(&new).exists(), "something was written");
    let older = register(&known);
    assert!(older.starts_with("HTTP/1.1 403"), "{older}");
    assert!(older.contains("update_required"), "{older}");
    assert!(!older.contains("creation_closed"), "{older}");
    std::fs::remove_dir_all(&vaults).ok();
}
