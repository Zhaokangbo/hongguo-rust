#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod account;
mod catalog;
mod commands;
mod local_library;
mod platform;
mod player;

use account::AccountService;
use catalog::progress::ProviderProgressStore;
use catalog::{CatalogService, FavoritesStore, OwnedManifestStore, WebDavStore};
use local_library::LocalLibrary;
use player::{
    overlay, preferences::PreferencesStore, preview::PosterCache, service::PlayerService, window,
};
use std::fs::{self, File};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{Manager, WindowEvent};

struct VideoHost(isize);
pub struct StartupMedia(Mutex<Option<PathBuf>>);

/// Extract a valid local video file passed via Windows "Open with" or command-line args.
fn extract_startup_media() -> Option<PathBuf> {
    for raw in std::env::args_os().skip(1) {
        let text = raw.to_string_lossy();
        let trimmed = text.trim().trim_matches('"');
        if trimmed.is_empty() || trimmed.starts_with('-') {
            continue;
        }
        // Strip Windows verbatim prefix `\\?\C:\...` while still rejecting UNC `\\?\UNC\...`.
        let normalized = if let Some(rest) = trimmed.strip_prefix(r"\\?\") {
            if rest.as_bytes().get(1) == Some(&b':') {
                rest
            } else {
                continue;
            }
        } else {
            trimmed
        };
        let candidate = PathBuf::from(normalized);
        let resolved = if candidate.is_absolute() {
            candidate
        } else if let Ok(cwd) = std::env::current_dir() {
            cwd.join(candidate)
        } else {
            continue;
        };
        if player::engine::local_video(&resolved).is_ok() {
            return Some(resolved);
        }
    }
    None
}

fn main() {
    #[cfg(target_os = "linux")]
    {
        // `libmpv` strictly requires `LC_NUMERIC=C`.
        platform::ensure_c_numeric_locale();
        // On Wayland desktops with XWayland (`DISPLAY` present), prefer the X11 GDK
        // backend so `libmpv` embeds natively via `wid` inside the main window and
        // the transparent player overlay aligns pixel-accurately over the video.
        // Note: unsetting `WAYLAND_DISPLAY` is NOT enough because `libwayland-client`
        // defaults to `"wayland-0"` when unset; setting a non-existent socket name
        // guarantees `libmpv` skips Wayland and renders into the X11 `wid`.
        if std::env::var_os("GDK_BACKEND").is_none() && std::env::var_os("DISPLAY").is_some() {
            std::env::set_var("GDK_BACKEND", "x11");
            std::env::set_var("WAYLAND_DISPLAY", "disabled");
        }
        // WebKit2GTK 4.1 DMABUF rendering often produces a blank white window under
        // XWayland, VMware/VirtualBox and proprietary GPU drivers unless disabled.
        if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
    }
    let dir = std::env::var_os("HONGGUORUST_LOG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| platform::app_data_dir_or_temp().join("logs"));
    let logger = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_target(false);
    // A per-process log keeps simultaneous launches independent.
    match fs::create_dir_all(&dir)
        .and_then(|_| File::create(dir.join(format!("player-{}.log", std::process::id()))))
    {
        Ok(file) => logger.with_writer(Mutex::new(file)).init(),
        Err(_) => logger.with_writer(std::io::stderr).init(),
    }
    let library = Arc::new(LocalLibrary::new());
    let manifest = Arc::new(OwnedManifestStore::new());
    let webdav = Arc::new(WebDavStore::new());
    let device_session = Arc::new(catalog::hg_signer::PlaybackDeviceSession::default());
    let catalog = Arc::new(CatalogService::with_webdav_and_device_session(
        Arc::clone(&library),
        Arc::clone(&manifest),
        Arc::clone(&webdav),
        Arc::clone(&device_session),
    ));
    let progress = Arc::new(ProviderProgressStore::new());
    let favorites = Arc::new(FavoritesStore::new());
    let account = Arc::new(AccountService::new());
    let recommend = Arc::new(
        catalog::hg_recommend::RecommendFeedEngine::with_device_session(Arc::clone(
            &device_session,
        )),
    );
    let preferences = Arc::new(PreferencesStore::new());
    let posters = Arc::new(PosterCache::new());
    let has_cli_media = extract_startup_media();
    let should_warmup_recommend = has_cli_media.is_none();
    let startup_media = StartupMedia(Mutex::new(has_cli_media));
    let warmup_catalog = Arc::clone(&catalog);
    let warmup_account = Arc::clone(&account);
    let warmup_recommend = Arc::clone(&recommend);
    if should_warmup_recommend {
        // Start warming the official Recommend feed + Drama #0's 1080P stream at T=0ms
        // in parallel with WebView2 initialization so playback starts nearly instantly!
        std::thread::Builder::new()
            .name("hg-startup-warmup".into())
            .spawn(move || {
                let cookie = warmup_account.cookie_header();
                warmup_recommend.warmup_startup(&warmup_catalog, cookie.as_deref());
            })
            .ok();
    }
    tauri::Builder::default()
        .manage(catalog)
        .manage(library)
        .manage(progress)
        .manage(favorites)
        .manage(account)
        .manage(recommend)
        .manage(preferences)
        .manage(posters)
        .manage(manifest)
        .manage(webdav)
        .manage(startup_media)
        .manage(window::Picker::default())
        .manage(overlay::PlayerUi::default())
        .setup(|app| {
            // GTK3 / AppKit initialization may reset LC_NUMERIC to the system locale.
            platform::ensure_c_numeric_locale();
            let win = app
                .get_webview_window(overlay::MAIN)
                .ok_or("Missing main window")?;
            window::apply_dark_titlebar(&win);
            let host = window::create(&win)?;
            // Start hidden on the browse surface so there is no native host flash.
            window::set_video_visible(host, false);
            app.manage(VideoHost(host));
            overlay::create(app.handle(), &win)?;
            let library = Arc::clone(app.state::<Arc<LocalLibrary>>().inner());
            let progress = Arc::clone(app.state::<Arc<ProviderProgressStore>>().inner());
            let preferences = Arc::clone(app.state::<Arc<PreferencesStore>>().inner());
            let account = Arc::clone(app.state::<Arc<AccountService>>().inner());
            app.manage(PlayerService::new(
                host,
                library,
                progress,
                preferences,
                account,
            )?);
            tracing::info!(host, "native host, overlay and service ready");
            Ok(())
        })
        .on_window_event(|win, event| {
            if win.label() == overlay::OVERLAY {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    // Never destroy the overlay independently; forward to main window close.
                    api.prevent_close();
                    if let Some(main) = win.get_webview_window(overlay::MAIN) {
                        let _ = main.close();
                    }
                }
                return;
            }
            if win.label() != overlay::MAIN {
                return;
            }
            match event {
                WindowEvent::Moved(_) | WindowEvent::Focused(true) => {
                    if let (Some(ui), Some(main)) = (
                        win.try_state::<overlay::PlayerUi>(),
                        win.get_webview_window(overlay::MAIN),
                    ) {
                        if ui.is_active() {
                            overlay::sync(&main);
                        }
                    }
                }
                WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                    if let (Some(host), Some(main)) = (
                        win.try_state::<VideoHost>(),
                        win.get_webview_window(overlay::MAIN),
                    ) {
                        window::layout_for_window(&main, host.0);
                    }
                    if let (Some(ui), Some(main)) = (
                        win.try_state::<overlay::PlayerUi>(),
                        win.get_webview_window(overlay::MAIN),
                    ) {
                        if ui.is_active() {
                            overlay::sync(&main);
                        }
                    }
                }
                WindowEvent::CloseRequested { api, .. } => {
                    if let Some(ov) = win.get_webview_window(overlay::OVERLAY) {
                        let _ = ov.hide();
                    }
                    if let Some(service) = win.try_state::<PlayerService>() {
                        api.prevent_close();
                        if service.begin_close() {
                            let requested = Instant::now();
                            let win = win.clone();
                            tauri::async_runtime::spawn_blocking(move || {
                                if let Some(main) = win.get_webview_window(overlay::MAIN) {
                                    let owner = window::owner_handle(&main);
                                    win.state::<window::Picker>().shutdown(owner);
                                }
                                if win.state::<PlayerService>().join().is_err() {
                                    tracing::error!("player worker panicked");
                                }
                                tracing::info!(
                                    elapsed_ms = requested.elapsed().as_millis() as u64,
                                    "worker joined before window destroy"
                                );
                                if let Err(e) = win.destroy() {
                                    tracing::error!(error=%e, "window destroy failed");
                                }
                            });
                        }
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_snapshot,
            commands::get_runtime_health,
            commands::catalog_search,
            commands::catalog_sources,
            commands::catalog_search_page,
            commands::catalog_cancel_request,
            commands::catalog_import_manifest,
            commands::catalog_clear_manifest,
            commands::catalog_subscribe_manifest,
            commands::catalog_refresh_manifest,
            commands::catalog_manifest_info,
            commands::webdav_get_status,
            commands::webdav_configure,
            commands::webdav_sync,
            commands::webdav_clear,
            commands::catalog_favorites_list,
            commands::catalog_favorite_set,
            commands::account_status,
            commands::account_qr_start,
            commands::account_qr_poll,
            commands::account_qr_cancel,
            commands::account_sync,
            commands::account_cloud_library,
            commands::account_logout,
            commands::catalog_detail,
            commands::catalog_rankings,
            commands::catalog_preload_series,
            commands::catalog_recommend_page,
            commands::catalog_recommend_mark_seen,
            commands::catalog_play_episode,
            commands::catalog_episode_qualities,
            commands::catalog_episode_danmaku,
            commands::catalog_episode_progress,
            commands::catalog_recently_watched,
            commands::library_list,
            commands::library_add_local,
            commands::library_remove,
            commands::library_play,
            commands::library_clear_history,
            commands::library_set_favorite,
            commands::local_poster_frame,
            commands::catalog_poster_frame,
            commands::set_catalog_visible,
            commands::player_present,
            commands::player_update_context,
            commands::player_dismiss,
            commands::get_player_context,
            commands::open_startup_media,
            commands::open_local,
            commands::stop,
            commands::set_paused,
            commands::seek_to,
            commands::player_preview_frame,
            commands::player_tracks,
            commands::player_select_track,
            commands::set_rate,
            commands::set_volume,
            commands::get_player_preferences,
            commands::set_player_auto_next,
            commands::open_https,
            commands::get_fullscreen,
            commands::set_fullscreen
        ])
        .run(tauri::generate_context!())
        .expect("failed to run HongGuoRust");
}
