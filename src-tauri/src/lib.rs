//! mercs2-modkit — Tauri backend.
//!
//! Exposes commands for loading mods, detecting asset types, computing
//! conflicts, assembling patch WADs, and validating them with `wad_simulator`.

pub mod commands;
pub mod models;

use commands::asset_catalog::detect_asset_type;
use commands::conflict_resolver::build_conflict_graph;
use commands::debug_bundle::build_debug_zip;
use commands::deploy::{deploy_asi, trash_paths};
use commands::deploy_wad::{
    deploy_patch_wad, deployed_wad_record, forget_displaced_backups, list_patch_wad_backups,
    lost_displaced_backups, restore_patch_wad,
};
use commands::dxwrapper::install_dxwrapper;
use commands::game::detect_game;
use commands::human_skins::human_skins;
use commands::installer::{import_local_asi, install_catalog_mod};
use commands::dependencies::{plan_shipment_removal, remove_shipments};
use commands::language::{clear_added_language, scan_languages, set_added_language, set_language};
use commands::launch::{
    discover_runtime, is_game_running, launch_game, select_proton, stop_game, GameProcess,
};
use commands::license::detect_license;
use commands::logprobe::{analyze_log, locate_log};
use commands::managed::managed_status;
use commands::managed::remove::remove_managed_component;
use commands::managed::trash::{empty_trash, trash_usage};
use commands::managed::wine::{install_wine, remove_wine, select_wine, wine_status};
use commands::mercsink::{
    fetch_mercsink_mod, fetch_mercsink_registry, fetch_mercsink_release, fetch_mercsink_releases,
    install_mercsink_dependencies, install_mercsink_shipment, plan_mercsink_dependencies,
    reinstall_missing_shipment,
};
use commands::mod_loader::{load_mod, validate_manifest};
use commands::model_view::{model_geometry, model_variants, texture_parts};
use commands::region::{normalize_region, read_region};
use commands::registry::{fetch_catalog, get_custom_sources, save_custom_sources};
use commands::launch_plan::prepare_launch;
use commands::runtime_settings::{
    get_runtime_settings, set_crash_minidump, set_exe_override, set_pmc_bb_override,
    set_runtime_env,
};
use commands::save_backup::{
    backup_saves, delete_save_backup, list_save_backups, list_saves, restore_save_backup,
    set_saves_dir,
};
use commands::setup::{crack_game, install_pmc_bb, pmc_bb_variants, update_game};
use commands::shipment::{
    inspect_shipment, missing_shipment_folders, restore_saved_shipments, take_pending_deep_link,
    DeepLink, PendingDeepLink,
};
use commands::toolchain::{
    install_tools, launch_tool, open_tool_shell, poll_tools, stop_tool, toolset_status,
    uninstall_tool, ToolProcesses,
};
use commands::updates::{latest_release, updater_supported};
use commands::validator::{fetch_wad_simulator, validate_wad};
use commands::vcredist::{check_vcredist, install_vcredist};
use commands::verify::{generate_manifest, verify_game};
use commands::wad_builder::{assemble_patch_wad, preview_conflicts};
use commands::prebuilt::inspect_patch_wad;
use commands::texture_swap::{
    export_texture, inspect_texture, list_textures, texture_details, texture_previews,
};
use commands::wardrobe::list_wardrobe_models;

/// Route a `mercs2-modkit://` URL to the frontend — a `ship` or `install` link, or the reason it is
/// neither: buffer it (for a cold start whose webview isn't listening yet) and emit a live event
/// (for an already-open window).
fn dispatch_deep_link(app: &tauri::AppHandle, url: &str) {
    use tauri::{Emitter, Manager};
    let link = DeepLink::from_url(url);
    if let Some(state) = app.try_state::<PendingDeepLink>() {
        if let Ok(mut slot) = state.0.lock() {
            *slot = Some(link.clone());
        }
    }
    let _ = app.emit("deep-link", link);
}

/// The configured window has no position, so Windows creates it at `CW_USEDEFAULT`: a cascade
/// offset that ignores the window's size and the taskbar, which pushes its bottom off-screen on
/// smaller or high-scale displays. Shrink it to the monitor's work area and pin it to that area's
/// top-left corner.
#[cfg(desktop)]
fn fit_to_work_area(window: &tauri::WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::PhysicalSize;

    let monitor = window
        .current_monitor()?
        .ok_or("the main window is not on any monitor the OS reports")?;
    let area = *monitor.work_area();

    let outer = window.outer_size()?;
    let inner = window.inner_size()?;
    let frame_w = outer.width - inner.width;
    let frame_h = outer.height - inner.height;
    if outer.width > area.size.width || outer.height > area.size.height {
        window.set_size(PhysicalSize::new(
            outer.width.min(area.size.width).saturating_sub(frame_w),
            outer.height.min(area.size.height).saturating_sub(frame_h),
        ))?;
    }

    window.set_position(area.position)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();

    // Single-instance MUST be registered first (Tauri's guidance): it intercepts a second launch —
    // which on Windows/Linux is how a deep link arrives — focuses the existing window, and forwards
    // any `mercs2-modkit://` URL from that launch's argv into the running app.
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            use tauri::Manager;
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_focus();
            }
            for arg in &argv {
                if arg.starts_with("mercs2-modkit://") {
                    dispatch_deep_link(app, arg);
                }
            }
        }));
    }

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_deep_link::init())
        .setup(|app| {
            // The updater only exists on desktop targets.
            #[cfg(desktop)]
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;

            // Register the URL scheme at runtime (covers dev builds and Linux/Windows; the installer
            // registers it for packaged builds), and deliver the launching URL — macOS routes deep
            // links here rather than through argv, as does the initial process on every platform.
            #[cfg(desktop)]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let _ = app.deep_link().register("mercs2-modkit");
                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    for url in event.urls() {
                        dispatch_deep_link(&handle, url.as_str());
                    }
                });
            }

            // The window starts hidden (tauri.conf.json) so it appears already fitted.
            #[cfg(desktop)]
            {
                use tauri::Manager;
                let window = app
                    .get_webview_window("main")
                    .ok_or("the main window was not created")?;
                fit_to_work_area(&window)?;
                window.show()?;
            }
            Ok(())
        })
        .manage(GameProcess::default())
        .manage(ToolProcesses::default())
        .manage(PendingDeepLink::default())
        .invoke_handler(tauri::generate_handler![
            load_mod,
            validate_manifest,
            detect_asset_type,
            build_conflict_graph,
            assemble_patch_wad,
            preview_conflicts,
            deploy_patch_wad,
            list_patch_wad_backups,
            restore_patch_wad,
            deployed_wad_record,
            lost_displaced_backups,
            forget_displaced_backups,
            list_wardrobe_models,
            human_skins,
            inspect_patch_wad,
            inspect_texture,
            list_textures,
            texture_previews,
            texture_details,
            export_texture,
            model_geometry,
            model_variants,
            texture_parts,
            fetch_wad_simulator,
            validate_wad,
            toolset_status,
            install_tools,
            uninstall_tool,
            open_tool_shell,
            launch_tool,
            poll_tools,
            stop_tool,
            detect_game,
            fetch_catalog,
            get_custom_sources,
            save_custom_sources,
            install_catalog_mod,
            import_local_asi,
            deploy_asi,
            trash_paths,
            trash_usage,
            empty_trash,
            install_pmc_bb,
            pmc_bb_variants,
            managed_status,
            remove_managed_component,
            crack_game,
            update_game,
            detect_license,
            install_dxwrapper,
            launch_game,
            prepare_launch,
            discover_runtime,
            select_proton,
            get_runtime_settings,
            set_crash_minidump,
            set_runtime_env,
            set_exe_override,
            set_pmc_bb_override,
            wine_status,
            install_wine,
            select_wine,
            remove_wine,
            is_game_running,
            stop_game,
            analyze_log,
            locate_log,
            latest_release,
            updater_supported,
            check_vcredist,
            install_vcredist,
            generate_manifest,
            verify_game,
            read_region,
            normalize_region,
            scan_languages,
            set_language,
            set_added_language,
            clear_added_language,
            build_debug_zip,
            list_saves,
            backup_saves,
            list_save_backups,
            restore_save_backup,
            delete_save_backup,
            set_saves_dir,
            inspect_shipment,
            restore_saved_shipments,
            missing_shipment_folders,
            take_pending_deep_link,
            fetch_mercsink_registry,
            fetch_mercsink_mod,
            fetch_mercsink_releases,
            fetch_mercsink_release,
            install_mercsink_shipment,
            plan_mercsink_dependencies,
            install_mercsink_dependencies,
            reinstall_missing_shipment,
            plan_shipment_removal,
            remove_shipments,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
