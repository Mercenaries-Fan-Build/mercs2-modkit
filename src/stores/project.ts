import { defineStore } from "pinia";
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { check as checkUpdate, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { validationFailedStatus } from "../statusText";
import type {
  AsiMod,
  BuildResult,
  CatalogMod,
  Catalog,
  ClaimConflict,
  RepoSource,
  ComponentStatus,
  ComponentUpdate,
  ConflictGraph,
  CrackResult,
  LicenseStatus,
  DxwrapperResult,
  DeployedAsi,
  DeployResult,
  DeployWadResult,
  EmptyTrashResult,
  DeployedWadRecord,
  Origin,
  ExeIdentity,
  LaunchPlan,
  GameInfo,
  IncompatibilityCheck,
  ComponentRemoval,
  InstallDllResult,
  InstallResult,
  LoadedMod,
  LogReport,
  ModelGeometry,
  ModelVariant,
  ModkitUpdate,
  MercsInkInstall,
  MarketLink,
  DependencyInstall,
  DependencyPlan,
  RemovalOutcome,
  SavedShipments,
  ShipmentRemovalPlan,
  PrebuiltWad,
  RegistryFeed,
  RegistryMod,
  ReleaseInfo,
  Resolution,
  ShipmentRef,
  RuntimeInfo,
  RuntimeSettings,
  RuntimeSettingsView,
  EnvVar,
  WineStatus,
  WineInstall,
  SaveBackupInfo,
  SavesInfo,
  TextureDetails,
  TextureEntry,
  TextureExport,
  TexturePart,
  TexturePreview,
  TextureSwap,
  TextureTarget,
  ToolsetProgress,
  ToolsetStatus,
  ToolsRunning,
  BackupResult,
  RestoreResult,
  TrashResult,
  TrashUsage,
  ValidationResult,
  WadBackup,
  WardrobeModel,
  WardrobeOutfit,
  VcRedistStatus,
  InstallVcRedistResult,
  VerifyReport,
  GenerateManifestResult,
  DebugZipResult,
  RegionStatus,
  NormalizeRegionResult,
  LanguageStatus,
  SetLanguageResult,
  SetAddedLanguageResult,
  LostBackup,
  GuardWarning,
} from "../types";

const GAME_PATH_KEY = "mercs2-modkit:gamePath";
const ASI_TARGET_KEY = "mercs2-modkit:asiTarget";
const LIBRARY_KEY = "mercs2-modkit:library";
// Versions of the core components modkit last installed, remembered so a later
// release of either can be flagged as an available update.
const REGION_KEY = "mercs2-modkit:preferredRegion";
// Signature of the load order that produced the currently-deployed WAD, so a later change to
// the load order can be recognised as "not in your game yet".
const DEPLOYED_SIG_KEY = "mercs2-modkit:deployedSignature";

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * The provenance of a catalog install, captured while the {@link CatalogMod} is still in hand.
 *
 * This is the only moment it is knowable. Nothing the installer returns points back at the
 * catalogue entry: a WAD-kind install keeps no repository, slug or tag, and an ASI keeps the
 * pair only inside `slugify(\`${repo_name}-${slug}\`)`, which is lossy and cannot be parsed
 * back. That is why `catalogModBlockedBy` and `catalogModState` below re-associate an installed
 * plugin with its catalogue entry by matching `.asi` filenames — a guess this replaces for
 * everything installed from here on.
 *
 * The id is the `"repo-url#slug"` composite modkit already addresses cross-repo mods by (see
 * `CatalogMod.incompatible`), not a new format. A bare slug would not do: it is unique only
 * within its repository.
 *
 * Version prefers the author-declared one over the release tag, matching what the Library shows
 * and what update checks compare. Null when neither exists — an unreleased mod is the expected
 * state for one being actively worked on, so it is a bucket, not missing data.
 */
function catalogOrigin(item: CatalogMod, releaseTag: string | null): Origin {
  return {
    source: "catalog",
    id: catalogRef(item),
    version: item.version ?? releaseTag,
  };
}

/**
 * How modkit addresses a mod across repositories — the same `"repo-url#slug"` composite
 * `CatalogMod.incompatible` uses. A bare slug is unique only inside one repository.
 */
function catalogRef(c: CatalogMod): string {
  return `${c.repository}#${c.slug}`;
}

/** The `.asi` asset basenames a catalog mod deploys. */
function catalogAsiNames(item: CatalogMod): string[] {
  return item.assets
    .filter((a) => a.toLowerCase().endsWith(".asi"))
    .map((a) => a.split(/[\\/]/).pop() ?? a);
}

/** Parse a loose semver-ish string ("v0.2.0", "1.10") into numeric parts. */
function parseVer(v: string): number[] {
  return v
    .replace(/^v/i, "")
    .split(".")
    .map((x) => parseInt(x, 10) || 0);
}

/** True if version `a` is strictly newer than `b`. */
function semverGt(a: string, b: string): boolean {
  const A = parseVer(a);
  const B = parseVer(b);
  const n = Math.max(A.length, B.length);
  for (let i = 0; i < n; i++) {
    const x = A[i] ?? 0;
    const y = B[i] ?? 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}

/**
 * The Library entry backing a catalog mod.
 *
 * Prefers the origin captured at install, which is an exact answer. Falls back to matching
 * `.asi` basenames — how every one of these lookups worked before origins existed, and still
 * the only thing available for a row installed back then. The fallback is a guess: two mods
 * shipping a plugin of the same name are indistinguishable to it, and a mod that renames its
 * plugin between releases loses its own Library entry.
 */
function libEntryFor(asiMods: AsiMod[], item: CatalogMod): AsiMod | undefined {
  const ref = catalogRef(item);
  const exact = asiMods.find(
    (m) => m.origin?.source === "catalog" && m.origin.id === ref
  );
  if (exact) return exact;

  const asis = catalogAsiNames(item);
  return asiMods.find((m) =>
    m.asiFiles.some((f) => asis.includes(f.split(/[\\/]/).pop() ?? f))
  );
}

/** The catalog mod backing a Library ASI mod — the reverse of {@link libEntryFor}. */
function findCatalogForLib(
  catalog: CatalogMod[],
  mod: AsiMod
): CatalogMod | undefined {
  const ref = mod.origin?.source === "catalog" ? mod.origin.id : null;
  if (ref) {
    const exact = catalog.find((c) => catalogRef(c) === ref);
    if (exact) return exact;
  }
  const asis = mod.asiFiles.map((f) => f.split(/[\\/]/).pop() ?? f);
  return catalog.find((c) => catalogAsiNames(c).some((a) => asis.includes(a)));
}

/** Repository whose releases drive modkit's own self-update check. */
const MODKIT_REPO = "https://github.com/Mercenaries-Fan-Build/mercs2-modkit";

/**
 * Pending in-place update from the Tauri updater. Kept outside Pinia state:
 * it's a live handle with methods, not serializable data.
 */
let pendingUpdate: Update | null = null;
/** Repos publishing the core components modkit installs (release-checked too). */

/**
 * Live state of the guided "Apply to game" pipeline (Build · Validate · Deploy).
 *
 * `null` when idle. `active` is true only while a step is running; the terminal steps
 * (`done` / `conflict` / `error`) stay set with `active: false` so the game bar can explain the
 * outcome until the next attempt.
 */
export interface ApplyStatus {
  active: boolean;
  step:
    | "build"
    | "validate"
    | "deploy"
    | "done"
    | "conflict"
    | "invalid"
    | "lost-backups"
    | "guard"
    | "error";
  message: string;
  /** Result of the validate step: true/false once it ran, null if it was skipped or couldn't. */
  validationOk: boolean | null;
  /** Unresolvable partial-overlap conflicts, when `step === "conflict"`. */
  conflicts: ClaimConflict[];
}

interface ProjectState {
  // Base game
  gamePath: string | null;
  gameInfo: GameInfo | null;
  /** Whether the game instance modkit launched is currently running. */
  gameRunning: boolean;
  /** What a launch would use on this host (Wine/Proton, prefix), from runtime.json. */
  runtimeInfo: RuntimeInfo | null;
  /** The backend's runtime.json and its path. */
  runtimeSettings: RuntimeSettingsView | null;
  /** macOS: installed and published Wine builds. */
  wineStatus: WineStatus | null;
  /** Why part of the Runtime panel could not load; shown in the panel. */
  runtimeErrors: string[];
  // WAD-asset mods — array order is the load order (top wins conflicts).
  mods: LoadedMod[];
  // ASI-plugin mods (deployed into the game's ASI loader folder).
  asiMods: AsiMod[];
  /** mod id -> enabled (defaults to true). Shared across both mod kinds. */
  enabled: Record<string, boolean>;
  // Mod catalog (per-mod rows expanded from repository sources)
  catalog: CatalogMod[];
  catalogSource: string | null;
  /**
   * The mercs.ink registry. A *separate* collection from {@link catalog}, never merged into
   * it: a registry mod is identified by an opaque server-composed id and a catalog mod by
   * `"repo-url#slug"`, and those namespaces are not comparable. Not persisted — it is a
   * remote catalogue like `catalog`, and the Rust client keeps the ETag-validated copy that
   * survives a restart.
   */
  registryMods: RegistryMod[];
  /** The registry list came from the local cache because mercs.ink could not be reached. */
  registryStale: boolean;
  /** Why it is stale, in the user's words. Shown as a banner, not an error. */
  registryWarning: string | null;
  /** A deep link handed to the Mod Market, which installs it or reports why it was refused. */
  pendingMarketLink: MarketLink | null;
  // User-added custom mod-source repositories (persisted on disk via Rust).
  customSources: RepoSource[];
  // modkit self-update (vs its GitHub releases)
  modkitUpdate: ModkitUpdate | null;
  /** In-place update download/install in progress. */
  updateInstalling: boolean;
  /** Download progress 0-100, or null when the size is unknown. */
  updateProgress: number | null;
  /**
   * Install state of every artifact modkit manages, from the backend ledger.
   *
   * This replaced three `localStorage` version strings. They could not survive a
   * cleared profile (which made the update check silently never fire, since it
   * gated on a known current version), were never compared against the files on
   * disk, and could not say *which* of six pmc_bb builds was installed.
   */
  managed: ComponentStatus[];
  // Release-update status per core component, keyed "pmc_bb" / "apply_crack".
  // Derived from `managed`; kept in this shape so the existing views are unchanged.
  componentUpdates: Record<string, ComponentUpdate>;
  // Workshop toolset (the mercs2-wad-simulator release binaries modkit manages).
  toolset: ToolsetStatus | null;
  /** An install/update is running; holds which tool is in flight. */
  toolsetProgress: ToolsetProgress | null;
  /** Names of windowed tools modkit started that are still running. */
  runningTools: string[];
  // Host's 32-bit VC++ 2008 runtime status (null = not yet checked).
  vcRedist: VcRedistStatus | null;
  // Matchmaking region registry status (null = not yet checked / N/A).
  region: RegionStatus | null;
  // SecuROM activation / licensing status (null = not yet checked, or failed). When
  // licensed, Setup uses the dxwrapper path and leaves the exe untouched.
  license: LicenseStatus | null;
  // Why the last licence check failed (e.g. a prefix registry file that can't be
  // read); null when it succeeded or hasn't run.
  licenseError: string | null;
  // The Region the user picked (persisted; null = the community pool default).
  preferredRegion: string | null;
  // Player saves + stored snapshots (Save backups view).
  savesInfo: SavesInfo | null;
  saveBackups: SaveBackupInfo[];
  savesBusy: boolean;
  // Settings
  asiTarget: string; // ".", "scripts", "plugins", "update"
  // Conflicts & build
  conflictGraph: ConflictGraph | null;
  resolutions: Record<string, Resolution>;
  buildResult: BuildResult | null;
  /**
   * What mercs.ink's community incompatibility list said about the last build's Shipments: the
   * list it was checked against and the unconfirmed reports that apply. Cleared when a build
   * starts, so a banner never outlives the build it describes.
   */
  incompatibilityCheck: IncompatibilityCheck | null;
  /** Snapshots of every vz-patch.wad a deploy has displaced — the undo list. */
  wadBackups: WadBackup[];
  /**
   * The patch WAD deployed right now, or null when none is.
   *
   * Read back from disk on start rather than persisted here: the ledger is written by the
   * deploy, so it is already durable, and mirroring it into localStorage would give two answers
   * that can disagree. Null is the honest state for an ASI-only setup that has never built a
   * WAD, not a "not loaded yet" placeholder.
   */
  deployedWad: DeployedWadRecord | null;
  /**
   * Signature of the load order that produced the currently-deployed WAD (persisted).
   * Compared against {@link loadOrderSignature} to decide whether the game is up to date.
   * `null` means "nothing modkit deployed is on record" — every staged entry then reads as
   * pending, which is the honest default for a fresh or restored install.
   */
  deployedSignature: string | null;
  /** Progress of the guided Build · Validate · Deploy action, or null when idle. */
  applyStatus: ApplyStatus | null;
  /** A build ({@link assemble}) is running, so the lines qm prints belong to it. */
  assembling: boolean;
  /** The latest non-blank line qm printed during the running build, or null. */
  qmLine: string | null;
  /** Wearable models verified present in THIS install. */
  wardrobeModels: WardrobeModel[];
  /** Outfits the user has queued for the next build. */
  wardrobe: WardrobeOutfit[];
  /** Imported community patch WADs, in load order (later wins). */
  prebuilt: PrebuiltWad[];
  /** Workshop Shipments (qm source projects) staged for the next build, in load order. */
  shipments: ShipmentRef[];
  /**
   * Ids of the Shipment rows whose folders are missing on disk, as of the last
   * {@link refreshMissingShipments}. qm refuses every preflight while one is listed, so each must
   * be reinstalled or removed before anything builds.
   */
  missingShipmentIds: string[];
  /**
   * Placements whose displaced file's `.bak` is gone, as of the last {@link refreshLostBackups}.
   * Deploy and uninstall refuse while one is listed, until {@link forgetLostBackups}.
   */
  lostBackups: LostBackup[];
  /** The `signature_guard` mismatches the last deploy reported. */
  guardWarnings: GuardWarning[];
  /**
   * A Shipment removal waiting for the player's confirmation: the full chain it takes.
   * Nothing is removed until {@link confirmShipmentRemoval}; cancelling removes nothing.
   */
  pendingShipmentRemoval: ShipmentRemovalPlan | null;
  /** Unmet Shipment requirements and what mercs.ink can supply, waiting for the player. */
  pendingDependencies: DependencyPlan | null;
  /**
   * Saved Shipment rows the backend refused on restore (a library saved before dependency
   * tracking, or rows it cannot read). `saved` is the stored value, kept verbatim and written
   * back unchanged; every Shipment write is refused until {@link discardRefusedShipments}.
   */
  refusedShipments: { message: string; count: number; saved: unknown } | null;
  /** Texture replacements queued for the next build. */
  textures: TextureSwap[];
  /** Every nameable texture in this install (browsable). Not persisted — cheap to rebuild. */
  textureCatalog: TextureEntry[];
  validation: ValidationResult | null;
  busy: boolean;
  error: string | null;
}

export const useProjectStore = defineStore("project", {
  state: (): ProjectState => ({
    gamePath: null,
    gameInfo: null,
    gameRunning: false,
    runtimeInfo: null,
    runtimeSettings: null,
    wineStatus: null,
    runtimeErrors: [],
    mods: [],
    asiMods: [],
    enabled: {},
    catalog: [],
    catalogSource: null,
    customSources: [],
    modkitUpdate: null,
    updateInstalling: false,
    updateProgress: null,
    managed: [],
    componentUpdates: {},
    toolset: null,
    toolsetProgress: null,
    runningTools: [],
    vcRedist: null,
    region: null,
    license: null,
    licenseError: null,
    preferredRegion: null,
    savesInfo: null,
    saveBackups: [],
    savesBusy: false,
    asiTarget: "scripts",
    conflictGraph: null,
    resolutions: {},
    buildResult: null,
    incompatibilityCheck: null,
    wadBackups: [],
    deployedWad: null,
    deployedSignature: null,
    applyStatus: null,
    assembling: false,
    qmLine: null,
    registryMods: [],
    registryStale: false,
    registryWarning: null,
    pendingMarketLink: null,
    wardrobeModels: [],
    wardrobe: [],
    prebuilt: [],
    shipments: [],
    missingShipmentIds: [],
    lostBackups: [],
    guardWarnings: [],
    pendingShipmentRemoval: null,
    pendingDependencies: null,
    refusedShipments: null,
    textures: [],
    textureCatalog: [],
    validation: null,
    busy: false,
    error: null,
  }),

  getters: {
    modById: (state) => (id: string) => state.mods.find((m) => m.id === id),
    isEnabled: (state) => (id: string) => state.enabled[id] !== false,
    enabledMods(state): LoadedMod[] {
      return state.mods.filter((m) => state.enabled[m.id] !== false);
    },
    activeAssetCount(): number {
      return this.enabledMods.reduce((n, m) => n + m.assets.length, 0);
    },
    conflictCount: (state) => state.conflictGraph?.conflicts.length ?? 0,
    unresolvedCount(state): number {
      const conflicts = state.conflictGraph?.conflicts ?? [];
      return conflicts.filter((c) => !state.resolutions[String(c.asset_hash)])
        .length;
    },
    /** Host is missing the 32-bit VC++ 2008 runtime the game needs to launch. */
    vcRedistMissing(state): boolean {
      const v = state.vcRedist;
      return !!v && v.applicable && !v.installed;
    },
    /** Region applies here but isn't the selected value — matchmaking is segregated. */
    regionNeedsNormalize(state): boolean {
      const r = state.region;
      return !!r && r.applicable && !r.normalized;
    },
    /** Ledger row for one managed component. */
    managedComponent(state) {
      return (key: string): ComponentStatus | undefined =>
        state.managed.find((c) => c.key === key);
    },

    /**
     * Release tag of the installed pmc_bb build, or null when modkit did not
     * install it. Read from the backend ledger rather than browser storage, so it
     * survives a cleared profile and describes what is actually on disk.
     */
    pmcBbVersion(): string | null {
      return this.managedComponent("pmc_bb")?.installedTag ?? null;
    },

    /**
     * Which of the six pmc_bb builds is installed, e.g. `pmc_bb_asi_log.dll`.
     * Every one of them installs as `pmc_bb.dll`, so the filename cannot say.
     */
    pmcBbAsset(): string | null {
      return this.managedComponent("pmc_bb")?.installedAsset ?? null;
    },

    /** The installed pmc_bb is still there but no longer the bytes modkit wrote. */
    pmcBbModified(): boolean {
      return this.managedComponent("pmc_bb")?.modified ?? false;
    },

    dxwrapperVersion(): string | null {
      return this.managedComponent("dxwrapper")?.installedTag ?? null;
    },

    /** An exe cracked by apply_crack (imports pmc_bb.dll), if the folder has one. */
    crackedBuild(state): ExeIdentity | null {
      return state.gameInfo?.exes.find((e) => e.kind === "cracked_importing_pmc_bb") ?? null;
    },
    /**
     * A legitimately licensed copy (SecuROM activation present). Setup steers
     * such installs to the dxwrapper path and never touches the exe.
     */
    isLicensed(state): boolean {
      return state.license?.applicable === true && state.license.licensed;
    },

    /**
     * How the launched exe gets mods, from its identity:
     *   - self_loading: it imports pmc_bb.dll; just install pmc_bb;
     *   - dxwrapper:    it doesn't; dxwrapper loads pmc_bb (cruise-cracked,
     *                   DRM-free, or a stock exe with an activation/dxwrapper);
     *   - crack:        stock SecuROM with no activation; crack it.
     */
    setupPath(state): "self_loading" | "dxwrapper" | "crack" {
      const kind = state.gameInfo?.launch?.exe.kind;
      if (kind === "cracked_importing_pmc_bb") return "self_loading";
      if (kind === "cracked_importing_other" || kind === "drm_free") return "dxwrapper";
      if (state.gameInfo?.has_dxwrapper || this.isLicensed) return "dxwrapper";
      return "crack";
    },

    dxwrapperReady(state): boolean {
      return !!state.gameInfo?.has_dxwrapper && !!state.gameInfo?.has_pmc_bb;
    },

    /** Set up for modding: the launch plan reports no problems. */
    gameFullySetUp(state): boolean {
      const plan = state.gameInfo?.launch;
      return !!plan && plan.problems.length === 0 && this.setupPath !== "crack";
    },
    /** Filenames of ASI plugins currently present in the game install. */
    deployedAsiNames(state): Set<string> {
      return new Set((state.gameInfo?.deployed_asi ?? []).map((a) => a.name));
    },
    /** The catalog mod offering a newer version than the installed `mod`, if any. */
    asiUpdate(state) {
      return (mod: AsiMod): CatalogMod | undefined => {
        const cat = findCatalogForLib(state.catalog, mod);
        if (cat && cat.version && mod.version && semverGt(cat.version, mod.version)) {
          return cat;
        }
        return undefined;
      };
    },
    /** WAD-asset mods that declare a dependency on the mod named `name`. */
    dependentsOf(state) {
      return (name: string): LoadedMod[] =>
        state.mods.filter((m) =>
          m.manifest.dependencies.some(
            (d) => d.split("@")[0].trim() === name
          )
        );
    },
    /** Whether a deployed plugin filename is already managed in the Library. */
    isAsiManaged(state) {
      return (name: string): boolean =>
        state.asiMods.some((m) =>
          m.asiFiles.some((f) => (f.split(/[\\/]/).pop() ?? f) === name)
        );
    },
    /** The Library mod backing a catalog mod — by captured origin, else by `.asi` filename. */
    catalogLibMod(state) {
      return (item: CatalogMod): AsiMod | undefined => libEntryFor(state.asiMods, item);
    },
    /**
     * The newer version string when this catalog mod offers a release newer
     * than the Library copy the user already downloaded, else null. Drives the
     * "update available" badge + Update button in the Browse view.
     */
    catalogUpdate(state) {
      return (item: CatalogMod): string | null => {
        const lib = libEntryFor(state.asiMods, item);
        if (
          lib &&
          item.version &&
          lib.version &&
          semverGt(item.version, lib.version)
        ) {
          return item.version;
        }
        return null;
      };
    },
    /**
     * Lifecycle state of a catalog mod, reconciled against the game folder:
     *   "deployed"   — its .asi(s) are present in the game install
     *   "enabled"    — downloaded to the Library and enabled (not yet deployed)
     *   "downloaded" — in the Library but disabled
     *   "none"       — not downloaded
     */
    /**
     * Returns the enabled catalog mod that hard-blocks `item` due to a declared
     * incompatibility (bidirectional: A blocks B if A lists B or B lists A).
     * Returns undefined if no conflict.
     */
    catalogModBlockedBy(state) {
      return (item: CatalogMod): CatalogMod | undefined => {
        const itemKey = catalogRef(item);
        return state.catalog.find((other) => {
          if (other.repository === item.repository && other.slug === item.slug) return false;
          const crossRef =
            item.incompatible.includes(catalogRef(other)) ||
            other.incompatible.includes(itemKey);
          if (!crossRef) return false;
          // Only blocks if the other mod is currently enabled in the library.
          const lib = libEntryFor(state.asiMods, other);
          return !!lib && state.enabled[lib.id] !== false;
        });
      };
    },

    catalogModState(state) {
      return (item: CatalogMod): "none" | "downloaded" | "enabled" | "deployed" => {
        const asis = catalogAsiNames(item);
        if (asis.length === 0) return "none";
        const deployed = new Set(
          (state.gameInfo?.deployed_asi ?? []).map((a) => a.name)
        );
        if (asis.every((a) => deployed.has(a))) return "deployed";
        const lib = libEntryFor(state.asiMods, item);
        if (lib) return state.enabled[lib.id] !== false ? "enabled" : "downloaded";
        return "none";
      };
    },

    /**
     * The staged Shipment installed from this registry mod, if any.
     *
     * Matched on the captured origin id — the registry's own opaque identifier — and never on
     * the slug, which every fork of a mod shares and which would therefore report a fork as
     * already installed. The slug is only consulted for rows whose origin has no id, which is
     * what a deployment older than the identifier produces; there it is the best available
     * evidence rather than a shortcut.
     */
    registryInstalled(state) {
      return (item: RegistryMod): ShipmentRef | undefined =>
        state.shipments.find((s) => {
          if (s.origin?.source !== "registry") return false;
          if (item.id && s.origin.id) return s.origin.id === item.id;
          return !s.origin.id && s.slug === item.slug;
        });
    },

    /**
     * The newer version string when the registry offers a release newer than the installed
     * Shipment, else null. Compared inside one namespace: both sides are the manifest's
     * `shipment.version`, so this never puts a release tag next to a manifest version.
     */
    registryUpdate(): (item: RegistryMod) => string | null {
      return (item: RegistryMod): string | null => {
        const installed = this.registryInstalled(item);
        const latest = item.latest_version ?? item.latest_release?.version ?? null;
        if (!installed || !latest || !installed.version) return null;
        return semverGt(latest, installed.version) ? latest : null;
      };
    },

    /**
     * A stable string identifying exactly what the current load order would build: enabled mods
     * (in order) + staged Shipments + imported WADs + wardrobe + textures + conflict resolutions.
     *
     * It is deliberately built from the same inputs as {@link buildOptions}, so comparing it to
     * {@link deployedSignature} answers "does the deployed WAD still match what I have staged?"
     * without rebuilding. Order matters — the load order decides overrides — so the arrays are
     * joined in place rather than sorted.
     */
    loadOrderSignature(state): string {
      const mods = this.enabledMods
        .map((m) => `${m.id}@${m.manifest.version ?? ""}`)
        .join(",");
      const ships = state.shipments
        // `stagedRev` (set on each install) is appended only when present, so a Shipment staged
        // before this existed keeps its old signature and a deployed setup isn't dirtied on upgrade.
        .map((s) => `${s.id}@${s.version ?? ""}${s.stagedRev ? `@r${s.stagedRev}` : ""}`)
        .join(",");
      const pre = state.prebuilt.map((p) => p.id).join(",");
      const ward = state.wardrobe.map((o) => `${o.hero}/${o.model}`).join(",");
      const tex = state.textures.map((t) => `${t.name}=${t.image_path}`).join(",");
      const res = JSON.stringify(state.resolutions);
      return `m[${mods}]s[${ships}]p[${pre}]w[${ward}]t[${tex}]r${res}`;
    },

    /**
     * Whether the game reflects the current load order, plus how many entries are staged.
     *
     * `stale` is the signal the whole redesign turns on: it drives the game-bar "changes staged
     * / up to date" strip and whether Play becomes "Apply & Play". With nothing staged there is
     * nothing to apply; with nothing deployed, everything staged is pending; otherwise it is a
     * plain signature comparison.
     */
    pending(state): { count: number; stale: boolean } {
      const count =
        this.enabledMods.length +
        state.shipments.length +
        state.prebuilt.length +
        state.wardrobe.length +
        state.textures.length;
      if (count === 0) return { count: 0, stale: false };
      if (!state.deployedWad) return { count, stale: true };
      return { count, stale: this.loadOrderSignature !== state.deployedSignature };
    },
  },

  actions: {
    /** Restore remembered settings + the saved library on app start. */
    async init() {
      this.asiTarget = localStorage.getItem(ASI_TARGET_KEY) ?? "scripts";
      this.preferredRegion = localStorage.getItem(REGION_KEY);
      this.deployedSignature = localStorage.getItem(DEPLOYED_SIG_KEY);
      // Component versions used to be restored from localStorage here. They live
      // in the backend ledger now, which is read fresh rather than remembered —
      // see `refreshManaged`.

      // Restore the library (WAD mods, ASI plugins, enable flags, wardrobe picks).
      try {
        const raw = localStorage.getItem(LIBRARY_KEY);
        if (raw) {
          const lib = JSON.parse(raw);
          this.mods = lib.mods ?? [];
          this.asiMods = lib.asiMods ?? [];
          this.enabled = lib.enabled ?? {};
          this.wardrobe = lib.wardrobe ?? [];
          this.prebuilt = lib.prebuilt ?? [];
          this.textures = lib.textures ?? [];
          // The Shipment rows are checked by the backend (`restore_saved_shipments`). Rows saved
          // before dependency tracking, or rows that cannot be read, are NOT loaded and NOT
          // overwritten: they are kept verbatim in `refusedShipments`, persisted as they were,
          // until the player explicitly discards them.
          const savedShipments: unknown = lib.shipments ?? null;
          try {
            const restored = await invoke<SavedShipments>("restore_saved_shipments", {
              saved: savedShipments,
            });
            if (restored.state === "loaded") {
              this.shipments = restored.rows;
              await this.refreshMissingShipments();
            } else {
              this.refusedShipments = {
                message: restored.message,
                count: restored.count,
                saved: savedShipments,
              };
            }
          } catch (e) {
            this.refusedShipments = {
              message: String(e),
              count: Array.isArray(savedShipments) ? savedShipments.length : 0,
              saved: savedShipments,
            };
          }
        }
      } catch {
        /* ignore corrupt cache */
      }

      // Persist the library slice whenever it changes.
      this.$subscribe((_mutation, state) => {
        localStorage.setItem(
          LIBRARY_KEY,
          JSON.stringify({
            mods: state.mods,
            asiMods: state.asiMods,
            enabled: state.enabled,
            wardrobe: state.wardrobe,
            prebuilt: state.prebuilt,
            // While the saved rows are refused, they are written back exactly as they were
            // saved: nothing the store does can overwrite them until the player discards them.
            shipments: state.refusedShipments ? state.refusedShipments.saved : state.shipments,
            textures: state.textures,
          })
        );
      });

      await this.loadCustomSources().catch(() => {});
      // What is deployed outlives the process, which is exactly why it is on disk and not in
      // the slice above. A read failure is surfaced rather than dropped: leaving `deployedWad`
      // null would be indistinguishable from "no patch is deployed", and those are opposite
      // answers to the only question this record exists to settle.
      await this.loadDeployedWad().catch((e) => {
        this.error = String(e);
      });

      const saved = localStorage.getItem(GAME_PATH_KEY);
      if (saved) {
        this.gamePath = saved;
        await this.refreshGame().catch(() => {});
      }
      if (this.mods.length) await this.refreshConflicts().catch(() => {});
    },

    setAsiTarget(target: string) {
      this.asiTarget = target;
      localStorage.setItem(ASI_TARGET_KEY, target);
    },

    async loadCustomSources() {
      this.customSources = await invoke<RepoSource[]>("get_custom_sources");
    },

    async addCustomSource(url: string) {
      const trimmed = url.trim().replace(/\.git$/, "").replace(/\/$/, "");
      // Parse https://github.com/owner/repo/tree/branch-name
      const treeMatch = trimmed.match(/^(https?:\/\/github\.com\/[^/]+\/[^/]+)\/tree\/(.+)$/);
      const repo = treeMatch ? treeMatch[1] : trimmed;
      const branch = treeMatch ? treeMatch[2] : undefined;
      const name = repo.split("/").slice(-2).join("/");
      const source: RepoSource = { name, description: "", repository: repo, ...(branch ? { branch } : {}) };
      const updated = [...this.customSources, source];
      await invoke("save_custom_sources", { sources: updated });
      this.customSources = updated;
    },

    async removeCustomSource(repository: string) {
      const norm = (u: string) =>
        u.trim().replace(/\.git$/, "").replace(/\/$/, "").toLowerCase();
      const updated = this.customSources.filter(
        (s) => norm(s.repository) !== norm(repository)
      );
      await invoke("save_custom_sources", { sources: updated });
      this.customSources = updated;
    },

    async fetchCatalog() {
      this.busy = true;
      this.error = null;
      try {
        const cat = await invoke<Catalog>("fetch_catalog");
        this.catalog = cat.mods;
        this.catalogSource = cat.source;
      } catch (e) {
        this.error = String(e);
      } finally {
        this.busy = false;
      }
    },

    /**
     * Pull the mercs.ink registry. Safe on every launch — the read API is generously
     * rate-limited and the Rust client revalidates with an ETag, so the steady state is a 304.
     *
     * A failure here is **not** an error banner and does not touch `this.error`. When
     * mercs.ink cannot be reached the client answers from its own cache and flags the result
     * stale; the catalogue stays usable and installing from it stays allowed, which is what
     * the API's recommended flow asks for. Only an unreachable registry with nothing cached
     * produces a message, and even then it is scoped to this list rather than to the app.
     */
    async fetchRegistry() {
      this.busy = true;
      try {
        const feed = await invoke<RegistryFeed>("fetch_mercsink_registry");
        this.registryMods = feed.mods;
        this.registryStale = feed.stale;
        this.registryWarning = feed.warning;
      } catch (e) {
        // Keep whatever is already listed. A registry that failed to refresh is not a reason
        // to blank a list the user is looking at.
        this.registryStale = true;
        this.registryWarning = String(e);
      } finally {
        this.busy = false;
      }
    },

    /**
     * Install a Shipment from mercs.ink and stage it in the load order.
     *
     * The load-order entry this produces is the only one in the app that carries a `registry`
     * origin: the Rust side copies mercs.ink's precomposed identifier onto it at install time,
     * which is the one moment it is knowable. A Shipment staged from a folder can report its
     * slug and nothing more, because every fork of a mod declares the same slug and the folder
     * cannot say which repository it came from.
     *
     * `version` picks a release; omit it for the latest.
     */
    async installFromRegistry(
      slug: string,
      version?: string,
    ): Promise<MercsInkInstall> {
      this.assertShipmentsWritable();
      this.busy = true;
      this.error = null;
      try {
        // The resolver reads the installed rows' requirements through `qm preflight`, so it
        // needs the library and the game folder.
        const res = await invoke<MercsInkInstall>("install_mercsink_shipment", {
          slug,
          version: version ?? null,
          installed: this.shipments,
          gamePath: this.gamePath ?? "",
        });
        // Dependencies first, then the Shipment itself. The root carries
        // `install_reason: "user"`, which promotes a row that was a dependency.
        this.mergeShipmentRows([...res.dependencies.map((d) => d.shipment), res.shipment]);
        return res;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /**
     * Download a catalog mod into the local Library — stages its release
     * asset(s) but leaves it DISABLED. Enabling and deploying are separate steps.
     */
    async downloadFromCatalog(item: CatalogMod): Promise<InstallResult> {
      this.busy = true;
      this.error = null;
      try {
        const res = await invoke<InstallResult>("install_catalog_mod", {
          item,
        });
        const origin = catalogOrigin(item, res.version);
        if (res.kind === "wad") {
          await this.loadModFromDir(res.mod_root, origin);
        } else {
          const id = slugify(`${item.repo_name}-${item.slug}`);
          if (!this.asiMods.some((m) => m.id === id)) {
            this.asiMods.push({
              id,
              name: item.name,
              description: item.description,
              // Author-declared version (repository.json) so update checks compare
              // like-for-like; fall back to the release tag.
              version: item.version ?? res.version,
              modRoot: res.mod_root,
              asiFiles: res.asi_files,
              origin,
            });
            // Downloaded != enabled. The user enables it explicitly.
            this.enabled[id] = false;
          }
        }
        return res;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /** Import local `.asi` plugin file(s) as a staged ASI mod. */
    async importLocalAsi(paths: string[]) {
      if (paths.length === 0) return;
      this.busy = true;
      this.error = null;
      try {
        const res = await invoke<InstallResult>("import_local_asi", {
          paths,
          name: null,
        });
        const base = paths[0].split(/[\\/]/).pop() ?? "plugin";
        const stem = base.replace(/\.asi$/i, "");
        const id = slugify(stem);
        if (!this.asiMods.some((m) => m.id === id)) {
          this.asiMods.push({
            id,
            name: stem,
            description: "Imported locally",
            version: res.version,
            modRoot: res.mod_root,
            asiFiles: res.asi_files,
            // A file the user picked and named. `res.version` is the literal string "local",
            // not a version anyone can compare, so the origin carries none.
            origin: { source: "imported", id: null, version: null },
          });
          this.enabled[id] = true;
        }
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    removeAsiMod(id: string) {
      this.asiMods = this.asiMods.filter((m) => m.id !== id);
      delete this.enabled[id];
    },

    /** Adopt an already-deployed .asi into the managed Library. */
    async adoptDeployedAsi(info: DeployedAsi) {
      await this.importLocalAsi([info.abs_path]);
    },

    isAsiDeployed(mod: AsiMod): boolean {
      const deployed = this.deployedAsiNames;
      return (
        mod.asiFiles.length > 0 &&
        mod.asiFiles.every((f) => deployed.has(f.split("/").pop() ?? f))
      );
    },

    async deployAsiMod(mod: AsiMod): Promise<DeployResult> {
      if (!this.gameInfo) throw new Error("Set the game folder first");
      this.busy = true;
      this.error = null;
      try {
        const result = await invoke<DeployResult>("deploy_asi", {
          args: {
            mod_root: mod.modRoot,
            asi_files: mod.asiFiles,
            game_root: this.gameInfo.root,
            target: this.asiTarget,
          },
        });
        await this.refreshGame().catch(() => {});
        return result;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /** Absolute paths of a mod's plugins currently present in the game folder. */
    deployedPathsForMod(mod: AsiMod): string[] {
      const wanted = new Set(mod.asiFiles.map((f) => f.split(/[\\/]/).pop() ?? f));
      return (this.gameInfo?.deployed_asi ?? [])
        .filter((d) => wanted.has(d.name))
        .map((d) => d.abs_path);
    },

    /** Move files out of the game folder (default: to the recoverable trash). */
    async trashPaths(paths: string[], permanent = false): Promise<TrashResult> {
      const res = await invoke<TrashResult>("trash_paths", { paths, permanent });
      await this.refreshGame().catch(() => {});
      return res;
    },

    /** How much Modkit's trash holds. */
    async trashUsage(): Promise<TrashUsage> {
      return await invoke<TrashUsage>("trash_usage");
    },

    /** Permanently delete everything in Modkit's trash. */
    async emptyTrash(): Promise<EmptyTrashResult> {
      this.busy = true;
      try {
        return await invoke<EmptyTrashResult>("empty_trash");
      } finally {
        this.busy = false;
      }
    },

    /** Force-remove a single detected deployed plugin from the game folder. */
    async trashDeployedAsi(info: DeployedAsi, permanent = false) {
      this.error = null;
      try {
        await this.trashPaths([info.abs_path], permanent);
      } catch (e) {
        this.error = String(e);
        throw e;
      }
    },

    /** Undeploy a library mod: remove its plugin(s) from the game folder (trash),
     *  leaving the Library entry intact. */
    async undeployAsiMod(mod: AsiMod, permanent = false) {
      const paths = this.deployedPathsForMod(mod);
      if (paths.length === 0) return;
      this.error = null;
      try {
        await this.trashPaths(paths, permanent);
      } catch (e) {
        this.error = String(e);
        throw e;
      }
    },

    /** Undeploy (trash) and then forget a library mod entirely. */
    async forceRemoveAsiMod(mod: AsiMod, permanent = false) {
      await this.undeployAsiMod(mod, permanent).catch(() => {});
      this.removeAsiMod(mod.id);
    },

    /** Re-download a library mod from its catalog source, preserving enabled
     *  state and re-deploying if it was deployed. */
    async updateAsiMod(mod: AsiMod): Promise<void> {
      const cat = findCatalogForLib(this.catalog, mod);
      if (!cat) {
        this.error = `No catalog source found for ${mod.name}`;
        return;
      }
      this.busy = true;
      this.error = null;
      const wasDeployed = this.isAsiDeployed(mod);
      try {
        const res = await invoke<InstallResult>("install_catalog_mod", {
          item: cat,
        });
        const lib = this.asiMods.find((m) => m.id === mod.id);
        if (lib) {
          lib.version = cat.version ?? res.version;
          lib.modRoot = res.mod_root;
          lib.asiFiles = res.asi_files;
          if (cat.description) lib.description = cat.description;
          if (wasDeployed) await this.deployAsiMod(lib);
        }
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /**
     * Check for a newer modkit release. Prefers the Tauri updater (signed
     * manifest, in-place install); falls back to the GitHub release lookup for
     * install forms the updater can't replace (portable exe, flatpak)
     * or when no update manifest is published yet.
     */
    async checkModkitUpdate() {
      let current = "";
      try {
        current = await getVersion();
        // Show the real version immediately, even if the release lookup fails.
        this.modkitUpdate = {
          current,
          latest: current,
          url: `${MODKIT_REPO}/releases`,
          available: false,
          canInstall: false,
        };
      } catch {
        /* version unavailable (non-Tauri context) */
      }
      try {
        if (await invoke<boolean>("updater_supported")) {
          const upd = await checkUpdate();
          if (upd) {
            pendingUpdate = upd;
            this.modkitUpdate = {
              current,
              latest: upd.version,
              url: `${MODKIT_REPO}/releases`,
              available: true,
              canInstall: true,
            };
            return;
          }
          // Updater reachable and reports up to date — trust it.
          return;
        }
      } catch {
        /* no manifest yet / offline / dev build — fall back to the API check */
      }
      try {
        const rel = await invoke<ReleaseInfo>("latest_release", {
          repo: MODKIT_REPO,
        });
        this.modkitUpdate = {
          current,
          latest: rel.tag,
          url: rel.url,
          // Gated on the release having finished uploading. A tag is published
          // the moment CI creates it and the installers land afterwards, so
          // without this the header announces a build for the minutes before it
          // can be downloaded — and points at an empty release page.
          available:
            !!current && semverGt(rel.tag, current) && rel.assets_ready,
          canInstall: false,
        };
      } catch {
        /* offline or no releases yet — keep the current-version-only state */
      }
    },

    /**
     * Download and install the update found by {@link checkModkitUpdate},
     * then relaunch into the new version. Only valid when
     * `modkitUpdate.canInstall` is true.
     */
    async installModkitUpdate() {
      if (!pendingUpdate || this.updateInstalling) return;
      this.updateInstalling = true;
      this.updateProgress = null;
      this.error = null;
      let total = 0;
      let received = 0;
      try {
        await pendingUpdate.downloadAndInstall((ev) => {
          if (ev.event === "Started") {
            total = ev.data.contentLength ?? 0;
            this.updateProgress = total ? 0 : null;
          } else if (ev.event === "Progress") {
            received += ev.data.chunkLength;
            if (total) {
              this.updateProgress = Math.min(
                100,
                Math.round((received / total) * 100)
              );
            }
          } else if (ev.event === "Finished") {
            this.updateProgress = 100;
          }
        });
        await relaunch();
      } catch (e) {
        this.error = `Update failed: ${e}`;
        this.updateInstalling = false;
        this.updateProgress = null;
      }
    },

    /**
     * Read what modkit has installed, and (with `checkRemote`) whether anything
     * newer has been published.
     *
     * One backend call for every managed component, replacing three sequential
     * `latest_release` lookups compared against `localStorage` strings. The
     * version comparison lives in Rust now, so the Workshop Tools page and these
     * chips can no longer disagree about whether an update exists — they did,
     * because the toolset compared tags with `!=` while this compared with semver.
     *
     * Best-effort: an offline lookup still reports what is installed, so every
     * page renders either way.
     */
    async refreshManaged(checkRemote = true) {
      try {
        this.managed = await invoke<ComponentStatus[]>("managed_status", {
          checkRemote,
        });
      } catch {
        /* ledger unreadable — leave any prior status in place */
        return;
      }
      // Project onto the shape the existing views read.
      for (const c of this.managed) {
        this.componentUpdates[c.key] = {
          name: c.label,
          current: c.installedTag,
          latest: c.latestTag ?? "",
          url: c.url ?? `https://github.com/${c.repo}/releases`,
          available: c.updateAvailable,
        };
      }
    },

    /** @deprecated Use {@link refreshManaged}; kept so existing callers still work. */
    async checkComponentUpdates() {
      await this.refreshManaged(true);
    },

    /**
     * Refresh the Workshop toolset status. `checkRemote` also asks GitHub for
     * the latest release tag; skip it for a cheap local-only refresh.
     *
     * Best-effort like the other update checks — an offline lookup still returns
     * what is installed, so the page renders either way.
     */
    async refreshToolset(checkRemote = true) {
      try {
        this.toolset = await invoke<ToolsetStatus>("toolset_status", {
          checkRemote,
        });
      } catch {
        /* toolset dir unreadable — leave any prior status in place */
      }
    },

    /**
     * Install the named tools at the latest release, bringing everything already
     * installed up to that same release with them. Pass nothing to just update.
     *
     * The union is enforced in Rust: the toolset ships as one release, so modkit
     * never leaves a mix of tags on disk.
     */
    async installTools(names: string[] = []) {
      if (this.toolsetProgress) return;
      this.error = null;
      this.toolsetProgress = { tool: "", label: "", done: 0, total: 0 };
      try {
        this.toolset = await invoke<ToolsetStatus>("install_tools", { names });
      } catch (e) {
        this.error = `Toolset install failed: ${e}`;
      } finally {
        this.toolsetProgress = null;
      }
    },

    /**
     * Open the platform's default terminal (PowerShell on Windows, Terminal on
     * macOS, the desktop's emulator on Linux) in the user's home folder, with
     * the installed CLI tools on PATH.
     */
    async openToolShell() {
      this.error = null;
      try {
        await invoke("open_tool_shell");
      } catch (e) {
        this.error = String(e);
      }
    },

    /**
     * Launch one of the windowed tools (Workshop, native game), handing it the
     * game install modkit already detected so the user is not asked for a path
     * modkit knows.
     */
    async launchTool(name: string) {
      this.error = null;
      try {
        // The Tools page can be the first thing opened in a session, so the
        // saves listing may not have been fetched yet. Without this the game
        // falls back to its own default and misses a custom saves folder.
        if (!this.savesInfo) await this.refreshSaves().catch(() => {});
        await invoke("launch_tool", {
          name,
          gameDir: this.gamePath,
          savesDir: this.savesInfo?.dir ?? null,
        });
        // Reflect it immediately rather than waiting up to a poll interval for
        // the button to catch up.
        if (!this.runningTools.includes(name)) this.runningTools.push(name);
      } catch (e) {
        this.error = String(e);
      }
    },

    /** Stop a tool modkit started. */
    async stopTool(name: string) {
      this.error = null;
      try {
        await invoke("stop_tool", { name });
        this.runningTools = this.runningTools.filter((n) => n !== name);
      } catch (e) {
        this.error = String(e);
      }
    },

    /**
     * Refresh which tools are running, mirroring `refreshRunning` for the game.
     * Crashes come back here too — a tool that dies on startup would otherwise
     * just flip its button back to "Open" with no explanation.
     */
    async pollTools() {
      try {
        const res = await invoke<ToolsRunning>("poll_tools");
        this.runningTools = res.running;
        if (res.failures.length) {
          this.error = res.failures
            .map((f) => `${f.label} ${f.message}`)
            .join("\n\n");
        }
      } catch {
        /* backend not reachable — leave the last known state alone */
      }
    },

    /** Remove one installed tool (the engine-backed apps are the large ones). */
    async uninstallTool(name: string) {
      this.error = null;
      try {
        this.toolset = await invoke<ToolsetStatus>("uninstall_tool", { name });
      } catch (e) {
        this.error = String(e);
      }
    },

    /** Refresh the live saves listing and the stored snapshot list. */
    async refreshSaves() {
      this.savesInfo = await invoke<SavesInfo>("list_saves", { prefix: null });
      this.saveBackups = await invoke<SaveBackupInfo[]>("list_save_backups");
    },

    /** Set (or clear, with null) where modkit looks for the SaveGames folder. */
    async setSavesDir(dir: string | null) {
      this.error = null;
      try {
        await invoke("set_saves_dir", { dir });
        await this.refreshSaves();
      } catch (e) {
        this.error = String(e);
        throw e;
      }
    },

    /** Snapshot the current saves now. Returns what happened (may be a skip). */
    async backupSavesNow(): Promise<BackupResult> {
      this.savesBusy = true;
      this.error = null;
      try {
        const res = await invoke<BackupResult>("backup_saves", {
          prefix: null,
          reason: "manual",
        });
        await this.refreshSaves();
        return res;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.savesBusy = false;
      }
    },

    /**
     * Copy a snapshot's saves back over the live SaveGames folder. The backend
     * snapshots the current state first, so a restore is always undoable.
     */
    async restoreSaveBackup(id: string): Promise<RestoreResult> {
      this.savesBusy = true;
      this.error = null;
      try {
        const res = await invoke<RestoreResult>("restore_save_backup", {
          id,
          prefix: null,
        });
        await this.refreshSaves();
        return res;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.savesBusy = false;
      }
    },

    /** Permanently delete one stored snapshot. */
    async deleteSaveBackup(id: string) {
      this.savesBusy = true;
      this.error = null;
      try {
        await invoke("delete_save_backup", { id });
        await this.refreshSaves();
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.savesBusy = false;
      }
    },

    async setGameFolder(path: string) {
      this.gamePath = path;
      localStorage.setItem(GAME_PATH_KEY, path);
      await this.refreshGame();
    },


    async refreshGame() {
      if (!this.gamePath) return;
      this.error = null;
      try {
        this.gameInfo = await invoke<GameInfo>("detect_game", {
          path: this.gamePath,
        });
      } catch (e) {
        this.gameInfo = null;
        this.error = String(e);
        throw e;
      }
      // Probe the host runtime + matchmaking region + license alongside
      // detection (non-fatal if any fails).
      void this.checkVcRedist();
      void this.checkRegion();
      void this.checkLicense();
    },

    /** Detect a SecuROM activation so Setup can offer the dxwrapper path. */
    async checkLicense() {
      try {
        this.license = await invoke<LicenseStatus>("detect_license");
        this.licenseError = null;
      } catch (e) {
        // A failed check confirms nothing: drop any prior result and keep the
        // reason for Setup to show.
        this.license = null;
        this.licenseError = String(e);
      }
    },

    /** Check whether the host has the 32-bit VC++ 2008 runtime the game needs. */
    async checkVcRedist() {
      try {
        this.vcRedist = await invoke<VcRedistStatus>("check_vcredist");
      } catch {
        /* leave any prior result in place */
      }
    },

    /** Download & run the Microsoft-signed VC++ 2008 redistributable. */
    async installVcRedist(): Promise<InstallVcRedistResult> {
      this.busy = true;
      this.error = null;
      try {
        const res = await invoke<InstallVcRedistResult>("install_vcredist");
        await this.checkVcRedist();
        return res;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /** Read the matchmaking-relevant EA Games registry key for this install. */
    async checkRegion() {
      if (!this.gameInfo) return;
      try {
        this.region = await invoke<RegionStatus>("read_region", {
          gameRoot: this.gameInfo.root,
          preferredRegion: this.preferredRegion,
        });
      } catch {
        /* leave any prior result in place */
      }
    },

    /**
     * Remember which region's matchmaking pool the user wants (persisted) and
     * re-judge the registry against it. Doesn't write the registry — that's
     * `normalizeRegion`.
     */
    setPreferredRegion(region: string) {
      this.preferredRegion = region;
      localStorage.setItem(REGION_KEY, region);
      void this.checkRegion();
    },

    /**
     * Write the EA Games install key with the user's selected `Region` (the
     * pool default if they never picked one) so this install matchmakes with
     * everyone sharing that region. Elevated (UAC prompt).
     */
    async normalizeRegion(region?: string): Promise<NormalizeRegionResult> {
      if (!this.gameInfo) throw new Error("Set the game folder first");
      this.busy = true;
      this.error = null;
      try {
        const res = await invoke<NormalizeRegionResult>("normalize_region", {
          gameRoot: this.gameInfo.root,
          region: region ?? this.preferredRegion,
        });
        await this.checkRegion();
        return res;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /** List which languages' content (`.wad`/`.pws`) the install carries. */
    async scanLanguages(): Promise<LanguageStatus> {
      if (!this.gameInfo) throw new Error("Set the game folder first");
      this.error = null;
      return await invoke<LanguageStatus>("scan_languages", {
        gameRoot: this.gameInfo.root,
      });
    },

    /** Keep one language and move the others' files to the recoverable trash. */
    async setLanguage(language: string): Promise<SetLanguageResult> {
      if (!this.gameInfo) throw new Error("Set the game folder first");
      this.busy = true;
      this.error = null;
      try {
        const res = await invoke<SetLanguageResult>("set_language", {
          gameRoot: this.gameInfo.root,
          language,
        });
        await this.refreshGame().catch(() => {});
        return res;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /** Switch the game into an added (novel) language via the selector plugin. */
    async setAddedLanguage(name: string): Promise<SetAddedLanguageResult> {
      if (!this.gameInfo) throw new Error("Set the game folder first");
      this.busy = true;
      this.error = null;
      try {
        return await invoke<SetAddedLanguageResult>("set_added_language", {
          gameRoot: this.gameInfo.root,
          name,
        });
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /** Clear the added-language override so the game uses its normal boot language. */
    async clearAddedLanguage(): Promise<SetAddedLanguageResult> {
      if (!this.gameInfo) throw new Error("Set the game folder first");
      this.busy = true;
      this.error = null;
      try {
        return await invoke<SetAddedLanguageResult>("clear_added_language", {
          gameRoot: this.gameInfo.root,
        });
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /** Verify the install against a known-good manifest (Steam-style). Pass a
     *  local manifest path to test before publishing; omit it to fetch the
     *  published manifest for the detected version. */
    async verifyGame(manifestPath?: string): Promise<VerifyReport> {
      if (!this.gameInfo) throw new Error("Set the game folder first");
      this.error = null;
      return await invoke<VerifyReport>("verify_game", {
        gameRoot: this.gameInfo.root,
        manifestPath: manifestPath ?? null,
      });
    },

    /**
     * Bundle everything needed to diagnose this install into a dated `.zip` at
     * `destPath`: the game logs, an inventory of installed mods, the versions of
     * every moving part, and a fresh file-integrity check. Backend emits
     * `debug-status` phase text while it works.
     */
    async buildDebugZip(destPath: string): Promise<DebugZipResult> {
      if (!this.gameInfo) throw new Error("Set the game folder first");
      this.error = null;
      let modkitVersion = "unknown";
      try {
        modkitVersion = await getVersion();
      } catch {
        /* non-Tauri context — leave "unknown" */
      }
      const meta = {
        generatedAt: new Date().toISOString(),
        modkitVersion,
        game: this.gameInfo,
        managedComponents: this.managed,
        componentUpdates: this.componentUpdates,
        vcRedist: this.vcRedist,
        region: this.region,
        catalogSource: this.catalogSource,
        wadMods: this.mods.map((m) => ({
          id: m.id,
          name: m.manifest.name,
          version: m.manifest.version,
          enabled: this.isEnabled(m.id),
          assetCount: m.assets.length,
        })),
        asiMods: this.asiMods.map((m) => ({
          id: m.id,
          name: m.name,
          version: m.version,
          enabled: this.isEnabled(m.id),
          deployed: this.isAsiDeployed(m),
        })),
        deployedAsi: this.gameInfo.deployed_asi,
        deployedPatches: this.gameInfo.deployed_patches,
      };
      return await invoke<DebugZipResult>("build_debug_zip", {
        gameRoot: this.gameInfo.root,
        destPath,
        meta,
      });
    },

    /** Maintainer tool: hash a clean install into a reference manifest. */
    async generateManifest(): Promise<GenerateManifestResult> {
      if (!this.gameInfo) throw new Error("Set the game folder first");
      this.error = null;
      return await invoke<GenerateManifestResult>("generate_manifest", {
        gameRoot: this.gameInfo.root,
        version: this.gameInfo.base_exe?.version ?? "unknown",
        variant: this.gameInfo.base_exe?.variant ?? "unknown",
      });
    },

    /**
     * Load a WAD-asset mod from a staged directory.
     *
     * `origin` is supplied by the caller because `load_mod` reads a folder and knows nothing
     * about where it came from. A folder the user picked themselves gets `local` with a null id
     * — it is neither a registry install nor a catalogue one, and its directory name is not an
     * identity, so there is nothing to fill in.
     */
    async loadModFromDir(path: string, origin?: Origin) {
      this.busy = true;
      this.error = null;
      try {
        const mod = await invoke<LoadedMod>("load_mod", { path });
        if (this.mods.some((m) => m.id === mod.id)) {
          throw new Error(`Mod "${mod.id}" is already loaded`);
        }
        mod.origin = origin ?? {
          source: "local",
          id: null,
          // A blank version declares no more than a missing one, so it reports as null.
          version: mod.manifest.version || null,
        };
        this.mods.push(mod);
        this.enabled[mod.id] = true;
        await this.refreshConflicts();
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    removeMod(id: string) {
      this.mods = this.mods.filter((m) => m.id !== id);
      delete this.enabled[id];
      for (const [hash, res] of Object.entries(this.resolutions)) {
        if ("modId" in res && res.modId === id) delete this.resolutions[hash];
      }
      void this.refreshConflicts();
    },

    toggleMod(id: string) {
      this.enabled[id] = this.enabled[id] === false;
      void this.refreshConflicts();
    },

    /** Set a mod's enabled state explicitly (intent; does not deploy). */
    setModEnabled(id: string, value: boolean) {
      this.enabled[id] = value;
    },

    /**
     * Move a mod earlier ("up") or later ("down") in the load order.
     *
     * Later = wins. The engine mounts vz.wad then vz-patch.wad and takes the LAST
     * match for an asset, so the mod at the bottom of the list overrides the ones
     * above it. Don't call this "priority" in the UI — say "later mods override
     * earlier ones", which is the same convention MO2/Vortex users already know.
     */
    moveMod(id: string, dir: "up" | "down") {
      const i = this.mods.findIndex((m) => m.id === id);
      if (i < 0) return;
      const j = dir === "up" ? i - 1 : i + 1;
      if (j < 0 || j >= this.mods.length) return;
      const next = this.mods.slice();
      [next[i], next[j]] = [next[j], next[i]];
      this.mods = next;
    },

    async refreshConflicts() {
      this.conflictGraph = await invoke<ConflictGraph>("build_conflict_graph", {
        mods: this.enabledMods,
      });
    },

    setResolution(assetHash: number, res: Resolution) {
      this.resolutions[String(assetHash)] = res;
    },

    /**
     * Apply explicit conflict resolutions over the enabled mods, in load order.
     *
     * Unresolved overlaps are decided by the backend, which is LAST-wins (the mod
     * lowest in the list overrides those above it — the engine's own rule). Explicit
     * `priority` / `exclude` resolutions override that per asset.
     */
    resolvedMods(): LoadedMod[] {
      return this.enabledMods.map((m) => {
        const assets = m.assets.filter((a) => {
          const res = this.resolutions[String(a.asset_hash)];
          if (!res) return true;
          if (res.kind === "exclude") return false;
          if (res.kind === "priority") return res.modId === m.id;
          return true;
        });
        return { ...m, assets };
      });
    },

    /**
     * Build `vz-patch.wad` from the load order into a staging directory.
     *
     * This does NOT touch the game — `deployPatchWad` installs it. Keeping build and
     * install separate is deliberate: the old flow defaulted its output straight into
     * the game's data dir and overwrote the live `vz-patch.wad` with no backup.
     */
    async assemble(opts: { outputDir?: string } = {}) {
      this.busy = true;
      this.error = null;
      this.buildResult = null;
      this.incompatibilityCheck = null;
      this.assembling = true;
      this.qmLine = null;
      try {
        if (this.shipments.length) {
          const deps = await this.checkShipmentDependencies();
          if (deps.unmet.length) {
            throw new Error(
              `${deps.unmet.length} Shipment requirement${deps.unmet.length === 1 ? " isn't" : "s aren't"} met, so nothing was built. ` +
                "Review them in the dependency dialog.",
            );
          }
        }
        this.buildResult = await invoke<BuildResult>("assemble_patch_wad", {
          options: this.buildOptions(opts.outputDir ?? null),
        });
        this.incompatibilityCheck = this.buildResult.incompatibilities;
        return this.buildResult;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
        this.assembling = false;
        this.qmLine = null;
      }
    },

    /** A line qm printed (the `qm-output` event): the running build's latest, when it has text. */
    noteQmLine(line: string) {
      if (this.assembling && line.trim()) this.qmLine = line;
    },

    /** Everything that goes into a build, in load order. Shared by build and preview so
     *  the dry-run can never disagree with what actually gets assembled. */
    buildOptions(outputDir: string | null = null) {
      return {
        mods: this.resolvedMods(),
        output_dir: outputDir,
        game_path: this.gamePath,
        wardrobe: this.wardrobe,
        prebuilt: this.prebuilt,
        shipments: this.shipments,
        textures: this.textures,
      };
    },

    /** Look a texture up in the user's own vz.wad (size, format, whether we can swap it). */
    async inspectTexture(name: string): Promise<TextureTarget> {
      if (!this.gamePath) throw new Error("Set the game folder first");
      return await invoke<TextureTarget>("inspect_texture", {
        gamePath: this.gamePath,
        name,
      });
    },

    /**
     * Full detail for one texture, including which models use it.
     *
     * The "used by" relation isn't stored anywhere in the game — it's inverted out of every
     * model's material slots. The FIRST call on an install builds that index and takes
     * ~10 seconds; every call after reads it from cache. Show a spinner on the first one.
     */
    async textureDetails(name: string): Promise<TextureDetails> {
      if (!this.gamePath) throw new Error("Set the game folder first");
      return await invoke<TextureDetails>("texture_details", {
        gamePath: this.gamePath,
        name,
      });
    },

    /**
     * Geometry for one model, with every draw group flagged if its material samples
     * `texture` — that flag is what the 3D viewer lights up.
     */
    async modelGeometry(
      model: string,
      texture: string,
      tier: number | null = null,
    ): Promise<ModelGeometry> {
      if (!this.gamePath) throw new Error("Set the game folder first");
      return await invoke<ModelGeometry>("model_geometry", {
        gamePath: this.gamePath,
        model,
        texture,
        tier,
      });
    },

    /**
     * Every state/LOD variant of a model, flagged with whether the texture appears in it.
     *
     * This is what turns "this texture isn't visible" from a dead end into an answer: it
     * says which states DO show it, so the user can switch to one.
     */
    async modelVariants(model: string, texture: string): Promise<ModelVariant[]> {
      if (!this.gamePath) throw new Error("Set the game folder first");
      return await invoke<ModelVariant[]>("model_variants", {
        gamePath: this.gamePath,
        model,
        texture,
      });
    },

    /** Every part, in every model, that paints this texture. */
    async textureParts(texture: string): Promise<TexturePart[]> {
      if (!this.gamePath) throw new Error("Set the game folder first");
      return await invoke<TexturePart[]>("texture_parts", {
        gamePath: this.gamePath,
        texture,
      });
    },

    /** Write a texture out as a PNG the user can edit. */
    async exportTexture(name: string, dest: string): Promise<TextureExport> {
      if (!this.gamePath) throw new Error("Set the game folder first");
      return await invoke<TextureExport>("export_texture", {
        gamePath: this.gamePath,
        name,
        dest,
      });
    },

    /** Every nameable texture in this install. Reads only the ASET table, so it's fast. */
    async loadTextureCatalog() {
      if (!this.gamePath) return;
      if (this.textureCatalog.length) return; // already built for this install
      this.textureCatalog = await invoke<TextureEntry[]>("list_textures", {
        gamePath: this.gamePath,
      });
    },

    /**
     * Decode thumbnails for the rows about to be shown.
     *
     * Batched on purpose: each one costs a block decompression, so the view asks for the
     * page it needs rather than all ~13,000.
     */
    async loadTexturePreviews(names: string[]): Promise<TexturePreview[]> {
      if (!this.gamePath || !names.length) return [];
      return await invoke<TexturePreview[]>("texture_previews", {
        gamePath: this.gamePath,
        names,
        maxSize: 128,
      });
    },

    addTextureSwap(t: TextureSwap) {
      this.textures = [...this.textures.filter((x) => x.name !== t.name), t];
    },

    removeTextureSwap(name: string) {
      this.textures = this.textures.filter((t) => t.name !== name);
    },

    /**
     * Dry-run the load order: what applies, what gets overridden, what can't be
     * resolved. Throws the structured conflict list if two mods overlap partially, and
     * the message as a string if a mod can't be read. Shipments and wardrobe outfits are
     * built by qm at assemble, so they are not part of the dry run.
     */
    async previewConflicts(): Promise<BuildResult> {
      return await invoke<BuildResult>("preview_conflicts", {
        options: this.buildOptions(),
      });
    },

    /**
     * Install a build into the game, snapshotting whatever it replaces.
     *
     * "A build" is both halves: the WAD, and the loose files a Shipment places into the game folder
     * (`native_hook` plugins, `place_file` companions). Passing the whole {@link BuildResult} is
     * what makes the second half reachable — its `staging_dir` is where the placement record lives,
     * and it is the only handle that survives a build with no WAD in it at all.
     */
    async deployPatchWad(build: BuildResult): Promise<DeployWadResult> {
      if (!this.gameInfo?.data_dir) throw new Error("Set the game folder first");
      this.busy = true;
      this.error = null;
      try {
        const res = await invoke<DeployWadResult>("deploy_patch_wad", {
          args: {
            wad_path: build.path,
            data_dir: this.gameInfo.data_dir,
            staging_dir: build.staging_dir,
            game_root: this.gameInfo.root,
            asi_target: this.asiTarget,
          },
        });
        this.guardWarnings = res.files.guard_warnings ?? [];
        await this.refreshGame();
        await this.loadWadBackups();
        await this.loadDeployedWad();
        // Remember what we just deployed, so a later change to the load order reads as pending.
        this.deployedSignature = this.loadOrderSignature;
        localStorage.setItem(DEPLOYED_SIG_KEY, this.deployedSignature);
        this.reportPruneError(res);
        return res;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /**
     * The guided "Apply to game" flow: resolve → build → validate → deploy, in one action.
     *
     * This is the exact pipeline the Build & Deploy page runs, promoted in front of the user so a
     * staged mod actually reaches the game instead of sitting unbuilt. Progress is published on
     * {@link applyStatus} for the game-bar strip; a partial-overlap conflict is handed back so the
     * caller can route the user to Build & Deploy, which resolves it richly.
     */
    async applyToGame(): Promise<{
      ok: boolean;
      reason?: "conflict" | "lost-backups" | "guard" | "error";
    }> {
      if (!this.gameInfo?.data_dir) throw new Error("Set the game folder first");
      this.error = null;
      let validationOk: boolean | null = null;
      this.applyStatus = {
        active: true,
        step: "build",
        message: "Resolving load order…",
        validationOk: null,
        conflicts: [],
      };
      try {
        // A lost backup stops the deploy; find it before building anything.
        if ((await this.refreshLostBackups()).length) {
          this.applyStatus = {
            active: false,
            step: "lost-backups",
            message: "A file an earlier install renamed to .bak is gone. Forget it on Build & Deploy.",
            validationOk: null,
            conflicts: [],
          };
          return { ok: false, reason: "lost-backups" };
        }

        // A partial overlap between two mods can't be auto-merged; send it to Build & Deploy.
        try {
          await this.previewConflicts();
        } catch (e) {
          const payload = e as { conflicts?: ClaimConflict[] };
          if (payload?.conflicts?.length) {
            this.applyStatus = {
              active: false,
              step: "conflict",
              message: "Two mods change overlapping assets. Resolve it on Build & Deploy.",
              validationOk: null,
              conflicts: payload.conflicts,
            };
            return { ok: false, reason: "conflict" };
          }
          throw e;
        }

        this.applyStatus = {
          active: true,
          step: "build",
          message: "Assembling patch WAD…",
          validationOk: null,
          conflicts: [],
        };
        const build = await this.assemble({});

        // A WAD-less build (a Shipment placing only loose files) has nothing to validate.
        if (build.path) {
          this.applyStatus = {
            active: true,
            step: "validate",
            message: "Validating with wad_simulator…",
            validationOk: null,
            conflicts: [],
          };
          const sim = await this.fetchSimulator().catch(() => null);
          const v = await this.validate(build.path, sim).catch(() => null);
          validationOk = v?.ok ?? null;
          // A definite failure means the WAD is bad — stop before touching the game. A validation
          // that could not run (no simulator) is a warning, not a blocker.
          if (v && v.ok === false) {
            this.applyStatus = {
              active: false,
              step: "invalid",
              message: validationFailedStatus(v),
              validationOk: false,
              conflicts: [],
            };
            return { ok: false, reason: "error" };
          }
        }

        this.applyStatus = {
          active: true,
          step: "deploy",
          message: "Installing into the game…",
          validationOk,
          conflicts: [],
        };
        await this.deployPatchWad(build);

        // Deployed, but a plugin's guarded bytes differ in an exe: show it before launching.
        if (this.guardWarnings.length) {
          this.applyStatus = {
            active: false,
            step: "guard",
            message: "Deployed, but a plugin does not match an exe in the game folder.",
            validationOk,
            conflicts: [],
          };
          return { ok: false, reason: "guard" };
        }

        this.applyStatus = {
          active: false,
          step: "done",
          message: "Deployed — your game is up to date.",
          validationOk,
          conflicts: [],
        };
        return { ok: true };
      } catch (e) {
        this.error = String(e);
        this.applyStatus = {
          active: false,
          step: "error",
          message: String(e),
          validationOk,
          conflicts: [],
        };
        return { ok: false, reason: "error" };
      }
    },

    /** Say so when a deploy or restore landed but older patch backups could not be deleted. */
    reportPruneError(res: DeployWadResult) {
      if (res.prune_error) {
        this.error = `Your game folder was updated, but older patch backups could not be deleted:\n${res.prune_error}`;
      }
    },

    async loadWadBackups() {
      this.wadBackups = await invoke<WadBackup[]>("list_patch_wad_backups");
    },

    /**
     * Read back which patch WAD is deployed. The backend errors on a ledger it cannot parse
     * rather than reporting "nothing deployed", and that distinction is the point of the
     * record — so it is not swallowed here either.
     */
    async loadDeployedWad() {
      this.deployedWad = await invoke<DeployedWadRecord | null>("deployed_wad_record");
    },

    /**
     * Load the wearable models THIS install actually has.
     *
     * The backend checks each candidate against the user's own vz.wad ASET table, so the
     * list can only contain models that will really load. A DLC skin the player doesn't
     * own simply isn't returned.
     */
    async loadWardrobeModels() {
      if (!this.gamePath) return;
      this.wardrobeModels = await invoke<WardrobeModel[]>("list_wardrobe_models", {
        gamePath: this.gamePath,
      });
    },

    /**
     * Import a community-made `vz-patch.wad` into the load order.
     *
     * This is what makes two prebuilt mods installable at once — the game itself only ever
     * loads one patch WAD, so modkit merges them into one.
     */
    async importPatchWad(path: string): Promise<PrebuiltWad> {
      this.busy = true;
      this.error = null;
      try {
        const info = await invoke<PrebuiltWad>("inspect_patch_wad", { path });
        // A finished WAD off the user's disk: no manifest, no repository, and a filename they
        // chose. `imported` with no id is all there is to say, and all that may be said.
        info.origin = { source: "imported", id: null, version: null };
        if (!this.prebuilt.some((p) => p.path === info.path)) {
          this.prebuilt = [...this.prebuilt, info];
        }
        return info;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    removePrebuilt(id: string) {
      this.prebuilt = this.prebuilt.filter((p) => p.id !== id);
    },

    /**
     * Stage a Workshop **Shipment** (a Quartermaster source project) in the load order.
     *
     * This is the receiving end of the Workshop's "Send to Modkit" deep link. Unlike
     * {@link importPatchWad}, the Shipment is *source*: it gets built and Lua-linked through `qm`
     * at assemble time, so several script-touching Shipments compose instead of clobbering.
     */
    async importShipment(path: string): Promise<ShipmentRef> {
      this.assertShipmentsWritable();
      this.busy = true;
      this.error = null;
      try {
        const info = await invoke<ShipmentRef>("inspect_shipment", { path });
        if (!this.shipments.some((s) => s.path === info.path)) {
          this.shipments = [...this.shipments, info];
        }
        // A Shipment staged from a folder declares requirements nothing has resolved yet.
        void this.checkShipmentDependencies().catch((e) => {
          this.error = `Couldn't check what ${info.name} requires: ${e}`;
        });
        return info;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /**
     * Throw while the saved Shipment rows are refused: no Shipment may be added, replaced or
     * removed until the player has chosen to discard the old rows, or they would be lost.
     */
    assertShipmentsWritable() {
      if (this.refusedShipments) {
        const msg =
          `${this.refusedShipments.message}\nChoose "Discard old Shipments" first; until then ` +
          "no Shipment can be added or removed.";
        this.error = msg;
        throw new Error(msg);
      }
    },

    /**
     * The player's explicit choice to rebuild: discard the refused saved Shipment rows. This is
     * the only thing that removes them from storage.
     */
    discardRefusedShipments() {
      this.refusedShipments = null;
      this.shipments = [];
      this.error = null;
    },

    /**
     * Start removing a Shipment: compute the whole chain it takes (the cascade, the capability
     * rule and the orphans) and hold it for confirmation. Nothing is removed here.
     */
    async planShipmentRemoval(id: string): Promise<void> {
      try {
        this.assertShipmentsWritable();
      } catch {
        return; // the refusal is already in `error`
      }
      this.busy = true;
      this.error = null;
      try {
        this.pendingShipmentRemoval = await invoke<ShipmentRemovalPlan>("plan_shipment_removal", {
          id,
          rows: this.shipments,
          gamePath: this.gamePath ?? "",
        });
      } catch (e) {
        this.error = String(e);
      } finally {
        this.busy = false;
      }
    },

    /**
     * Put freshly staged rows into the load order: each replaces the row at the same staging
     * path or with the same id (a mercs.ink row's id names its staging directory, which
     * re-installing overwrites, even when the Shipment root inside it moved), or is appended.
     */
    mergeShipmentRows(incoming: ShipmentRef[]) {
      // A fresh staging revision dirties the load order even when a reinstall left the
      // ShipmentRef unchanged; this marker is what moves `loadOrderSignature`.
      const rev = Date.now();
      let rows = this.shipments;
      for (const next of incoming) {
        next.stagedRev = rev;
        const existing = rows.findIndex((s) => s.path === next.path || s.id === next.id);
        rows = existing >= 0 ? rows.map((s, i) => (i === existing ? next : s)) : [...rows, next];
      }
      this.shipments = rows;
    },

    /** Re-read which Shipment rows' folders are missing. A failed check is reported, not hidden. */
    async refreshMissingShipments(): Promise<void> {
      try {
        this.missingShipmentIds = await invoke<string[]>("missing_shipment_folders", {
          rows: this.shipments,
        });
      } catch (e) {
        this.error = `Couldn't check whether your Shipments' folders are still there: ${e}`;
      }
    },

    /** Re-read which placements' displaced backups are gone. A failed check is reported and thrown. */
    async refreshLostBackups(): Promise<LostBackup[]> {
      try {
        this.lostBackups = await invoke<LostBackup[]>("lost_displaced_backups");
        return this.lostBackups;
      } catch (e) {
        this.error = `Couldn't check the files earlier installs renamed to .bak: ${e}`;
        throw e;
      }
    },

    /** Forget the lost backups of one Shipment, or of all with `null`. */
    async forgetLostBackups(shipment: string | null): Promise<void> {
      this.busy = true;
      this.error = null;
      try {
        this.lostBackups = await invoke<LostBackup[]>("forget_displaced_backups", { shipment });
      } catch (e) {
        this.error = String(e);
      } finally {
        this.busy = false;
      }
    },

    /**
     * Download the latest release of a mercs.ink row whose folder is missing, into the same
     * row. Rows whose folders exist are what the resolver reads; another missing row the
     * Shipment requires is reinstalled with it.
     */
    async reinstallMissingShipment(id: string): Promise<void> {
      this.assertShipmentsWritable();
      this.busy = true;
      this.error = null;
      try {
        const res = await invoke<MercsInkInstall>("reinstall_missing_shipment", {
          id,
          rows: this.shipments,
          gamePath: this.gamePath ?? "",
        });
        this.mergeShipmentRows([...res.dependencies.map((d) => d.shipment), res.shipment]);
      } catch (e) {
        this.error = String(e);
      } finally {
        this.busy = false;
        await this.refreshMissingShipments();
      }
    },

    /**
     * Preflight the convoy and, when a `shipment` requirement is unmet, hold what mercs.ink can
     * supply for the player to confirm. Returns the plan.
     */
    async checkShipmentDependencies(): Promise<DependencyPlan> {
      const plan = await invoke<DependencyPlan>("plan_mercsink_dependencies", {
        installed: this.shipments,
        gamePath: this.gamePath ?? "",
      });
      this.pendingDependencies = plan.unmet.length ? plan : null;
      return plan;
    },

    /** Install what the pending dependency plan offered, exactly as the player confirmed it. */
    async confirmShipmentDependencies(): Promise<void> {
      const plan = this.pendingDependencies;
      if (!plan) return;
      this.assertShipmentsWritable();
      this.busy = true;
      this.error = null;
      try {
        const deps = await invoke<DependencyInstall[]>("install_mercsink_dependencies", {
          installed: this.shipments,
          gamePath: this.gamePath ?? "",
          expected: plan.install,
        });
        this.mergeShipmentRows(deps.map((d) => d.shipment));
      } catch (e) {
        this.error = String(e);
      } finally {
        this.pendingDependencies = null;
        this.busy = false;
      }
    },

    /** Close the dependency dialog. Nothing is installed. */
    dismissShipmentDependencies() {
      this.pendingDependencies = null;
    },

    /** Cancel a pending removal. Nothing was removed, and nothing is. */
    cancelShipmentRemoval() {
      this.pendingShipmentRemoval = null;
    },

    /**
     * Remove exactly the confirmed chain. Each staging directory goes to Modkit's trash; a
     * folder the player staged from disk is left alone. If a removal fails, the rows that were
     * removed are dropped and the error names what was and was not removed.
     */
    async confirmShipmentRemoval(): Promise<void> {
      const plan = this.pendingShipmentRemoval;
      if (!plan) return;
      this.assertShipmentsWritable();
      const rows = [
        plan.removed,
        ...plan.missing_too,
        ...plan.cascade.map((c) => c.shipment),
        ...plan.orphans,
      ];
      this.busy = true;
      this.error = null;
      try {
        const out = await invoke<RemovalOutcome>("remove_shipments", { rows });
        const gone = new Set(out.removed);
        this.shipments = this.shipments.filter((s) => !gone.has(s.id));
        if (out.failed) {
          const name = (id: string) => rows.find((r) => r.id === id)?.name ?? id;
          this.error =
            `Could not remove ${name(out.failed.id)}: ${out.failed.error}\n` +
            `Removed: ${out.removed.map(name).join(", ") || "nothing"}. ` +
            `Not removed: ${[out.failed.id, ...out.not_attempted].map(name).join(", ")}.`;
        }
      } catch (e) {
        this.error = String(e);
      } finally {
        this.pendingShipmentRemoval = null;
        this.busy = false;
        await this.refreshMissingShipments();
      }
    },

    /** Move an imported WAD earlier/later. Later = overrides the ones above it. */
    movePrebuilt(id: string, dir: "up" | "down") {
      const i = this.prebuilt.findIndex((p) => p.id === id);
      if (i < 0) return;
      const j = dir === "up" ? i - 1 : i + 1;
      if (j < 0 || j >= this.prebuilt.length) return;
      const next = this.prebuilt.slice();
      [next[i], next[j]] = [next[j], next[i]];
      this.prebuilt = next;
    },

    addWardrobeOutfit(o: WardrobeOutfit) {
      if (this.wardrobe.some((x) => x.hero === o.hero && x.model === o.model)) return;
      this.wardrobe = [...this.wardrobe, o];
    },

    removeWardrobeOutfit(hero: string, model: string) {
      this.wardrobe = this.wardrobe.filter(
        (o) => !(o.hero === hero && o.model === model),
      );
    },

    /**
     * Restore a previous WAD, or (with no `file`) remove the patch entirely and go
     * back to the stock game — always a safe state.
     */
    async restorePatchWad(file: string | null): Promise<DeployWadResult> {
      if (!this.gameInfo?.data_dir) throw new Error("Set the game folder first");
      this.busy = true;
      this.error = null;
      try {
        const res = await invoke<DeployWadResult>("restore_patch_wad", {
          args: { file, data_dir: this.gameInfo.data_dir, game_root: this.gameInfo.root },
        });
        this.guardWarnings = [];
        await this.refreshGame();
        await this.loadWadBackups();
        await this.loadDeployedWad();
        // What's deployed is now stock, or an older snapshot — no longer what our load order
        // builds. Drop the signature so staged entries read as pending until re-applied.
        this.deployedSignature = null;
        localStorage.removeItem(DEPLOYED_SIG_KEY);
        this.reportPruneError(res);
        return res;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /**
     * Take pmc_bb or dxwrapper back out of the game folder: the files Modkit recorded go to the
     * trash unless they were changed since, and the record is dropped. Nothing is put back.
     */
    async removeManagedComponent(key: "pmc_bb" | "dxwrapper"): Promise<ComponentRemoval> {
      this.busy = true;
      this.error = null;
      try {
        return await invoke<ComponentRemoval>("remove_managed_component", { key });
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        await this.refreshGame().catch(() => {});
        await this.refreshManaged();
        this.busy = false;
      }
    },

    /** Install the launch plan's wanted pmc_bb build (the pinned one, else the exe's). */
    async installPmcBb(): Promise<InstallDllResult> {
      if (!this.gameInfo) throw new Error("Set the game folder first");
      this.busy = true;
      this.error = null;
      try {
        const res = await invoke<InstallDllResult>("install_pmc_bb", {
          gameRoot: this.gameInfo.root,
        });
        await this.refreshGame().catch(() => {});
        await this.refreshManaged();
        return res;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /**
     * Set up the licensed (non-destructive) mod path: dxwrapper plus the pmc_bb
     * build that suits this exe, leaving the exe untouched. One action so the
     * Setup page can offer it as a single step.
     *
     * dxwrapper goes first, and not only for ordering: it inspects the exe to
     * decide which pmc_bb build will be installed, and writes `LoadPlugins`
     * accordingly. Installing pmc_bb first would not change that decision, but
     * splitting the two halves would make a partial failure harder to read.
     */
    async setupDxwrapper(): Promise<DxwrapperResult> {
      if (!this.gameInfo) throw new Error("Set the game folder first");
      this.busy = true;
      this.error = null;
      try {
        const res = await invoke<DxwrapperResult>("install_dxwrapper", {
          gameRoot: this.gameInfo.root,
        });
        // Then the loader bridge. If that download fails but a pmc_bb.dll is
        // already present, keep going — only a total absence is fatal.
        try {
          await invoke<InstallDllResult>("install_pmc_bb", {
            gameRoot: this.gameInfo.root,
          });
        } catch (e) {
          await this.refreshGame().catch(() => {});
          if (!this.gameInfo?.has_pmc_bb) throw e;
          this.error = `dxwrapper installed, but pmc_bb.dll couldn't be downloaded (${e}). Keeping the pmc_bb.dll already present.`;
        }
        await this.refreshGame().catch(() => {});
        await this.refreshManaged();
        return res;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /** Crack the exe via apply_crack (auto-updates v1.0 → v1.1, then bypasses). */
    async crackGame(opts: { outputPath: string | null }): Promise<CrackResult> {
      if (!this.gameInfo) throw new Error("Set the game folder first");
      const base = this.gameInfo.base_exe;
      if (!base) throw new Error("No Mercenaries2.exe or stock SecuROM exe to crack");
      this.busy = true;
      this.error = null;
      try {
        const res = await invoke<CrackResult>("crack_game", {
          exePath: base.path,
          outputPath: opts.outputPath,
        });
        // apply_crack is a ledger component now, so the backend already recorded
        // which build ran; just re-read it.
        void this.refreshManaged();
        await this.refreshGame().catch(() => {});
        return res;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /**
     * Update the exe to the official v1.1 WITHOUT cracking (apply_crack
     * --update-only): installs the retail, still-DRM'd v1.1 in place, backing the
     * original up to BACKUP/. For a licensed v1.0 copy — activation carries over.
     */
    async updateGame(): Promise<CrackResult> {
      if (!this.gameInfo) throw new Error("Set the game folder first");
      const base = this.gameInfo.base_exe;
      if (!base) throw new Error("No Mercenaries2.exe or stock SecuROM exe to update");
      this.busy = true;
      this.error = null;
      try {
        const res = await invoke<CrackResult>("update_game", {
          exePath: base.path,
        });
        void this.refreshManaged();
        await this.refreshGame().catch(() => {});
        return res;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /** Launch the game exe with the install folder as working directory. */
    /** Find pmc_blackbox.log near the install, then analyze it with loadprobe. */
    async locateLog(): Promise<string | null> {
      if (!this.gameInfo) return null;
      return await invoke<string | null>("locate_log", {
        gameRoot: this.gameInfo.root,
      });
    },

    async analyzeLog(path: string): Promise<LogReport> {
      this.busy = true;
      this.error = null;
      try {
        return await invoke<LogReport>("analyze_log", { path });
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },

    /**
     * Refresh everything the Runtime panel shows: what a launch would use, the
     * saved runtime.json, and (macOS) the Wine builds. `checkRemote` also lists
     * the published Wine builds.
     */
    async loadRuntime(checkRemote = false) {
      // Each part loads independently, and a failure is kept for the Runtime
      // panel to show inline. One failed call must not blank the whole panel.
      const [info, settings, wine] = await Promise.allSettled([
        invoke<RuntimeInfo>("discover_runtime"),
        invoke<RuntimeSettingsView>("get_runtime_settings"),
        invoke<WineStatus>("wine_status", { checkRemote }),
      ]);
      const errors: string[] = [];
      if (info.status === "fulfilled") this.runtimeInfo = info.value;
      else errors.push(`Runtime discovery failed: ${info.reason}`);
      if (settings.status === "fulfilled") this.runtimeSettings = settings.value;
      else errors.push(`Reading runtime.json failed: ${settings.reason}`);
      if (wine.status === "fulfilled") this.wineStatus = wine.value;
      else errors.push(`Wine status failed: ${wine.reason}`);
      this.runtimeErrors = errors;
    },

    /** Replace the Wine/Proton environment list in runtime.json. */
    async setRuntimeEnv(env: EnvVar[]) {
      this.error = null;
      try {
        await invoke<RuntimeSettings>("set_runtime_env", { env });
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        await this.loadRuntime().catch(() => {});
      }
    },

    /** Turn pmc_bb's minidump on a fatal crash on or off, from the next launch. */
    async setCrashMinidump(enabled: boolean) {
      this.error = null;
      try {
        await invoke<RuntimeSettings>("set_crash_minidump", { enabled });
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        await this.loadRuntime().catch(() => {});
      }
    },

    /** macOS: download and install a Wine build (`null` = the latest release). */
    async installWine(tag: string | null) {
      this.error = null;
      this.busy = true;
      try {
        return await invoke<WineInstall>("install_wine", { tag });
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
        await this.loadRuntime(true).catch(() => {});
      }
    },

    /** macOS: make an installed Wine build the one launches use. */
    async selectWine(tag: string) {
      this.error = null;
      try {
        await invoke("select_wine", { tag });
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        await this.loadRuntime().catch(() => {});
      }
    },

    /** macOS: move an installed Wine build to the trash. */
    async removeWine(tag: string) {
      this.error = null;
      try {
        await invoke("remove_wine", { tag });
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        await this.loadRuntime().catch(() => {});
      }
    },

    /** Linux: pick the Proton launches use (`null` = MERCS2_PROTON / autodiscovery). */
    async selectProton(proton: string | null) {
      this.error = null;
      try {
        await invoke("select_proton", { proton });
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        await this.loadRuntime().catch(() => {});
      }
    },

    /**
     * Bring what modkit installed in line with the exe it would launch (only where
     * nothing is pinned), and return the plan so the caller can show its problems.
     */
    async prepareLaunch(): Promise<LaunchPlan> {
      if (!this.gameInfo) throw new Error("Set the game folder first");
      this.error = null;
      try {
        const plan = await invoke<LaunchPlan>("prepare_launch", { gameRoot: this.gameInfo.root });
        await this.refreshGame();
        return plan;
      } catch (e) {
        this.error = String(e);
        throw e;
      }
    },

    /** Pin the exe launches run; `null` hands the choice back to modkit. */
    async setExeOverride(exe: string | null) {
      this.error = null;
      try {
        await invoke("set_exe_override", { exe });
        await this.refreshGame();
      } catch (e) {
        this.error = String(e);
        throw e;
      }
    },

    /** Pin the pmc_bb build; `null` hands the choice back to modkit. Doesn't install. */
    async setPmcBbOverride(asset: string | null) {
      this.error = null;
      try {
        await invoke("set_pmc_bb_override", { asset });
        await this.refreshGame();
      } catch (e) {
        this.error = String(e);
        throw e;
      }
    },

    async launchGame(verboseLog = false) {
      if (!this.gameInfo) throw new Error("Set the game folder first");
      this.error = null;
      try {
        await invoke("launch_game", {
          gameRoot: this.gameInfo.root,
          verboseLog,
        });
        this.gameRunning = true;
      } catch (e) {
        this.error = String(e);
        // Reconcile with reality (e.g. "already running" means it IS running).
        await this.refreshRunning();
        throw e;
      }
    },

    /** Stop the instance modkit launched. */
    async stopGame() {
      this.error = null;
      try {
        await invoke("stop_game");
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        await this.refreshRunning();
      }
    },

    /** Poll whether our launched instance is still alive. */
    async refreshRunning() {
      try {
        this.gameRunning = await invoke<boolean>("is_game_running");
      } catch {
        this.gameRunning = false;
      }
    },

    async fetchSimulator(): Promise<string> {
      return await invoke<string>("fetch_wad_simulator");
    },

    async validate(wadPath: string, simulatorPath: string | null) {
      this.busy = true;
      this.error = null;
      try {
        // Hand the simulator the retail vz.wad so cross-references into the base game resolve
        // instead of showing as "unresolved". It lives beside the patch we deploy, at
        // <gamePath>/data/vz.wad; null when no game folder is set (the sim then runs base-less).
        const baseWad = this.gamePath ? `${this.gamePath}/data/vz.wad` : null;
        this.validation = await invoke<ValidationResult>("validate_wad", {
          wadPath,
          simulatorPath,
          baseWad,
        });
        return this.validation;
      } catch (e) {
        this.error = String(e);
        throw e;
      } finally {
        this.busy = false;
      }
    },
  },
});
