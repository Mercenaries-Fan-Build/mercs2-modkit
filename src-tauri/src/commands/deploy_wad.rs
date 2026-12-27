//! Install / uninstall a built `vz-patch.wad` into the game, with a recoverable backup.
//!
//! This is the real guard rail. The failure modes a bad patch WAD can produce are ugly and
//! *look* unrecoverable to a player: a mis-sized texture body hangs the world load (a
//! livelock, not a crash), a duplicate material hash crashes only when you look at the
//! object. None of that matters much if the previous WAD is one click away — but it
//! matters enormously if we overwrote it with no copy.
//!
//! So: every deploy snapshots the WAD it is about to replace into `deployed/wad-backups/`, and
//! `restore_patch_wad` puts it back. The [`KEPT_WAD_BACKUPS`] most recently displaced snapshots
//! are kept; older ones are deleted once a deploy or a restore has finished.
//!
//! Everything is verified by **sha256**, never by size or mtime.
//!
//! # The deploy ledger
//!
//! Snapshots answer "what did we displace"; they cannot answer "what is deployed **now**".
//! Nothing did: the [`DeployWadResult`] carrying the installed hash is returned to the
//! frontend and discarded, the build's own `sha256` lives only in unpersisted store state, and
//! `GameInfo.deployed_patches` is filenames. So after a restart modkit knew a patch WAD existed
//! and nothing about which one.
//!
//! That gap makes it impossible to tell whether a `pmc_blackbox.log` came from the setup the
//! user currently has — the log records the WAD attribution it loaded, but there was nothing on
//! this side to compare it against. [`DeployedWadRecord`] is that missing left-hand side: one
//! durable row, rewritten on every deploy and restore, deleted when the patch is uninstalled.
//! **Absent is a meaningful state** ("no patch is deployed"), which is why it is a file that
//! gets removed rather than a row that gets blanked.
//! # The other half of a deploy: loose files
//!
//! A Shipment can carry things that are not WAD content at all — a `native_hook` `.asi` plugin, a
//! `place_file` companion — and those go into the **game folder**, not into `vz-patch.wad`. They are
//! staged by [`super::wad_builder`] and installed here, because a deploy that installed only the WAD
//! would report success and leave half the Shipment on the floor.
//!
//! Every placed file is written into a **ledger** ([`PlacementStore`]) at install time. That is
//! not bookkeeping for its own sake: an overlay is undone by replacing one file, but a file dropped
//! into the game folder cannot be backed out unless something wrote down what was put where. A
//! deploy with no undo record is the same class of defect as a deploy that does nothing, pointing
//! the other way.
//!
//! On the file half, a displaced foreign file is moved to `<name>.bak` beside it and recorded with the placement that displaced it, removal deletes modkit's
//! file, and the displaced file is then moved back. A `<name>.bak` already
//! in the way is moved to the recoverable trash first, so it never stops a deploy.
//!
//! Removal deletes rather than trashes because it only ever touches a file whose sha256 is still
//! the one modkit wrote: a copy of something the Shipment or the game folder holds. Trashing them
//! kept a full copy of every placed file per deploy, gigabytes each time for a Shipment that places
//! a whole WAD. For the same reason a deploy leaves a placed file where it is when the new build
//! places the same bytes at the same path.
//!
//! A `.bak` that is gone cannot be moved back, and every deploy and uninstall would stop on it, so
//! both refuse up front, before anything moves, while one is listed ([`lost_displaced_backups`]).
//! The player clears it with [`forget_displaced_backups`], which drops only the displaced record.
//!
//! The file half covers everything the staged build names: loose files, `data_wad` language WADs
//! (whose display name the ledger keeps for the language screen), the merged
//! `data/<language>-patch.wad` and `data/shell-patch.wad`, and `stream_copy` copies of game data,
//! which are made only when the source's sha256 is the one qm recorded. An existing file is matched
//! case-insensitively, because the game's filesystem is: an `English-patch.wad` is the file an
//! `english-patch.wad` replaces.
//!
//! # Data files
//!
//! A build whose set edits `data/shader3.bin` or `data/shader3Low.bin` stages link's store for
//! each. Deploy places them over the banked originals and uninstall restores the originals; the
//! checks and the ledger are in [`super::data_files`]. Both run before the WAD is touched.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::commands::data_files::{self, DataFileOutcome, DataFileStore};
use crate::commands::managed::trash;
use crate::commands::paths::{deployed_dir, trash_dir};
use crate::commands::placement::{self, StagedFile, StreamCopy};

const PATCH_NAME: &str = "vz-patch.wad";

/// How many snapshots of displaced patch WADs are kept.
const KEPT_WAD_BACKUPS: usize = 5;

/// Folders the ASI loader scans. Same set [`super::deploy`] validates against — the loader globs
/// `*.asi` in the game root and in these three subfolders, and nowhere else.
const VALID_ASI_TARGETS: &[&str] = &[".", "scripts", "plugins", "update"];

/// A snapshot of a previously-installed `vz-patch.wad`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WadBackup {
    /// File name of the snapshot inside the backup dir.
    pub file: String,
    /// Absolute path to the snapshot.
    pub path: String,
    pub byte_size: u64,
    pub sha256: String,
}

/// One file this deploy put into the game folder, as recorded in the ledger.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlacedFile {
    /// Absolute path in the game install.
    pub abs_path: String,
    /// Path relative to the game folder, as installed (an `.asi` may have been re-rooted to the
    /// user's chosen ASI target, so this can differ from what the Shipment's record said).
    pub relative: String,
    /// sha256 of the bytes written.
    pub sha256: String,
    /// Which Shipment placed it.
    pub shipment: String,
    /// The language's display name, set exactly for a `data_wad` placement.
    pub display: Option<String>,
    /// The foreign file this placement displaced, moved back when the placement is removed.
    pub displaced: Option<DisplacedFile>,
}

/// A pre-existing file a placement displaced to make room.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DisplacedFile {
    /// Absolute path the file had, in its on-disk case.
    pub original: String,
    /// Absolute path of the `<name>.bak` it was moved to.
    pub backup: String,
}

/// A placement whose displaced file can no longer be moved back, because its `<name>.bak` is gone.
/// Every deploy and uninstall undoes the placements first, so one of these stops both until the
/// player forgets it ([`forget_displaced_backups`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LostBackup {
    /// The placement's path relative to the game folder.
    pub relative: String,
    /// Which Shipment placed it.
    pub shipment: String,
    /// Absolute path of the missing `<name>.bak`.
    pub backup: String,
}

/// What the file half of a deploy (or an uninstall) did.
#[derive(Debug, Default, Serialize)]
pub struct PlacementOutcome {
    /// This build's files in the game folder, including those already there from the last deploy.
    pub placed: Vec<PlacedFile>,
    /// Files a previous deploy placed, deleted from the game folder.
    pub removed: Vec<String>,
    /// Recorded files left alone because their bytes no longer match what modkit wrote — somebody
    /// replaced them by hand, so removing them would destroy work modkit did not do.
    pub skipped: Vec<String>,
    /// Pre-existing, unmanaged files displaced to `<name>.bak` to make room.
    pub backed_up: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub guard_warnings: Vec<super::signature_guard::GuardWarning>,
    /// Displaced files moved back from `<name>.bak` once modkit's file came out.
    pub restored: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct DeployWadResult {
    /// Where the WAD now lives in the game install. Empty when the build produced no WAD (a
    /// Shipment carrying only `native_hook` / `place_file` contributions), in which case whatever
    /// patch WAD is already installed is deliberately left untouched.
    pub installed_at: String,
    pub sha256: String,
    pub byte_size: u64,
    /// The WAD we displaced, if any — restorable via `restore_patch_wad`.
    pub backed_up: Option<WadBackup>,
    /// The loose-file half of the deploy.
    #[serde(default)]
    pub files: PlacementOutcome,
    /// The game data files placed or restored.
    pub data_files: DataFileOutcome,
    /// Why older patch backups could not be deleted. The deploy itself succeeded.
    pub prune_error: Option<String>,
}

/// A durable record of the `vz-patch.wad` modkit currently has installed.
///
/// Distinct from [`WadBackup`], which describes a **displaced** WAD. This describes the live
/// one, and it survives a restart — that is the whole point of it.
///
/// It states what modkit last wrote and where. It is not a live reading of the game folder: a
/// user can delete or replace `vz-patch.wad` behind modkit's back, so a caller that needs
/// certainty re-hashes the file at `installed_at` and treats a mismatch as "not ours".
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeployedWadRecord {
    /// Absolute path the WAD was installed to, inside the game's data dir.
    pub installed_at: String,
    /// sha256 of the deployed bytes — what a log's build attribution is compared against.
    pub sha256: String,
    pub byte_size: u64,
    /// Unix epoch seconds at deploy time. Ordering/staleness only; never an identifier.
    pub deployed_at: u64,
}

/// Snapshots of replaced patch WADs.
fn backups_dir() -> Result<PathBuf, String> {
    let dir = deployed_dir()?.join("wad-backups");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Failed to create WAD backup dir: {e}"))?;
    Ok(dir)
}

/// The snapshot name for a WAD whose sha256 is `hash`.
fn snapshot_name(hash: &str) -> String {
    format!("vz-patch.{}.wad", &hash[..16])
}

/// Snapshot the WAD at `dest` into `dir`, keyed by its own content hash so the same WAD is
/// stored once. The copy goes to a temporary sibling and is renamed into place only once its
/// hash matches, so an interrupted copy never sits under a snapshot's name. A snapshot already
/// under that name is kept when its bytes match, and otherwise moved to the trash (`trash_into`,
/// the app trash when `None`) and taken again.
///
/// The snapshot's mtime is set to now either way: it records when the WAD was last displaced, which
/// is what [`snapshots_newest_first`] orders by. A copy would otherwise keep the source's.
fn snapshot_wad(dest: &Path, dir: &Path, trash_into: Option<&Path>) -> Result<WadBackup, String> {
    let hash = sha256_of(dest)?;
    let file = snapshot_name(&hash);
    let snap = dir.join(&file);
    if snap.is_file() && sha256_of(&snap)? != hash {
        trash::discard(&snap, trash_into)?;
    }
    if !snap.is_file() {
        let part = dir.join(format!("{file}.part"));
        std::fs::copy(dest, &part).map_err(|e| format!("Failed to back up the existing WAD: {e}"))?;
        let copied = sha256_of(&part)?;
        if copied != hash {
            let _ = std::fs::remove_file(&part);
            return Err(format!(
                "The backup copy of {} has sha256 {copied}, not {hash}, so it was not kept.",
                dest.display()
            ));
        }
        std::fs::rename(&part, &snap).map_err(|e| format!("Failed to back up the existing WAD: {e}"))?;
    }
    std::fs::OpenOptions::new()
        .write(true)
        .open(&snap)
        .and_then(|f| f.set_modified(std::time::SystemTime::now()))
        .map_err(|e| format!("Failed to date the backup {}: {e}", snap.display()))?;
    let byte_size = std::fs::metadata(&snap).map_err(|e| format!("stat backup: {e}"))?.len();
    Ok(WadBackup { file, path: snap.to_string_lossy().to_string(), byte_size, sha256: hash })
}

/// Every snapshot in `dir`, most recently displaced first.
fn snapshots_newest_first(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).map_err(|e| format!("read {}: {e}", dir.display()))? {
        let path = entry.map_err(|e| format!("read dir entry: {e}"))?.path();
        if path.extension().and_then(|e| e.to_str()) != Some("wad") {
            continue;
        }
        let displaced_at = std::fs::metadata(&path)
            .and_then(|m| m.modified())
            .map_err(|e| format!("stat {}: {e}", path.display()))?;
        found.push((displaced_at, path));
    }
    found.sort_by(|a, b| b.cmp(a));
    Ok(found.into_iter().map(|(_, path)| path).collect())
}

/// Delete every snapshot in `dir` but the `keep` most recently displaced. Called after a deploy or
/// a restore has finished, so the snapshot being restored is never deleted before it is read.
fn prune_snapshots(dir: &Path, keep: usize) -> Result<(), String> {
    let mut failed = Vec::new();
    for path in snapshots_newest_first(dir)?.into_iter().skip(keep) {
        if let Err(e) = std::fs::remove_file(&path) {
            failed.push(format!("{}: {e}", path.display()));
        }
    }
    if failed.is_empty() {
        Ok(())
    } else {
        Err(failed.join("\n"))
    }
}

/// [`prune_snapshots`] on the real backup directory, returning why it failed. A deploy that has
/// already landed is not a failed deploy because an old backup could not be deleted.
fn prune_backups() -> Option<String> {
    backups_dir()
        .and_then(|dir| prune_snapshots(&dir, KEPT_WAD_BACKUPS))
        .err()
}

/// The snapshot `file` in `dir`, refused unless its bytes still match the hash in its name.
fn verified_snapshot(dir: &Path, file: &str) -> Result<PathBuf, String> {
    let snap = dir.join(file);
    if !snap.is_file() {
        return Err(format!("No such backup: {file}"));
    }
    let hash = sha256_of(&snap)?;
    if snapshot_name(&hash) != file {
        return Err(format!(
            "The backup {file} is damaged (its sha256 is {hash}), so it was not restored."
        ));
    }
    Ok(snap)
}

/// The single-row ledger file.
fn ledger_path() -> Result<PathBuf, String> {
    Ok(deployed_dir()?.join("deployed-wad.json"))
}

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// The three ledger operations are written against an explicit path so they are unit-testable
// without reaching for the process-wide env vars `app_data_dir` resolves.

fn write_ledger_at(path: &Path, rec: &DeployedWadRecord) -> Result<(), String> {
    let json = serde_json::to_string_pretty(rec)
        .map_err(|e| format!("serializing the deploy record: {e}"))?;
    std::fs::write(path, json)
        .map_err(|e| format!("Failed to record the deployed WAD at {}: {e}", path.display()))
}

fn clear_ledger_at(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Failed to clear the deploy record: {e}")),
    }
}

fn read_ledger_at(path: &Path) -> Result<Option<DeployedWadRecord>, String> {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("read {}: {e}", path.display())),
    };
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|e| format!("The deploy record at {} is unreadable: {e}", path.display()))
}

/// Record what we just installed. A deploy that succeeded but whose ledger write failed would
/// leave modkit unable to say what is deployed, so this error is propagated rather than logged.
fn write_ledger(rec: &DeployedWadRecord) -> Result<(), String> {
    write_ledger_at(&ledger_path()?, rec)
}

/// Forget the deployed WAD — the patch is gone and the game is stock again.
fn clear_ledger() -> Result<(), String> {
    clear_ledger_at(&ledger_path()?)
}

/// What modkit currently has deployed, or `None` when no patch WAD is installed.
///
/// A corrupt ledger is an **error**, not a `None`. "No record" is a load-bearing answer — it is
/// what makes an ASI-only setup (which has never deployed a WAD) compare equal to a log with no
/// build attribution — so quietly returning it for an unreadable file would turn a broken ledger
/// into a false match.
#[tauri::command(async)]
pub fn deployed_wad_record() -> Result<Option<DeployedWadRecord>, String> {
    read_ledger_at(&ledger_path()?)
}

fn sha256_of(path: &Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    Ok(loadprobe::sha256::sha256_hex(&bytes))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Ledger {
    format: u32,
    #[serde(default)]
    files: Vec<PlacedFile>,
}

/// Where the loose-file bookkeeping lives: the ledger of what is installed, and the recoverable
/// trash an old `<name>.bak` in the way is moved to.
///
/// A struct rather than two free functions reading the app-data dir directly, so the install and
/// uninstall logic can be exercised against a temp directory. This is deliberate: the code that
/// writes into somebody's game install is exactly the code that should not be untestable because it
/// hardcoded a path to the real one.
struct PlacementStore {
    ledger: PathBuf,
    trash: PathBuf,
}

impl PlacementStore {
    /// The real one, under the app's managed area.
    fn app() -> Result<Self, String> {
        Ok(Self {
            ledger: deployed_dir()?.join("placed-files.json"),
            trash: trash_dir()?,
        })
    }

    /// Read the ledger. A missing or unreadable ledger yields an **empty** list rather than an
    /// error: its purpose is to let uninstall find files, and refusing to deploy because a previous
    /// deploy's bookkeeping is unreadable helps nobody. What it must never do is claim files exist
    /// that do not — every entry is re-verified against the disk before anything is removed.
    fn read(&self) -> Vec<PlacedFile> {
        let Ok(text) = std::fs::read_to_string(&self.ledger) else {
            return Vec::new();
        };
        serde_json::from_str::<Ledger>(&text)
            .map(|l| l.files)
            .unwrap_or_default()
    }

    fn write(&self, files: &[PlacedFile]) -> Result<(), String> {
        let text = serde_json::to_string_pretty(&Ledger {
            format: 1,
            files: files.to_vec(),
        })
        .map_err(|e| format!("describing the placed files: {e}"))?;
        if let Some(parent) = self.ledger.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("creating {}: {e}", parent.display()))?;
        }
        std::fs::write(&self.ledger, text)
            .map_err(|e| format!("writing {}: {e}", self.ledger.display()))
    }

    /// Delete the recorded files from the game folder, moving back every file a placement
    /// displaced. `kept` are the recorded files staying where they are.
    ///
    /// A recorded file whose bytes no longer match what modkit wrote is **left alone** and reported
    /// as skipped. Somebody replaced it by hand — updating a plugin in place is a perfectly ordinary
    /// thing to do — and deleting it would destroy work modkit did not do. Its displaced file stays
    /// at `<name>.bak`, since the path it would go back to is occupied.
    ///
    /// A file that cannot be deleted, or a displaced file that cannot be moved back, is an error.
    /// The ledger is then rewritten to `kept` and the unhandled entries, the failing one first, so a
    /// retry resumes where this stopped.
    fn remove_placed(
        &self,
        files: &[PlacedFile],
        kept: &[PlacedFile],
        outcome: &mut PlacementOutcome,
    ) -> Result<(), String> {
        for (i, file) in files.iter().enumerate() {
            if let Err(e) = self.remove_one(file, outcome) {
                self.write(&[kept, &files[i..]].concat())?;
                return Err(e);
            }
        }
        Ok(())
    }

    fn remove_one(&self, file: &PlacedFile, outcome: &mut PlacementOutcome) -> Result<(), String> {
        if left_alone(file) {
            outcome.skipped.push(file.relative.clone());
            return Ok(());
        }
        let path = Path::new(&file.abs_path);
        if path.is_file() {
            std::fs::remove_file(path).map_err(|e| {
                format!(
                    "removing {}: {e} — is the game still running? It holds its files open.",
                    file.relative
                )
            })?;
            outcome.removed.push(file.relative.clone());
        }
        if let Some(displaced) = &file.displaced {
            restore_displaced(displaced, &file.relative)?;
            outcome.restored.push(file.relative.clone());
        }
        Ok(())
    }

    /// The recorded placements that [`Self::remove_one`] would try to move a displaced file back
    /// for, and whose `<name>.bak` is gone.
    fn lost_backups(&self) -> Vec<LostBackup> {
        self.read()
            .iter()
            .filter(|f| !left_alone(f))
            .filter_map(|f| {
                let displaced = f.displaced.as_ref()?;
                (!Path::new(&displaced.backup).is_file()).then(|| LostBackup {
                    relative: f.relative.clone(),
                    shipment: f.shipment.clone(),
                    backup: displaced.backup.clone(),
                })
            })
            .collect()
    }

    /// Drop the displaced-file record of every lost backup, or of `shipment`'s only. The placement
    /// itself stays recorded, so the next deploy still takes modkit's file out. Each backup is
    /// re-checked here, so a `.bak` that is back on disk is never forgotten.
    fn forget_lost_backups(&self, shipment: Option<&str>) -> Result<(), String> {
        let lost = self.lost_backups();
        let forget = |f: &PlacedFile| {
            shipment.is_none_or(|s| s == f.shipment)
                && lost.iter().any(|l| l.relative == f.relative && l.shipment == f.shipment)
        };
        let mut files = self.read();
        let mut changed = false;
        for f in files.iter_mut().filter(|f| forget(f)) {
            f.displaced = None;
            changed = true;
        }
        if changed {
            self.write(&files)?;
        }
        Ok(())
    }
}

/// A recorded file whose bytes no longer match what modkit wrote: somebody replaced it, so removal
/// leaves it, and its displaced file, where they are.
fn left_alone(file: &PlacedFile) -> bool {
    let path = Path::new(&file.abs_path);
    path.is_file() && sha256_of(path).map_or(true, |hash| hash != file.sha256)
}

/// Refuse a deploy or uninstall that would stop on a lost backup, before anything in the game moves.
fn refuse_lost_backups(store: &PlacementStore) -> Result<(), String> {
    let lost = store.lost_backups();
    if lost.is_empty() {
        return Ok(());
    }
    let list = lost
        .iter()
        .map(|l| format!("{} ({}; {})", l.relative, l.shipment, l.backup))
        .collect::<Vec<_>>()
        .join("\n");
    Err(format!(
        "Nothing was changed. A previous install set aside the file{s} below as .bak, and the \
         .bak {is} gone, so {it} cannot be put back:\n{list}\nForget {them} on Build & Deploy, \
         then install again.",
        s = if lost.len() == 1 { "" } else { "s" },
        is = if lost.len() == 1 { "is" } else { "are" },
        it = if lost.len() == 1 { "it" } else { "they" },
        them = if lost.len() == 1 { "it" } else { "them" },
    ))
}

/// The placements a deploy or uninstall would stop on because a displaced file's `.bak` is gone.
#[tauri::command(async)]
pub fn lost_displaced_backups() -> Result<Vec<LostBackup>, String> {
    Ok(PlacementStore::app()?.lost_backups())
}

/// Forget the lost backups (all, or `shipment`'s), and return the ones still lost.
#[tauri::command(async)]
pub fn forget_displaced_backups(shipment: Option<String>) -> Result<Vec<LostBackup>, String> {
    let store = PlacementStore::app()?;
    store.forget_lost_backups(shipment.as_deref())?;
    Ok(store.lost_backups())
}

/// The file at `dest`'s name in `dest`'s directory, matched case-insensitively, in its on-disk case.
fn existing_at(dest: &Path) -> Result<Option<PathBuf>, String> {
    let (Some(dir), Some(name)) = (dest.parent(), dest.file_name()) else {
        return Ok(None);
    };
    let name = name.to_string_lossy();
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("reading {}: {e}", dir.display())),
    };
    for entry in entries {
        let entry = entry.map_err(|e| format!("reading {}: {e}", dir.display()))?;
        if entry.file_name().to_string_lossy().eq_ignore_ascii_case(&name) {
            return Ok(Some(entry.path()));
        }
    }
    Ok(None)
}

/// Move a pre-existing file to `<name>.bak` beside it. A `.bak` already there is replaced: it is
/// moved to the recoverable trash at `trash` first, so its bytes are kept and the deploy goes on.
fn displace(existing: &Path, trash: &Path) -> Result<DisplacedFile, String> {
    let name = existing
        .file_name()
        .ok_or_else(|| format!("{} has no file name", existing.display()))?
        .to_string_lossy()
        .to_string();
    let backup = existing.with_file_name(format!("{name}.bak"));
    if let Some(old) = existing_at(&backup)? {
        crate::commands::managed::trash::discard(&old, Some(trash))
            .map_err(|e| format!("moving the old {} to the trash: {e}", old.display()))?;
    }
    std::fs::rename(existing, &backup)
        .map_err(|e| format!("backing up {}: {e}", existing.display()))?;
    Ok(DisplacedFile {
        original: existing.to_string_lossy().to_string(),
        backup: backup.to_string_lossy().to_string(),
    })
}

/// Move a displaced file back from its `.bak`.
fn restore_displaced(displaced: &DisplacedFile, relative: &str) -> Result<(), String> {
    let (original, backup) = (Path::new(&displaced.original), Path::new(&displaced.backup));
    if !backup.is_file() {
        return Err(format!(
            "{relative}: the file modkit displaced was backed up to {}, which is gone, so it \
             cannot be put back.",
            backup.display()
        ));
    }
    if let Some(occupant) = existing_at(original)? {
        return Err(format!(
            "{relative}: {} cannot be moved back from {} because {} is in its place.",
            original.display(),
            backup.display(),
            occupant.display()
        ));
    }
    std::fs::rename(backup, original).map_err(|e| {
        format!(
            "{relative}: moving {} back to {}: {e}",
            backup.display(),
            original.display()
        )
    })
}

/// Where a staged file lands under `game_root`.
///
/// `.asi` plugins are re-rooted to the user's chosen ASI target. The loader globs the game root and
/// `scripts/`, `plugins/`, `update/`, so which of the four a plugin sits in is a **modkit setting**,
/// not a Shipment's decision — qm always records `scripts/` because it has to record something, and
/// honouring that literally would put Shipment plugins somewhere other than every other plugin
/// modkit deploys. Everything else keeps its recorded path exactly: `scripts/OnBoot/init.lua` is a
/// Lua bridge rung and `plugins/foo.ini` is a companion its plugin looks for by name, and neither is
/// a scan folder modkit gets to pick.
fn destination_for(game_root: &Path, file: &StagedFile, asi_target: &str) -> (PathBuf, String) {
    if file.is_asi() {
        let name = file.file_name();
        let relative = if asi_target == "." {
            name.to_string()
        } else {
            format!("{asi_target}/{name}")
        };
        let dir = if asi_target == "." {
            game_root.to_path_buf()
        } else {
            game_root.join(asi_target)
        };
        return (dir.join(name), relative);
    }
    let mut dest = game_root.to_path_buf();
    for part in file.relative.split('/') {
        dest.push(part);
    }
    (dest, file.relative.clone())
}

/// `relative` under `game_root`, one path component per `/`-separated part.
fn game_path(game_root: &Path, relative: &str) -> PathBuf {
    let mut path = game_root.to_path_buf();
    for part in relative.split('/') {
        path.push(part);
    }
    path
}

/// Copy `source` to `dest`, displacing any file already there, and verify the bytes that landed.
///
/// `sha256` is what the bytes must hash to; empty means the staged record carried no digest, and
/// the landed bytes are then recorded as they are.
fn place(
    source: &Path,
    dest: &Path,
    relative: &str,
    sha256: &str,
    trash: &Path,
    outcome: &mut PlacementOutcome,
) -> Result<(String, Option<DisplacedFile>), String> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("creating {}: {e}", parent.display()))?;
    }
    // Anything still here after the ledger sweep is somebody else's file. Displace it to
    // `<name>.bak`, the way `deploy_asi` treats a foreign plugin, so its bytes are kept.
    let displaced = match existing_at(dest)? {
        Some(existing) => {
            let displaced = displace(&existing, trash)?;
            outcome.backed_up.push(relative.to_string());
            Some(displaced)
        }
        None => None,
    };
    std::fs::copy(source, dest).map_err(|e| {
        format!("installing {relative}: {e} — is the game still running? It holds its files open.")
    })?;
    // Verify by hash, exactly as the WAD half does: confirm the bytes that landed are the bytes
    // that were built.
    let got = sha256_of(dest)?;
    if !sha256.is_empty() && got != sha256 {
        return Err(format!(
            "Installed {relative} does not match the built file (built {sha256}, on disk {got})"
        ));
    }
    Ok((got, displaced))
}

/// Whether `file` is on disk with exactly the bytes `want` maps its path to, so a deploy has nothing
/// to do for it. The hash is taken only when the ledger already agrees with the build.
fn already_placed(file: &PlacedFile, want: &HashMap<String, &str>) -> bool {
    let path = Path::new(&file.abs_path);
    want.get(&file.abs_path).is_some_and(|sha256| *sha256 == file.sha256)
        && path.is_file()
        && sha256_of(path).is_ok_and(|got| got == file.sha256)
}

/// Install the staged files and make the staged stream copies, replacing whatever modkit placed
/// last time.
///
/// Order matters: the previous deploy's files come out **first**, so a plugin dropped from the load
/// order since the last build is genuinely gone rather than left behind loading into the game. A
/// file this build places again, byte for byte, stays where it is, along with its displaced record;
/// a stream copy already in place does not read its source.
fn install_placements(
    store: &PlacementStore,
    staged: &[StagedFile],
    copies: &[StreamCopy],
    game_root: &Path,
    asi_target: &str,
) -> Result<PlacementOutcome, String> {
    let mut outcome = PlacementOutcome::default();
    let previous = store.read();
    let want: HashMap<String, &str> = staged
        .iter()
        .map(|f| (destination_for(game_root, f, asi_target).0, f.sha256.as_str()))
        .chain(copies.iter().map(|c| (game_path(game_root, &c.to), c.sha256.as_str())))
        .map(|(dest, sha256)| (dest.to_string_lossy().to_string(), sha256))
        .collect();
    let (mut kept, stale): (Vec<PlacedFile>, Vec<PlacedFile>) =
        previous.into_iter().partition(|f| already_placed(f, &want));
    store.remove_placed(&stale, &kept, &mut outcome)?;
    if !stale.is_empty() {
        store.write(&kept)?;
    }
    // The kept entry for `dest`, taken out of `kept` so the ledger names each file once.
    let take_kept = |kept: &mut Vec<PlacedFile>, dest: &Path| {
        let abs_path = dest.to_string_lossy();
        kept.iter().position(|f| f.abs_path == abs_path).map(|i| kept.swap_remove(i))
    };

    for file in staged {
        let (dest, relative) = destination_for(game_root, file, asi_target);
        let (sha256, displaced) = match take_kept(&mut kept, &dest) {
            Some(there) => (there.sha256, there.displaced),
            None => place(
                Path::new(&file.source),
                &dest,
                &relative,
                &file.sha256,
                &store.trash,
                &mut outcome,
            )?,
        };
        outcome.placed.push(PlacedFile {
            abs_path: dest.to_string_lossy().to_string(),
            relative,
            sha256,
            shipment: file.shipment.clone(),
            display: file.display.clone(),
            displaced,
        });
        store.write(&[outcome.placed.as_slice(), &kept].concat())?;
    }

    for copy in copies {
        let dest = game_path(game_root, &copy.to);
        if let Some(there) = take_kept(&mut kept, &dest) {
            outcome.placed.push(PlacedFile {
                relative: copy.to.clone(),
                shipment: copy.shipment.clone(),
                display: None,
                ..there
            });
            store.write(&[outcome.placed.as_slice(), &kept].concat())?;
            continue;
        }
        let source = game_path(game_root, &copy.from);
        if !source.is_file() {
            return Err(format!(
                "“{}” copies {} to {}, but {} is not in the game folder.",
                copy.shipment, copy.from, copy.to, copy.from
            ));
        }
        let found = sha256_of(&source)?;
        if found != copy.sha256 {
            return Err(format!(
                "Refusing to copy {} to {} for “{}”: the game's {} has sha256 {found}, and the \
                 build was made against {}. Rebuild against this game install.",
                copy.from, copy.to, copy.shipment, copy.from, copy.sha256
            ));
        }
        let (sha256, displaced) =
            place(&source, &dest, &copy.to, &copy.sha256, &store.trash, &mut outcome)?;
        outcome.placed.push(PlacedFile {
            abs_path: dest.to_string_lossy().to_string(),
            relative: copy.to.clone(),
            sha256,
            shipment: copy.shipment.clone(),
            display: None,
            displaced,
        });
        store.write(&[outcome.placed.as_slice(), &kept].concat())?;
    }

    store.write(&outcome.placed)?;
    Ok(outcome)
}

fn collect_guard_warnings(
    staging_dir: Option<&str>,
    game_root: Option<&Path>,
) -> Result<Vec<super::signature_guard::GuardWarning>, String> {
    let Some(dir) = staging_dir.filter(|d| !d.is_empty()) else {
        return Ok(Vec::new());
    };
    let Some(root) = game_root else {
        return Ok(Vec::new());
    };
    let plugins = match super::signature_guard::read_plugins_from_staging(Path::new(dir))? {
        Some(p) => p,
        None => return Ok(Vec::new()),
    };
    Ok(super::signature_guard::verify_plugin_guards(root, &plugins))
}

/// Remove every file the ledger records, move back what they displaced, and empty it.
fn uninstall_placements(store: &PlacementStore) -> Result<PlacementOutcome, String> {
    let mut outcome = PlacementOutcome::default();
    let previous = store.read();
    if previous.is_empty() {
        return Ok(outcome);
    }
    store.remove_placed(&previous, &[], &mut outcome)?;
    store.write(&[])?;
    Ok(outcome)
}

/// Every file the deploy ledger records as placed in the game folder.
pub fn placed_files() -> Result<Vec<PlacedFile>, String> {
    Ok(PlacementStore::app()?.read())
}

/// The game's data dir holds `vz.wad`; the patch sits beside it.
fn patch_target(data_dir: &str) -> PathBuf {
    PathBuf::from(data_dir).join(PATCH_NAME)
}

#[derive(Debug, Deserialize)]
pub struct DeployWadArgs {
    /// The built WAD to install. **Empty** when the build produced none, which is a real outcome
    /// for a Shipment carrying only `native_hook` / `place_file` contributions.
    pub wad_path: String,
    /// The game's data dir (where `vz.wad` lives).
    pub data_dir: String,
    /// The build output directory. Its `placement.json` names the loose files to install. Omit and
    /// the file half is skipped entirely — which is what every pre-Shipment caller wants.
    #[serde(default)]
    pub staging_dir: Option<String>,
    /// The game install root (the parent of `data/`). Required whenever `staging_dir` names files.
    #[serde(default)]
    pub game_root: Option<String>,
    /// Which of the loader's four scan folders `.asi` plugins go in: `.`, `scripts`, `plugins`,
    /// `update`. Defaults to `scripts`, matching the store's own default.
    #[serde(default)]
    pub asi_target: Option<String>,
}

/// Install a built `vz-patch.wad` into the game, backing up whatever was there — and install the
/// loose files the build staged alongside it, recording them so uninstall can take them back out.
///
/// The game holds the file open while running — close it first, or the copy fails.
#[tauri::command(async)]
pub fn deploy_patch_wad(args: DeployWadArgs) -> Result<DeployWadResult, String> {
    // Resolve the file half FIRST, so a build that names a file it cannot install refuses before
    // the WAD is swapped rather than leaving the two halves out of step.
    let staged = match args.staging_dir.as_deref().filter(|d| !d.is_empty()) {
        Some(dir) => placement::read_staged(Path::new(dir))?,
        None => placement::StagedBuild::default(),
    };
    let asi_target = args.asi_target.as_deref().unwrap_or("scripts");
    if !VALID_ASI_TARGETS.contains(&asi_target) {
        return Err(format!(
            "Invalid ASI target '{asi_target}': expected one of {VALID_ASI_TARGETS:?}"
        ));
    }
    let game_root = match args.game_root.as_deref().filter(|r| !r.is_empty()) {
        Some(r) => Some(PathBuf::from(r)),
        None if staged.is_empty() => None,
        // Refusing beats installing the WAD and silently dropping the plugins.
        None => {
            return Err(format!(
                "This build places {} file(s) and makes {} copy(ies) in the game folder, but no \
                 game root was given.",
                staged.files.len(),
                staged.stream_copies.len()
            ))
        }
    };
    if let Some(root) = &game_root {
        if !root.is_dir() {
            return Err(format!("Game folder not found: {}", root.display()));
        }
        refuse_lost_backups(&PlacementStore::app()?)?;
    }

    let guard_warnings = collect_guard_warnings(args.staging_dir.as_deref(), game_root.as_deref())?;

    // The data files go first: every check they make runs before anything in the install moves.
    let data_store = DataFileStore::app()?;
    let data_files = match &game_root {
        Some(root) => data_files::install_data_files(&data_store, &staged.data_files, root)?,
        None => {
            let rows = data_store.read()?;
            if !rows.is_empty() {
                return Err(format!(
                    "Modkit has banked {} and deploys or restores it on every deploy, and this \
                     deploy gives no game root.",
                    rows.iter().map(|r| r.relative.relative()).collect::<Vec<_>>().join(" and ")
                ));
            }
            DataFileOutcome::default()
        }
    };

    // No WAD is a legitimate build outcome now, so an empty path installs the files and leaves the
    // installed patch WAD alone rather than erroring.
    let src = PathBuf::from(&args.wad_path);
    if args.wad_path.trim().is_empty() {
        let mut files = match &game_root {
            Some(root) => install_placements(
                &PlacementStore::app()?,
                &staged.files,
                &staged.stream_copies,
                root,
                asi_target,
            )?,
            None => PlacementOutcome::default(),
        };
        files.guard_warnings = guard_warnings;
        return Ok(DeployWadResult {
            installed_at: String::new(),
            sha256: String::new(),
            byte_size: 0,
            backed_up: None,
            files,
            data_files,
            prune_error: None,
        });
    }
    if !src.is_file() {
        return Err(format!("No WAD at {}", src.display()));
    }
    let dest = patch_target(&args.data_dir);
    let dest_dir = dest
        .parent()
        .ok_or_else(|| format!("Bad data dir {}", args.data_dir))?;
    if !dest_dir.is_dir() {
        return Err(format!("Game data dir not found: {}", dest_dir.display()));
    }

    // Snapshot the WAD we're about to displace.
    let backed_up = if dest.is_file() {
        Some(snapshot_wad(&dest, &backups_dir()?, None)?)
    } else {
        None
    };

    std::fs::copy(&src, &dest).map_err(|e| {
        format!(
            "Failed to install {}: {e} — is the game still running? It holds the WAD open.",
            dest.display()
        )
    })?;

    // Verify by hash, not by size: confirm the bytes that landed are the bytes we built.
    let want = sha256_of(&src)?;
    let got = sha256_of(&dest)?;
    if want != got {
        return Err(format!(
            "Installed WAD does not match the built one (built {want}, on disk {got})"
        ));
    }
    let byte_size = std::fs::metadata(&dest)
        .map_err(|e| format!("stat installed WAD: {e}"))?
        .len();

    let installed_at = dest.to_string_lossy().to_string();

    // The two halves of a deploy, and the order is deliberate. Loose files go in first; the
    // ledger is written only once both halves have landed, so a record means "this deploy
    // completed" rather than "the WAD copy succeeded". A placement failure therefore leaves no
    // record at all, and the freshness check reads that as "no deploy" and declines to attach a
    // convoy — refusing to report is the safe direction, where a record describing a half-done
    // deploy would be confidently wrong.
    let mut files = match &game_root {
        Some(root) => install_placements(
                &PlacementStore::app()?,
                &staged.files,
                &staged.stream_copies,
                root,
                asi_target,
            )?,
        None => PlacementOutcome::default(),
    };
    files.guard_warnings = guard_warnings;
    write_ledger(&DeployedWadRecord {
        installed_at: installed_at.clone(),
        sha256: got.clone(),
        byte_size,
        deployed_at: now_unix(),
    })?;

    Ok(DeployWadResult {
        installed_at,
        sha256: got,
        byte_size,
        backed_up,
        files,
        data_files,
        prune_error: prune_backups(),
    })
}

/// List restorable snapshots of previously-installed patch WADs, newest first.
#[tauri::command(async)]
pub fn list_patch_wad_backups() -> Result<Vec<WadBackup>, String> {
    let mut out = Vec::new();
    for path in snapshots_newest_first(&backups_dir()?)? {
        let meta = std::fs::metadata(&path).map_err(|e| format!("stat: {e}"))?;
        out.push(WadBackup {
            file: path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string(),
            path: path.to_string_lossy().to_string(),
            byte_size: meta.len(),
            sha256: sha256_of(&path)?,
        });
    }
    Ok(out)
}

#[derive(Debug, Deserialize)]
pub struct RestoreWadArgs {
    /// Backup file name from `list_patch_wad_backups`; omit to just remove the patch.
    pub file: Option<String>,
    pub data_dir: String,
    /// The game install root. Removing the patch restores the banked data files under it.
    pub game_root: String,
}

/// Restore a previous `vz-patch.wad` — or, with no `file`, remove the patch entirely
/// (reverting the game to stock `vz.wad`, which is always a safe state).
///
/// The current WAD is snapshotted first, so "restore" is itself undoable.
///
/// Removing the patch also takes out the loose files the last deploy placed — a plugin left loading
/// into a game whose patch WAD has been removed is exactly the half-uninstalled state this button
/// exists to avoid. Restoring a *specific* older WAD deliberately leaves them: the snapshots are
/// WADs only, so there is no matching older file set to put back, and silently deleting the current
/// one would be a change nobody asked for.
///
/// Removing the patch restores every banked data file first, before the WAD is removed.
#[tauri::command(async)]
pub fn restore_patch_wad(args: RestoreWadArgs) -> Result<DeployWadResult, String> {
    let dest = patch_target(&args.data_dir);

    // Snapshot whatever is installed now, so restoring is not a one-way door.
    let backed_up = if dest.is_file() {
        Some(snapshot_wad(&dest, &backups_dir()?, None)?)
    } else {
        None
    };

    match args.file {
        // Restore a specific snapshot.
        Some(file) => {
            let snap = verified_snapshot(&backups_dir()?, &file)?;
            std::fs::copy(&snap, &dest).map_err(|e| {
                format!("Failed to restore {file}: {e} — is the game still running?")
            })?;
            let got = sha256_of(&dest)?;
            let byte_size = std::fs::metadata(&dest).map_err(|e| format!("stat: {e}"))?.len();
            let installed_at = dest.to_string_lossy().to_string();
            // A restore *is* a deploy as far as "what is running" is concerned.
            write_ledger(&DeployedWadRecord {
                installed_at: installed_at.clone(),
                sha256: got.clone(),
                byte_size,
                deployed_at: now_unix(),
            })?;
            Ok(DeployWadResult {
                installed_at,
                byte_size,
                sha256: got,
                backed_up,
                files: PlacementOutcome::default(),
                data_files: DataFileOutcome::default(),
                prune_error: prune_backups(),
            })
        }
        // No file: uninstall the patch entirely. Stock game.
        None => {
            let game_root = PathBuf::from(&args.game_root);
            if !game_root.is_dir() {
                return Err(format!("Game folder not found: {}", game_root.display()));
            }
            refuse_lost_backups(&PlacementStore::app()?)?;
            let data_files = data_files::uninstall_data_files(&DataFileStore::app()?, &game_root)?;
            if dest.is_file() {
                std::fs::remove_file(&dest)
                    .map_err(|e| format!("Failed to remove the patch WAD: {e} — is the game running?"))?;
            }
            // Nothing is deployed now, and that is a state to record by absence.
            clear_ledger()?;
            Ok(DeployWadResult {
                installed_at: String::new(),
                byte_size: 0,
                sha256: String::new(),
                backed_up,
                files: uninstall_placements(&PlacementStore::app()?)?,
                data_files,
                prune_error: prune_backups(),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A snapshot is stored once under its hash, and one whose bytes no longer match its name
    /// (an interrupted copy) is trashed and taken again rather than kept.
    #[test]
    fn a_damaged_snapshot_is_replaced_not_kept() {
        let tmp = tempfile::tempdir().unwrap();
        let (dir, bin) = (tmp.path().join("wad-backups"), tmp.path().join("trash"));
        std::fs::create_dir_all(&dir).unwrap();
        let wad = tmp.path().join("vz-patch.wad");
        std::fs::write(&wad, b"the deployed patch").unwrap();

        let first = snapshot_wad(&wad, &dir, Some(&bin)).unwrap();
        assert_eq!(std::fs::read(&first.path).unwrap(), b"the deployed patch");

        std::fs::write(&first.path, b"the depl").unwrap();
        let again = snapshot_wad(&wad, &dir, Some(&bin)).unwrap();
        assert_eq!(again.path, first.path);
        assert_eq!(std::fs::read(&again.path).unwrap(), b"the deployed patch");
        assert_eq!(std::fs::read_dir(&bin).unwrap().count(), 1, "the damaged copy went to the trash");
        assert!(std::fs::read_dir(&dir).unwrap().all(|e| !e.unwrap().path().to_string_lossy().ends_with(".part")));
    }

    /// Restoring refuses a snapshot whose bytes no longer match its name.
    #[test]
    fn a_damaged_snapshot_is_not_restored() {
        let tmp = tempfile::tempdir().unwrap();
        let wad = tmp.path().join("vz-patch.wad");
        std::fs::write(&wad, b"the deployed patch").unwrap();
        let snap = snapshot_wad(&wad, tmp.path(), None).unwrap();
        assert!(verified_snapshot(tmp.path(), &snap.file).is_ok());
        std::fs::write(&snap.path, b"truncated").unwrap();
        let e = verified_snapshot(tmp.path(), &snap.file).unwrap_err();
        assert!(e.contains("damaged"), "{e}");
        assert!(verified_snapshot(tmp.path(), "vz-patch.0000000000000000.wad").is_err());
    }

    /// The most recently displaced snapshots survive a prune, and displacing an old WAD again makes
    /// it recent.
    #[test]
    fn pruning_keeps_the_most_recently_displaced_snapshots() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("wad-backups");
        std::fs::create_dir_all(&dir).unwrap();
        let wad = tmp.path().join("vz-patch.wad");
        let displace = |body: &str, age_secs: u64| {
            std::fs::write(&wad, body).unwrap();
            let snap = snapshot_wad(&wad, &dir, None).unwrap();
            let when = std::time::SystemTime::now() - std::time::Duration::from_secs(age_secs);
            std::fs::File::options().write(true).open(&snap.path).unwrap().set_modified(when).unwrap();
            PathBuf::from(snap.path)
        };
        let (a, b, c) = (displace("a", 300), displace("b", 200), displace("c", 100));
        std::fs::write(&wad, "a").unwrap();
        snapshot_wad(&wad, &dir, None).unwrap();

        prune_snapshots(&dir, 2).unwrap();
        assert_eq!(snapshots_newest_first(&dir).unwrap(), vec![a, c]);
        assert!(!b.exists());
    }

    fn rec(sha: &str) -> DeployedWadRecord {
        DeployedWadRecord {
            installed_at: "/game/data/vz-patch.wad".into(),
            sha256: sha.into(),
            byte_size: 4096,
            deployed_at: 1_754_400_000,
        }
    }

    /// The headline: what is deployed survives being written and read back by a later session.
    /// This is the left-hand side a log's build attribution gets compared against, and before
    /// the ledger existed there was none.
    #[test]
    fn the_deployed_hash_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("deployed-wad.json");

        assert!(read_ledger_at(&path).unwrap().is_none(), "nothing deployed yet");

        write_ledger_at(&path, &rec("aa11")).unwrap();
        let got = read_ledger_at(&path).unwrap().expect("a record");
        assert_eq!(got.sha256, "aa11");
        assert_eq!(got.byte_size, 4096);
        assert_eq!(got.installed_at, "/game/data/vz-patch.wad");

        // A second deploy replaces the row rather than appending: there is only ever one live WAD.
        write_ledger_at(&path, &rec("bb22")).unwrap();
        assert_eq!(read_ledger_at(&path).unwrap().unwrap().sha256, "bb22");
    }

    /// Uninstalling the patch must leave *no* record, not a blank one — "no deploy record" is
    /// the state an ASI-only setup is legitimately in, and it has to be expressible.
    #[test]
    fn uninstall_clears_the_record() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("deployed-wad.json");
        write_ledger_at(&path, &rec("aa11")).unwrap();

        clear_ledger_at(&path).unwrap();
        assert!(read_ledger_at(&path).unwrap().is_none());
        // Clearing an already-clear ledger is not an error (restore-to-stock is idempotent).
        clear_ledger_at(&path).unwrap();
    }

    /// A ledger we cannot parse is an error, never a silent "nothing is deployed" — that
    /// confusion would make a stale convoy look like a fresh one.
    #[test]
    fn a_corrupt_ledger_is_not_mistaken_for_an_empty_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("deployed-wad.json");
        std::fs::write(&path, b"{ this is not json").unwrap();

        let err = read_ledger_at(&path).unwrap_err();
        assert!(err.contains("unreadable"), "got: {err}");
    }

    fn store(dir: &Path) -> PlacementStore {
        PlacementStore {
            ledger: dir.join("ledger/placed-files.json"),
            trash: dir.join("trash"),
        }
    }

    /// Build a staged file on disk the way `wad_builder::stage_placements` leaves one.
    fn stage(root: &Path, relative: &str, body: &str, shipment: &str) -> StagedFile {
        let path = root.join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, body).unwrap();
        StagedFile {
            source: path.to_string_lossy().to_string(),
            relative: relative.to_string(),
            sha256: loadprobe::sha256::sha256_hex(body.as_bytes()),
            shipment: shipment.to_string(),
            display: None,
            language: None,
        }
    }

    /// The headline defect: a Shipment carrying a `native_hook` used to build clean and deploy
    /// nothing. Its plugin must actually reach the game folder.
    #[test]
    fn a_native_hook_plugin_reaches_the_game_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(&game).unwrap();
        // qm always records an .asi under `scripts/` — that is its only choice.
        let staged = [stage(&build, "scripts/my-hook.asi", "MZ plugin", "Hooky")];

        let out = install_placements(&store(tmp.path()), &staged, &[], &game, "scripts").unwrap();
        assert_eq!(out.placed.len(), 1);
        let landed = game.join("scripts/my-hook.asi");
        assert!(landed.is_file(), "the plugin is in the game folder");
        assert_eq!(std::fs::read_to_string(&landed).unwrap(), "MZ plugin");
        assert_eq!(out.placed[0].abs_path, landed.to_string_lossy());
        assert_eq!(out.placed[0].shipment, "Hooky");
    }

    /// The ASI loader scans four folders, and WHICH one is a modkit setting rather than the
    /// Shipment's call. A plugin must follow `asiTarget` wherever the user pointed it.
    #[test]
    fn a_plugin_follows_the_users_asi_target() {
        for target in VALID_ASI_TARGETS {
            let tmp = tempfile::tempdir().unwrap();
            let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
            std::fs::create_dir_all(&game).unwrap();
            let staged = [stage(&build, "scripts/hook.asi", "MZ", "S")];

            let out = install_placements(&store(tmp.path()), &staged, &[], &game, target).unwrap();
            let expected = if *target == "." {
                game.join("hook.asi")
            } else {
                game.join(target).join("hook.asi")
            };
            assert!(expected.is_file(), "{target}: expected {}", expected.display());
            assert_eq!(out.placed[0].abs_path, expected.to_string_lossy());
        }
    }

    /// `PlaceIn` is a closed set of seven, and every one of them must land where it says. A
    /// companion is NOT re-rooted the way a plugin is: `scripts/OnBoot` is a Lua bridge rung and
    /// `plugins/x.ini` is a file its plugin opens by name — neither is modkit's to relocate.
    #[test]
    fn every_place_in_destination_lands_where_it_says() {
        // `PlaceIn::relative_dir()`, all seven arms, in declaration order.
        let destinations = [
            ("", "GameRoot"),
            ("scripts", "Scripts"),
            ("plugins", "Plugins"),
            ("update", "Update"),
            ("scripts/OnBoot", "OnBoot"),
            ("scripts/OnLoad", "OnLoad"),
            ("scripts/OnKey", "OnKey"),
        ];
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(&game).unwrap();

        let staged: Vec<StagedFile> = destinations
            .iter()
            .map(|(dir, name)| {
                let relative = if dir.is_empty() {
                    format!("{name}.ini")
                } else {
                    format!("{dir}/{name}.ini")
                };
                stage(&build, &relative, name, "Companions")
            })
            .collect();

        // Deliberately not "scripts": a companion must ignore the ASI target entirely.
        let out = install_placements(&store(tmp.path()), &staged, &[], &game, "plugins").unwrap();
        assert_eq!(out.placed.len(), 7);
        for (dir, name) in destinations {
            let expected = if dir.is_empty() {
                game.join(format!("{name}.ini"))
            } else {
                game.join(dir).join(format!("{name}.ini"))
            };
            assert!(expected.is_file(), "{name}: expected {}", expected.display());
            assert_eq!(std::fs::read_to_string(&expected).unwrap(), name);
        }
    }

    /// The other half of the same defect: a deploy with no undo record. Uninstall must take every
    /// placed file back out, and the ledger must end up empty.
    #[test]
    fn uninstall_removes_every_placed_file() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(&game).unwrap();
        let s = store(tmp.path());
        let staged = [
            stage(&build, "scripts/hook.asi", "MZ", "S"),
            stage(&build, "scripts/OnBoot/init.lua", "-- lua", "S"),
        ];
        install_placements(&s, &staged, &[], &game, "scripts").unwrap();
        assert!(game.join("scripts/hook.asi").is_file());

        let out = uninstall_placements(&s).unwrap();
        assert_eq!(out.removed.len(), 2, "both files removed: {out:?}");
        assert!(!game.join("scripts/hook.asi").exists());
        assert!(!game.join("scripts/OnBoot/init.lua").exists());
        assert!(s.read().is_empty(), "the ledger is emptied");
        assert!(!s.trash.exists(), "modkit's own copies are deleted, not trashed");
    }

    /// The disk-usage defect: every deploy moved every placed file to the trash and copied it in
    /// again. A redeploy of the same build changes nothing on disk and trashes nothing, and the
    /// foreign file displaced the first time still goes back on uninstall.
    #[test]
    fn redeploying_the_same_build_leaves_its_files_in_place() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(game.join("data")).unwrap();
        std::fs::write(game.join("data/source.wad"), "big WAD").unwrap();
        std::fs::write(game.join("data/shell-patch.wad"), "theirs").unwrap();
        let s = store(tmp.path());
        let staged = [stage(&build, "data/shell-patch.wad", "ours", "A")];
        let copies = [StreamCopy {
            from: "data/source.wad".into(),
            to: "data/copy.wad".into(),
            bytes: 7,
            sha256: loadprobe::sha256::sha256_hex(b"big WAD"),
            shipment: "A".into(),
        }];
        install_placements(&s, &staged, &copies, &game, "scripts").unwrap();

        // A rewritten file would get a new mtime; one left alone keeps this one.
        let old = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000);
        let placed = [game.join("data/shell-patch.wad"), game.join("data/copy.wad")];
        for p in &placed {
            std::fs::File::options().write(true).open(p).unwrap().set_modified(old).unwrap();
        }

        for _ in 0..3 {
            let out = install_placements(&s, &staged, &copies, &game, "scripts").unwrap();
            assert_eq!(out.placed.len(), 2);
            assert!(out.removed.is_empty() && out.backed_up.is_empty(), "{out:?}");
        }
        for p in &placed {
            assert_eq!(std::fs::metadata(p).unwrap().modified().unwrap(), old, "{}", p.display());
        }
        assert!(!s.trash.exists(), "nothing was trashed");
        assert_eq!(s.read().len(), 2, "each file is recorded once");

        uninstall_placements(&s).unwrap();
        assert_eq!(names_in(&game.join("data")), vec!["shell-patch.wad", "source.wad"]);
        assert_eq!(std::fs::read_to_string(&placed[0]).unwrap(), "theirs");
    }

    /// A placed file the player edited is not "already placed", even when the build is unchanged:
    /// the edit is set aside as `.bak` and the build's bytes go in.
    #[test]
    fn redeploying_over_an_edited_file_keeps_the_edit() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(&game).unwrap();
        let s = store(tmp.path());
        let staged = [stage(&build, "scripts/hook.ini", "default", "S")];
        install_placements(&s, &staged, &[], &game, "scripts").unwrap();
        std::fs::write(game.join("scripts/hook.ini"), "edited").unwrap();

        install_placements(&s, &staged, &[], &game, "scripts").unwrap();
        assert_eq!(std::fs::read_to_string(game.join("scripts/hook.ini")).unwrap(), "default");
        assert_eq!(std::fs::read_to_string(game.join("scripts/hook.ini.bak")).unwrap(), "edited");
    }

    /// A removal that fails part way keeps the files staying in place in the ledger, so they can
    /// still be uninstalled.
    #[test]
    fn a_failed_removal_keeps_the_unchanged_files_recorded() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(game.join("scripts")).unwrap();
        std::fs::write(game.join("scripts/drop.asi"), "theirs").unwrap();
        let s = store(tmp.path());
        let keep = stage(&build, "scripts/keep.asi", "keep", "A");
        let first = [keep.clone(), stage(&build, "scripts/drop.asi", "drop", "B")];
        install_placements(&s, &first, &[], &game, "scripts").unwrap();
        std::fs::remove_file(game.join("scripts/drop.asi.bak")).unwrap();

        install_placements(&s, &[keep], &[], &game, "scripts").unwrap_err();
        let recorded: Vec<String> = s.read().into_iter().map(|f| f.relative).collect();
        assert_eq!(recorded, vec!["scripts/keep.asi", "scripts/drop.asi"]);
    }

    /// Re-deploying a load order that dropped a Shipment must take that Shipment's plugin out,
    /// not leave it loading into the game forever.
    #[test]
    fn a_dropped_plugin_is_removed_on_the_next_deploy() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(&game).unwrap();
        let s = store(tmp.path());

        let first = [
            stage(&build, "scripts/keep.asi", "keep", "A"),
            stage(&build, "scripts/drop.asi", "drop", "B"),
        ];
        install_placements(&s, &first, &[], &game, "scripts").unwrap();

        let second = [stage(&build, "scripts/keep.asi", "keep", "A")];
        let out = install_placements(&s, &second, &[], &game, "scripts").unwrap();

        assert!(game.join("scripts/keep.asi").is_file(), "kept");
        assert!(!game.join("scripts/drop.asi").exists(), "dropped");
        assert!(out.removed.contains(&"scripts/drop.asi".to_string()));
        assert_eq!(out.placed.len(), 1);
        // And no `.bak` was made for our own file — the ledger sweep took it out first.
        assert!(!game.join("scripts/keep.asi.bak").exists());
        assert!(out.backed_up.is_empty(), "{out:?}");
    }

    /// A file the user replaced by hand is not ours to delete. Leave it, and say so.
    #[test]
    fn a_hand_edited_file_is_left_alone_and_reported() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(&game).unwrap();
        let s = store(tmp.path());
        let staged = [stage(&build, "scripts/hook.asi", "v1", "S")];
        install_placements(&s, &staged, &[], &game, "scripts").unwrap();

        // The user drops a newer build of the plugin in themselves.
        std::fs::write(game.join("scripts/hook.asi"), "v2 by hand").unwrap();

        let out = uninstall_placements(&s).unwrap();
        assert!(out.removed.is_empty());
        assert_eq!(out.skipped, vec!["scripts/hook.asi".to_string()]);
        assert_eq!(
            std::fs::read_to_string(game.join("scripts/hook.asi")).unwrap(),
            "v2 by hand"
        );
    }

    /// Somebody else's plugin at our destination is displaced, never overwritten.
    #[test]
    fn a_foreign_file_is_backed_up_rather_than_clobbered() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(game.join("scripts")).unwrap();
        std::fs::write(game.join("scripts/hook.asi"), "somebody else's").unwrap();

        let staged = [stage(&build, "scripts/hook.asi", "ours", "S")];
        let out = install_placements(&store(tmp.path()), &staged, &[], &game, "scripts").unwrap();

        assert_eq!(out.backed_up, vec!["scripts/hook.asi".to_string()]);
        assert_eq!(
            std::fs::read_to_string(game.join("scripts/hook.asi.bak")).unwrap(),
            "somebody else's"
        );
        assert_eq!(
            std::fs::read_to_string(game.join("scripts/hook.asi")).unwrap(),
            "ours"
        );
    }

    /// A `.bak` already beside the foreign file never stops the deploy: it goes to the trash, the
    /// foreign file becomes the new `.bak`, and uninstall moves that one back.
    #[test]
    fn an_old_backup_in_the_way_is_trashed_and_replaced() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(game.join("scripts")).unwrap();
        std::fs::write(game.join("scripts/hook.asi"), "foreign v2").unwrap();
        std::fs::write(game.join("scripts/Hook.asi.BAK"), "foreign v1").unwrap();

        let s = store(tmp.path());
        let staged = [stage(&build, "scripts/hook.asi", "ours", "S")];
        let out = install_placements(&s, &staged, &[], &game, "scripts").unwrap();

        assert_eq!(out.backed_up, vec!["scripts/hook.asi".to_string()]);
        assert_eq!(names_in(&game.join("scripts")), vec!["hook.asi", "hook.asi.bak"]);
        assert_eq!(
            std::fs::read_to_string(game.join("scripts/hook.asi.bak")).unwrap(),
            "foreign v2"
        );
        assert_eq!(std::fs::read_to_string(game.join("scripts/hook.asi")).unwrap(), "ours");
        let trashed: Vec<String> = std::fs::read_dir(&s.trash)
            .unwrap()
            .map(|e| std::fs::read_to_string(e.unwrap().path()).unwrap())
            .collect();
        assert_eq!(trashed, vec!["foreign v1".to_string()]);

        uninstall_placements(&s).unwrap();
        assert_eq!(names_in(&game.join("scripts")), vec!["hook.asi"]);
        assert_eq!(
            std::fs::read_to_string(game.join("scripts/hook.asi")).unwrap(),
            "foreign v2"
        );
    }

    /// Uninstalling with nothing recorded is a no-op, not a panic — the state every install that
    /// predates this feature is in.
    #[test]
    fn uninstalling_with_no_ledger_is_a_no_op() {
        let tmp = tempfile::tempdir().unwrap();
        let out = uninstall_placements(&store(tmp.path())).unwrap();
        assert!(out.removed.is_empty() && out.skipped.is_empty());
    }

    /// The bytes that land are verified against the bytes that were built, exactly as the WAD half
    /// is. A record whose digest does not describe its file is refused rather than installed.
    #[test]
    fn a_digest_mismatch_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(&game).unwrap();
        let mut staged = stage(&build, "scripts/hook.asi", "real bytes", "S");
        staged.sha256 = "0".repeat(64);

        let err = install_placements(&store(tmp.path()), &[staged], &[], &game, "scripts").unwrap_err();
        assert!(err.contains("does not match the built file"), "got: {err}");
    }

    /// The exact on-disk names in `dir`, sorted.
    fn names_in(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        names
    }

    /// A merged `english-patch.wad` replaces the game's `English-patch.wad` (the same file on the
    /// game's filesystem): the original is backed up, the ledger records both, and uninstall takes
    /// modkit's out and puts the original back under its own name.
    #[test]
    fn a_language_patch_backs_up_the_existing_file_and_uninstall_restores_it() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(game.join("data")).unwrap();
        std::fs::write(game.join("data/English-patch.wad"), "retail patch").unwrap();
        let s = store(tmp.path());
        let mut patch = stage(&build, "data/english-patch.wad", "merged patch", "A, B");
        patch.language = Some("english".into());

        let out = install_placements(&s, &[patch], &[], &game, "scripts").unwrap();
        assert_eq!(out.backed_up, vec!["data/english-patch.wad".to_string()]);
        assert_eq!(names_in(&game.join("data")), vec!["English-patch.wad.bak", "english-patch.wad"]);
        assert_eq!(
            std::fs::read_to_string(game.join("data/english-patch.wad")).unwrap(),
            "merged patch"
        );
        let ledger = s.read();
        assert_eq!(ledger.len(), 1);
        assert_eq!(ledger[0].relative, "data/english-patch.wad");
        assert_eq!(
            ledger[0].displaced,
            Some(DisplacedFile {
                original: game.join("data").join("English-patch.wad").to_string_lossy().to_string(),
                backup: game.join("data").join("English-patch.wad.bak").to_string_lossy().to_string(),
            })
        );

        let out = uninstall_placements(&s).unwrap();
        assert_eq!(out.removed, vec!["data/english-patch.wad".to_string()]);
        assert_eq!(out.restored, vec!["data/english-patch.wad".to_string()]);
        assert_eq!(names_in(&game.join("data")), vec!["English-patch.wad"]);
        assert_eq!(
            std::fs::read_to_string(game.join("data/English-patch.wad")).unwrap(),
            "retail patch"
        );
        assert!(s.read().is_empty());
    }

    /// A `shell-patch.wad` with nothing in its way is installed, recorded, and removed on uninstall;
    /// a redeploy takes the previous one out before putting the new one in, so no `.bak` of
    /// modkit's own file is made.
    #[test]
    fn a_shell_patch_is_installed_recorded_and_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(game.join("data")).unwrap();
        let s = store(tmp.path());

        let first = stage(&build, "data/shell-patch.wad", "shell v1", "A");
        install_placements(&s, &[first], &[], &game, "scripts").unwrap();
        let second = stage(&build, "data/shell-patch.wad", "shell v2", "A, B");
        let out = install_placements(&s, &[second], &[], &game, "scripts").unwrap();
        assert!(out.backed_up.is_empty(), "{out:?}");
        assert_eq!(out.removed, vec!["data/shell-patch.wad".to_string()]);
        assert_eq!(names_in(&game.join("data")), vec!["shell-patch.wad"]);
        assert_eq!(s.read()[0].shipment, "A, B");
        assert_eq!(s.read()[0].displaced, None);

        let out = uninstall_placements(&s).unwrap();
        assert_eq!(out.removed, vec!["data/shell-patch.wad".to_string()]);
        assert!(out.restored.is_empty());
        assert!(names_in(&game.join("data")).is_empty());
    }

    /// A `data_wad` placement's display name reaches the ledger, which is where the language
    /// screen reads it from.
    #[test]
    fn a_data_wad_display_name_is_recorded() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(&game).unwrap();
        let s = store(tmp.path());
        let mut wad = stage(&build, "data/polski.wad", "FFCS", "Lang");
        wad.display = Some("Polski".into());

        let out = install_placements(&s, &[wad], &[], &game, "scripts").unwrap();
        assert_eq!(out.placed[0].display.as_deref(), Some("Polski"));
        assert_eq!(s.read()[0].display.as_deref(), Some("Polski"));
    }

    fn vo_copy(sha256: String) -> StreamCopy {
        StreamCopy {
            from: "data/Audios/vo_stream.english.pws".into(),
            to: "data/Audios/vo_stream.polski.pws".into(),
            bytes: 8,
            sha256,
            shipment: "Lang".into(),
        }
    }

    /// A stream copy whose source matches the digest qm recorded is made, recorded, and removed on
    /// uninstall; the source keeps its bytes.
    #[test]
    fn a_stream_copy_with_a_matching_source_is_made_and_undone() {
        let tmp = tempfile::tempdir().unwrap();
        let game = tmp.path().join("game");
        let audios = game.join("data/Audios");
        std::fs::create_dir_all(&audios).unwrap();
        std::fs::write(audios.join("vo_stream.english.pws"), "VO bytes").unwrap();
        let s = store(tmp.path());
        let copy = vo_copy(loadprobe::sha256::sha256_hex(b"VO bytes"));

        let out = install_placements(&s, &[], &[copy], &game, "scripts").unwrap();
        assert_eq!(out.placed.len(), 1);
        assert_eq!(out.placed[0].relative, "data/Audios/vo_stream.polski.pws");
        assert_eq!(out.placed[0].shipment, "Lang");
        assert_eq!(
            std::fs::read_to_string(audios.join("vo_stream.polski.pws")).unwrap(),
            "VO bytes"
        );
        assert_eq!(s.read().len(), 1);

        let out = uninstall_placements(&s).unwrap();
        assert_eq!(out.removed, vec!["data/Audios/vo_stream.polski.pws".to_string()]);
        assert_eq!(names_in(&audios), vec!["vo_stream.english.pws"]);
        assert_eq!(
            std::fs::read_to_string(audios.join("vo_stream.english.pws")).unwrap(),
            "VO bytes"
        );
    }

    /// A stream copy whose source is not the file qm read is refused, and nothing is copied.
    #[test]
    fn a_stream_copy_with_a_different_source_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let game = tmp.path().join("game");
        let audios = game.join("data/Audios");
        std::fs::create_dir_all(&audios).unwrap();
        std::fs::write(audios.join("vo_stream.english.pws"), "other VO").unwrap();
        let copy = vo_copy(loadprobe::sha256::sha256_hex(b"VO bytes"));

        let err = install_placements(&store(tmp.path()), &[], &[copy], &game, "scripts").unwrap_err();
        assert!(err.contains("Refusing to copy"), "got: {err}");
        assert_eq!(names_in(&audios), vec!["vo_stream.english.pws"]);
    }

    /// A displaced file whose backup is gone cannot be put back: uninstall says so and keeps the
    /// entry in the ledger for a retry.
    #[test]
    fn a_missing_backup_fails_uninstall_and_keeps_the_entry() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(game.join("data")).unwrap();
        std::fs::write(game.join("data/shell-patch.wad"), "theirs").unwrap();
        let s = store(tmp.path());
        let patch = stage(&build, "data/shell-patch.wad", "ours", "A");
        install_placements(&s, &[patch], &[], &game, "scripts").unwrap();
        std::fs::remove_file(game.join("data/shell-patch.wad.bak")).unwrap();

        let err = uninstall_placements(&s).unwrap_err();
        assert!(err.contains("which is gone"), "got: {err}");
        assert_eq!(s.read().len(), 1, "the entry survives for a retry");
    }

    /// The player deleted both modkit's file and the `.bak`: the check names the placement, and
    /// the refusal names it too, before anything moves.
    #[test]
    fn a_lost_backup_is_listed_and_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(game.join("scripts")).unwrap();
        std::fs::write(game.join("scripts/lua_bridge.asi"), "theirs").unwrap();
        let s = store(tmp.path());
        let asi = stage(&build, "scripts/lua_bridge.asi", "ours", "lua-bridge");
        install_placements(&s, &[asi], &[], &game, "scripts").unwrap();
        assert!(s.lost_backups().is_empty(), "the .bak is still there");

        std::fs::remove_file(game.join("scripts/lua_bridge.asi")).unwrap();
        std::fs::remove_file(game.join("scripts/lua_bridge.asi.bak")).unwrap();

        let lost = s.lost_backups();
        assert_eq!(lost.len(), 1);
        assert_eq!(lost[0].relative, "scripts/lua_bridge.asi");
        assert_eq!(lost[0].shipment, "lua-bridge");
        let err = refuse_lost_backups(&s).unwrap_err();
        assert!(err.starts_with("Nothing was changed."), "got: {err}");
        assert!(err.contains("scripts/lua_bridge.asi (lua-bridge;"), "got: {err}");
    }

    /// A placement the player replaced by hand is left alone with its `.bak`, so a missing `.bak`
    /// there stops nothing and is not listed.
    #[test]
    fn a_replaced_placement_with_no_backup_is_not_lost() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(game.join("scripts")).unwrap();
        std::fs::write(game.join("scripts/a.asi"), "theirs").unwrap();
        let s = store(tmp.path());
        install_placements(&s, &[stage(&build, "scripts/a.asi", "ours", "A")], &[], &game, "scripts")
            .unwrap();
        std::fs::write(game.join("scripts/a.asi"), "edited").unwrap();
        std::fs::remove_file(game.join("scripts/a.asi.bak")).unwrap();

        assert!(s.lost_backups().is_empty());
        let out = uninstall_placements(&s).unwrap();
        assert_eq!(out.skipped, vec!["scripts/a.asi"]);
    }

    /// Forgetting drops only the displaced record: the placement stays, so the next deploy still
    /// takes modkit's file out, and then goes through.
    #[test]
    fn a_forgotten_backup_unblocks_the_next_deploy() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(game.join("scripts")).unwrap();
        std::fs::write(game.join("scripts/a.asi"), "theirs").unwrap();
        let s = store(tmp.path());
        install_placements(&s, &[stage(&build, "scripts/a.asi", "ours", "A")], &[], &game, "scripts")
            .unwrap();
        std::fs::remove_file(game.join("scripts/a.asi.bak")).unwrap();
        assert_eq!(s.lost_backups().len(), 1);

        s.forget_lost_backups(None).unwrap();
        assert!(s.lost_backups().is_empty());
        let kept = s.read();
        assert_eq!(kept.len(), 1, "the placement is still recorded");
        assert!(kept[0].displaced.is_none());
        refuse_lost_backups(&s).unwrap();

        let out = install_placements(&s, &[], &[], &game, "scripts").unwrap();
        assert_eq!(out.removed, vec!["scripts/a.asi"], "modkit's file still comes out");
        assert!(out.restored.is_empty());
        assert!(!game.join("scripts/a.asi").exists());
    }

    /// Forgetting one Shipment's lost backups leaves the others' listed.
    #[test]
    fn forgetting_one_shipment_keeps_the_others() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(game.join("scripts")).unwrap();
        std::fs::write(game.join("scripts/a.asi"), "theirs a").unwrap();
        std::fs::write(game.join("scripts/b.asi"), "theirs b").unwrap();
        let s = store(tmp.path());
        let staged = [
            stage(&build, "scripts/a.asi", "ours a", "A"),
            stage(&build, "scripts/b.asi", "ours b", "B"),
        ];
        install_placements(&s, &staged, &[], &game, "scripts").unwrap();
        std::fs::remove_file(game.join("scripts/a.asi.bak")).unwrap();
        std::fs::remove_file(game.join("scripts/b.asi.bak")).unwrap();

        s.forget_lost_backups(Some("A")).unwrap();
        let lost = s.lost_backups();
        assert_eq!(lost.len(), 1);
        assert_eq!(lost[0].shipment, "B");
    }

    /// A `.bak` that came back before Forget ran is still moved back, never forgotten.
    #[test]
    fn a_backup_that_is_back_is_not_forgotten() {
        let tmp = tempfile::tempdir().unwrap();
        let (build, game) = (tmp.path().join("build"), tmp.path().join("game"));
        std::fs::create_dir_all(game.join("scripts")).unwrap();
        std::fs::write(game.join("scripts/a.asi"), "theirs").unwrap();
        let s = store(tmp.path());
        install_placements(&s, &[stage(&build, "scripts/a.asi", "ours", "A")], &[], &game, "scripts")
            .unwrap();

        s.forget_lost_backups(None).unwrap();
        assert!(s.read()[0].displaced.is_some());
        let out = uninstall_placements(&s).unwrap();
        assert_eq!(out.restored, vec!["scripts/a.asi"]);
        assert_eq!(std::fs::read_to_string(game.join("scripts/a.asi")).unwrap(), "theirs");
    }
}
