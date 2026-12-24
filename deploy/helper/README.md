# Deploying the hosted blind helper (`helper-server`)

The [`helper-server`](../../helper-server) crate is the hosted, **share-blind** helper of
ADR-0006 Rung A: it registers a browser-DKG vault by its FROST group key, derives the vault's
Orchard address + UFVK (public material only), keeps a view-only wallet per vault, and - over
Architecture B - builds/proves/broadcasts a spend while the **browsers** sign over the blind
relay. It never receives, derives, or stores a share.

It runs on **Zcash mainnet** (`KONCLAVE_NETWORK=main`, lightwalletd `zec.rocks:443`) on Railway
alongside the blind relay (`konclave-relay` project, `konclave-helper` service), the same way the
relay does. It serves three active vaults since the 2026-09-29 retirement (the boot log prints the
count as `vault(s) restored`). `0 vault(s) restored` on a coordinator that had vaults is a stop signal:
the volume is not where it should be. While creation is closed, every member who registers again is then
told that their vault cannot be finished. Roll back or mount the volume before anything else.

## The image (`Dockerfile`)

A deliberate tradeoff: the image *bundles* the engine binaries built from source on the
maintainer's machine, instead of compiling them in-image:

| binary | role in the helper |
|---|---|
| `zcash-sign` | register: derive Orchard address + UFVK from the group key |
| `zcash-devtool` | register: view-only wallet init; send: prove the PCZT and broadcast |
| `konclave-signer` | send: build the transaction (a payment or a payroll), extract the sighash, inject the browsers' aggregate signature |

**Engine pins - deployed vs `engine/versions.lock`.** Since 2026-10-04 (v0.10.0) the **deployed**
helper runs the **released line** that `engine/versions.lock` pins (pczt 0.9.3 /
`zcash_client_backend` 0.24.0): coordinator commit `b62a7f0`, with the four binaries and sizes
recorded in `engine/versions.lock` (`[deploy_build]` and its `[[deploy_binary]]` entries), and checked in the container by the `stat`
line below. #608 moved the assembly onto the steps in this file and #120 re-cut the pins onto `main`.
Production ran the **July** engine from 2026-09-21 to 2026-10-04: the released line had run from
2026-08-24 to 2026-09-21 and was replaced by `cp` steps that copied from directories still holding
July builds (#522). Those steps are gone; what protects the next deploy is the comparison below, not
anyone remembering.

That earlier window matters for the wallets on the volume. The 2026-08-24 deploy shipped the same
`zcash-devtool` this line ships (`8c41afd3…`, recorded in `engine/versions.lock`), so a vault
registered between 2026-08-24 and 2026-09-21 had its wallet created on the newer schema. The July
engine cannot record a new transaction in such a wallet (see "the upgrade is one-way" below), so
under the July engine those vaults would have stopped syncing at their next deposit or send. Read in
the code, not observed: as of 2026-10-01 no balance read had failed in the logs since 2026-09-29.

A from-source multi-stage build (librustzcash + orchard + halo2) would exceed Railway's build
limits, so the binaries are built out of band. They are glibc-2.39 (Ubuntu 24.04), so the runtime
image is pinned to `ubuntu:24.04`. The helper does **not** need `frostd` (in Architecture B the
browsers run the FROST ceremony over the relay).

## Build the deploy context

> **The deploy context is `~/konclave-helper-deploy/`, never `deploy/helper/` in this repo.** The
> Dockerfile lives here; the binaries do not. A `bin/` under this directory is a leftover, and on
> 2026-09-07 one was found holding a `helper-server` older than #466 - the CORS fix whose absence
> took every private read down that morning. A `railway up` from here would have shipped it. Assemble
> the context fresh each time from the commands below; do not reuse a directory you find lying about.

The `bin/` the Dockerfile copies is **not** in git (the binaries are ~100 MB and are built out
of repo, matching the pin-not-vendor policy). Our two binaries are built from the commit being
deployed, in a target directory named after it, so nothing comes from a directory that outlived the
build it holds. That is the mistake #522 records: the engine used to be copied from long-lived
target directories, and on 2026-09-21 that put a July engine back in production.

```sh
# Our binaries, from the commit being deployed (run in this repo, on a clean tree).
REV=$(git rev-parse --short HEAD)
CARGO_TARGET_DIR=~/ktarget-$REV cargo build --release --locked --manifest-path helper-server/Cargo.toml
CARGO_TARGET_DIR=~/ktarget-$REV cargo build --release --locked --manifest-path konclave-signer/Cargo.toml

# Start from an empty bin/: `mkdir -p` alone keeps whatever an earlier assembly left there, which
# is how a July zcash-devtool can ride along unnoticed. Keep nothing else in the context either:
# a second set of binaries in it pushes the upload past Railway's limit (413).
rm -rf ~/konclave-helper-deploy/bin && mkdir -p ~/konclave-helper-deploy/bin
cp ~/ktarget-$REV/release/helper-server   ~/konclave-helper-deploy/bin/
cp ~/ktarget-$REV/release/konclave-signer ~/konclave-helper-deploy/bin/

# The two external tools that ship are the ones engine/versions.lock records: from v0.27.2 the
# zcash-devtool is the NU8 build under [source.zcash-devtool-nu8] (built_sha256), NOT the NU7 one
# still under [[deploy_binary]] until this deploy is recorded; zcash-sign is the one under [[binary]]. If no file on this host has that sha256, rebuild it from the
# recorded source; do not ship a near match.
cp <zcash-devtool with the recorded sha256> ~/konclave-helper-deploy/bin/zcash-devtool
cp <zcash-sign with the recorded sha256>    ~/konclave-helper-deploy/bin/zcash-sign
# Hash the folder's Dockerfile BEFORE replacing it, and record both hashes, so a drift from the
# repository's copy is provable instead of inferred.
sha256sum ~/konclave-helper-deploy/Dockerfile deploy/helper/Dockerfile
cp deploy/helper/Dockerfile ~/konclave-helper-deploy/Dockerfile

# Before `railway up`: COMPARE, do not just print. This fails unless both engine tools are the
# recorded builds (from v0.27.2 the NU8 zcash-devtool 24a301b4… under [source.zcash-devtool-nu8], and
# zcash-sign 27f58e7c…, full values in the lock).
(cd ~/konclave-helper-deploy/bin && sha256sum -c - <<'EOF'
24a301b4a0e74e33f379a172afba119b48930d0682eaa639fe98f97e133f5311  zcash-devtool
27f58e7ceb6aa0405cc3d6e0947f999c21d1157206401b24fb71faddb02be5f1  zcash-sign
EOF
)
sha256sum ~/konclave-helper-deploy/bin/{helper-server,konclave-signer}
# Our two binaries: this fails unless each links the librustzcash rev this release pins and no other.
# Do not run `railway up` unless this prints "rev ok".
bad=0
for b in helper-server konclave-signer; do
  test "$(strings ~/konclave-helper-deploy/bin/$b | grep -oE 'checkouts/librustzcash-[0-9a-f]+/[0-9a-f]+' | sort -u)" \
    = "checkouts/librustzcash-c2c6180a1a11d4fa/39f3495" || { echo "$b: not the pinned librustzcash"; bad=1; }
done
test "$bad" = 0 && echo "rev ok"
```

From v0.27.2 the Zcash crates come from git, pinned by `Cargo.toml` `[patch.crates-io]` (librustzcash
`39f34953…`, the NU8 backport), so each binary must name exactly one checkout, ending in `/39f3495`,
the short rev cargo names its checkout after (`c2c6180a1a11d4fa` is cargo's name for the upstream URL).
A binary built on v0.27.1 names none and fails the check. Any other rev is not the engine this release pins. (Until
v0.27.1 the crates came from crates.io and a path under `checkouts/` meant the July engine; that
check no longer applies.) After the deploy, record the four sha256 with the date and the commit
in `engine/versions.lock`, in the same pull request that deployed them: replace the values under
`[deploy_build]` and its `[[deploy_binary]]` entries, and keep the previous ones as a comment block
(a second `[deploy_build]` table would make the file invalid TOML). Then check the container:

```sh
railway ssh -- stat -c %s /usr/local/bin/konclave-signer /usr/local/bin/zcash-devtool /usr/local/bin/zcash-sign /usr/local/bin/helper-server
```

Those are read-only, and the sizes must equal the files you uploaded.

### Before deploying a new engine: back up the wallets, because the upgrade is one-way

The first balance read after a new engine is deployed runs `zcash-devtool wallet upgrade` on that
vault's wallet database. Moving a wallet from the July engine (`zcash_client_sqlite` at librustzcash
`42ffd0d`) to 0.22.0 applies 16 migrations; 13 of them declare `CannotRevert`, and no command the
tools ship undoes any of them. A wallet created by the 0.22.0 engine starts on that schema.

Once a wallet is on that schema, the July engine cannot sync it. Its `INSERT ... ON CONFLICT (txid)`
into `tx_retrieval_queue` (`zcash_client_sqlite` at `42ffd0d`, `wallet.rs:4763`) matches no
constraint after the `tx_status_observation_intent` migration replaces `UNIQUE (txid)` with
`UNIQUE (txid, query_type)`, and the scanner calls it for every wallet-relevant transaction
(`zcash_client_backend` at `42ffd0d`, `data_api/ll/wallet.rs:401`). The sync fails at the first block
that holds one of the vault's transactions. So **rolling the engine back is not a binary swap.**

Before `railway up`, with no send in flight:

1. Take a FULL backup of the volume, wallets included. Prefer a platform snapshot of the volume
   (Railway: the service's volume backups), which keeps the data on the platform. The ops backup in
   [docs/RECOVERY.md](../../docs/RECOVERY.md) D excludes `wallet/` on purpose and is NOT enough here.
   If you take a copy instead, record the sha256 of every file under each `wallet/` as you take it,
   and keep that list apart from the copy, where whoever can write the copy cannot write the list.
2. Write down the sha256 of the four binaries that were running, so the old image can be rebuilt.

To go back after the new engine has run: redeploy the old binaries AND restore every `wallet/` from
that backup, together. Restoring only the binaries leaves every migrated vault unable to sync.
Without the backup, the only way back is rebuilding each wallet from its birthday (RECOVERY.md B),
with every balance offline until the rescan finishes.

Restore a `wallet/` only from a backup this coordinator's own volume produced: a platform snapshot
of the volume, or a copy whose sha256 for every file under `wallet/` was recorded when it was taken
and matches before it is put back. Never restore a wallet database, or its `-wal` or `-journal`,
that came from anywhere else, and never restore a `-wal` without the database it was taken with.
SQLite before 3.54.0 can return stale memory when it opens a database with a `-wal` someone else
wrote (RUSTSEC-2026-0459).

The move to the stable NU7 crate line (`zcash_client_sqlite` 0.23.0) works the same way. Only
`zcash-devtool wallet upgrade` migrates a wallet, and the coordinator runs it before the first sync
or read of each vault (`orchestrator/src/wallet.rs` `upgrade`, `helper.rs` `upgrade_logged`); the
new `konclave-signer` opens a wallet with `WalletDb::for_path` and does not migrate it, and the new
devtool's `sync` fails on an unmigrated wallet until `upgrade` has run. The signer and the devtool
ship as ONE set. Before the deploy, copy `/data/vaults/*/wallet` (the ops backup excludes it),
record the sha256 of every file in it as above, and keep the copy until the first reads and one send
have gone through: going back after the first read is not proven safe outside the wallet shape that
was tried (one Orchard/Ironwood note, where the previous signer and devtool still worked; the
migrations that rewrite rows were not exercised). The pins named in this file (`pczt 0.9.3`,
`zcash_client_backend 0.24.0`) describe the engine deployed today; the records for the new line
arrive with the follow-up change to `engine/versions.lock` and are not part of the crate move.

Validate locally before deploying:

```sh
cd ~/konclave-helper-deploy
docker build -t konclave-helper:test .
docker run --rm -d --name h -e PORT=4790 -p 4790:4790 konclave-helper:test
curl -s localhost:4790/api/health   # -> {"name":"konclave-helper","status":"ok"}
docker rm -f h
```

## Deploy (Railway CLI)

```sh
cd ~/konclave-helper-deploy
railway link -p konclave-relay
railway add --service konclave-helper                       # once
railway volume -s <serviceId> -e <envId> add -m /data       # once: durable KONCLAVE_VAULTS_DIR
railway variables -s konclave-helper --set "KONCLAVE_RELAY_BASES=<relays>"   # before the first up of a #270 build
railway up --ci -s konclave-helper
railway domain -s konclave-helper                           # mint the public URL
```

**Before deploying a build that keeps send records:** read the HTTP log for a send in flight (one that
was broadcast with no record is not protected by the new build) and read `docs/RECOVERY.md` E, which
says why a roll-back with a payment held reopens a double send.

**After it comes up, read the boot log for these lines** before saying it is live:

```
send records: this volume can hold them
send records: 0 held payment(s), 0 of them with an unreadable record
device registries: 0 unreadable (their vaults refuse governance writes until restored)
read keys: 0 unreadable (their vaults refuse reads until restored)
registrations: <N> carry a creation protocol, <M> do not
konclave-helper serving with <N> worker(s)
```

A volume that cannot hard-link or sync a directory prints `send records: ALERT ...` and every real send
is refused: that line is the one to look for. `/api/health` must name the commit that was built, and
its `client.creation` must be the number that build was made with
(`node scripts/check-deployed.mjs --creation=<n>`, with `KONCLAVE_HELPER=<staging url>` for the staging
coordinator). **A build that creates no vaults** (`CREATION_CLOSED` in `helper-server/src/main.rs`)
announces 5, a number no app speaks, with `"creation_closed": true` beside it; a roll back to a build
from before that shows 4 again without `creation_closed`, and creates vaults again. A roll back to a
build that predates the field drops it, and `railway redeploy` re-runs the OLD image. The `registrations:` line is counts only; after a roll back, a registration with no
recorded creation protocol is not proof that the vault predates the field.

The volume mounted at `/data` (= `KONCLAVE_VAULTS_DIR=/data/vaults`) makes registrations survive a
redeploy: `helper-server` reseeds its registry from `<vaults_dir>/<id>/registration.json` at startup,
and a re-register returns the STORED address instead of re-deriving a fresh diversified one. The
container runs as a **non-root** user (#265): `entrypoint.sh` enters as root only to `chown` the
Railway volume so it is writable, then `exec gosu konclave` drops to the dedicated, unprivileged
`konclave` system user before running the (share-blind) helper. No secret ever lives in the
container.

## Configuration (env vars)

All are public tooling paths / endpoints - nothing secret. The defaults below are the mainnet
deployment values.

| var | default | meaning |
|---|---|---|
| `KONCLAVE_HELPER_ADDR` | `0.0.0.0:4780` | bind address (the CMD wires Railway's `$PORT` in) |
| `KONCLAVE_NETWORK` | `main` | `main` or `test` (drives address validation + derivation) |
| `KONCLAVE_LIGHTWALLETD` | `zec.rocks:443` | the light-client server(s) for the view-only wallets: one `host:port`, or a comma-separated list of them (`zec.rocks:443,eu.zec.rocks:443,na.zec.rocks:443,zcash.mysideoftheweb.com:9067`); `testnet.zec.rocks:443` for testnet. Each entry must be `host:port` only (no scheme, path or spaces) or the coordinator refuses to start, naming the entry; an empty value is refused too. In a list, each entry must also be a public DNS name: an onion name, `localhost` or an IP address is refused, because the list is checked over https by name (a single server may still be one of those). **One value behaves as before** (no probe, nothing else changes). **With a list**, a background thread asks every server which chain and height it reports every 60 seconds, with `curl` over HTTP/2 (so `curl` must stay in the image; if it is missing every server reads as failed and the coordinator stays on the first), never inside a request. When it has to move, it prefers the first server not more than 3 blocks behind the highest height a server in use reported (counted only while three or more servers agreed), so the vaults' wallets are not left ahead of their new server. It keeps the server it is on while that one answers on the right chain and within 20 blocks of the median height of the answers, and moves only when it stops answering, or falls out of that band while at least three others agree. A send broadcasts through the server it has been using and, if that attempt does not succeed, through the next server that answers on the right chain and branch (within 3 blocks of the median when three or more servers answer on that chain and branch; with fewer, any of them), with the same signed bytes, within 180 seconds in all. When as many servers report one network branch as another, the tie decides nothing: the coordinator keeps the server it is on while that one answers on the right chain, a send also falls back to the servers of every tied branch it would have left out, after every server it would have tried without the tie, and `/api/health` reports the `ok` of every server on a tied branch as `null`. A new vault's wallet gets an explicit birthday only when three servers agree: the lowest height any eligible server reports (but at most 1,000 blocks below the median), minus 100, so a minority of servers reporting too high cannot make a wallet skip blocks the lowest honest server reports (a majority still can: see the next sentence). List servers run by different operators: three hosts of one operator count as three (the example above has three `zec.rocks` hosts, one operator, and `mysideoftheweb` is what keeps a second operator in it). `light_servers` on `/api/health` reports each server's chain as `main`, `test` or `other`. `/api/health` carries `light_servers` (`host`, `ok`, `chain`, `height_lag`), read from the last probe and never probing; the boot log names each server. Rolling back is setting one value |
| `KONCLAVE_ZCASH_SIGN` / `KONCLAVE_DEVTOOL` / `KONCLAVE_SIGNER` | `/usr/local/bin/...` | engine binary paths |
| `KONCLAVE_VAULTS_DIR` | `/data/vaults` | per-vault view-only wallets + send scratch (per the Dockerfile) |
| `KONCLAVE_SEND_MAX_POLLS` | `300` | how long a send waits for the devices' signatures, in polls (one a second when the relay answers at once, longer when it does not): from `120` to `600`. Below 120, zero or anything that is not a whole number is `300`; above 600, however large, is `600`. The operator's setting. The devices keep their consent for ten minutes, and 600 polls take ten minutes at best, so keep it well below that. The boot log prints the value in use and says when it did not take the one given |
| `KONCLAVE_FEE_MARGINAL_MAX` | unset (= ON) | the operator's fee switch (#847). **Unset or exactly `5000` = switch ON:** every vault builds at 5,000 per action (the safe side, and what an environment that never set it gets). **Exactly `per-vault` = switch OFF:** each vault's own permission decides (true only when every seat `1..=total` has reported that its device accepts the lower fee, and the coordinator's own target height has reached the highest of those reports and the fee table's start of the era; a vault with a seat that reported nothing, or with no recorded seat count, pays 5,000). **Any other value (empty, `1000`, text, a different case) = the coordinator refuses to start** with an error naming the variable; there is no silent default. Boot logs one line, no vault ids: `[konclave] fee: switch ON, every vault pays 5,000 per action` or `[konclave] fee: switch OFF (per-vault), a vault pays the ZIP 2009 fee only when every seat accepts it, 5,000 otherwise`. Changing it is a restart on Railway. With `per-vault`, a send the coordinator refuses because its own build paid 5,000 where the lower fee was required means the signer did not follow the permission: set the switch back to `5000` and restart. Set `per-vault` only after the staging send at the lower fee |
| `KONCLAVE_RELAY_BASES` | none | the relays a send may be published to, comma-separated `https://` origins (#270). **No default: unset, every send is refused.** Production: `https://relay.konclave.xyz,https://konclave-relay-production.up.railway.app`; staging: `https://konclave-relay-staging.up.railway.app` (see `DEPLOY.md`) |

> With the Railway volume mounted at `/data` (see "Deploy" above), `KONCLAVE_VAULTS_DIR=/data/vaults`
> lives on **durable** storage, so registrations persist across redeploys. Without a volume,
> `/data` is on the container's ephemeral filesystem and a redeploy loses the view-only wallets, and
> while the coordinator creates no vaults it also refuses to register them again, so the volume is
> required for real use - and is attached on the mainnet deployment.

## API

See [`helper-server/src/main.rs`](../../helper-server/src/main.rs). Read paths never leak the
UFVK or account (audit M1). A send is solicited only for an **approved proposal** via
`POST /api/vault/proposals/{id}/send` (refused unless the proposal is `ready`), which requires
`"dry_run": false`: a body that asks for a practice run, or does not say, is answered 400 before
anything else is looked at, so a request that forgot the flag fires nothing. The old ungoverned `POST /api/vault/send`
(arbitrary destination, no approval) was removed in #387.
