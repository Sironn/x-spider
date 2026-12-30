// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod download_record;
mod network;
mod webdav;

use tauri::{LogicalSize, Manager, PhysicalPosition};
use tauri_plugin_window_state::{Builder as WindowStateBuilder, StateFlags};

const MIN_WIDTH: f64 = 760.0;
const MIN_HEIGHT: f64 = 540.0;
const SCREEN_WIDTH_RATIO: f64 = 0.7;
const SCREEN_HEIGHT_RATIO: f64 = 0.8;

fn has_saved_window_state(app: &tauri::App) -> bool {
    app.path_resolver()
        .app_config_dir()
        .map(|dir| dir.join(".window-state").exists())
        .unwrap_or(false)
}

fn main() {
    tauri::Builder::default()
        .manage(download_record::DownloadRecordState::new())
        .plugin(
            WindowStateBuilder::default()
                .with_state_flags(StateFlags::SIZE)
                .build(),
        )
        .setup(|app| {
            let window = app.get_window("main").expect("main window not found");
            let mut sized_by_screen = false;
            if !has_saved_window_state(app) {
                if let Some(monitor) = window.primary_monitor()? {
                    let scale = monitor.scale_factor();
                    let logical_width = monitor.size().width as f64 / scale;
                    let logical_height = monitor.size().height as f64 / scale;
                    let width = (logical_width * SCREEN_WIDTH_RATIO).max(MIN_WIDTH);
                    let height = (logical_height * SCREEN_HEIGHT_RATIO).max(MIN_HEIGHT);
                    window.set_size(LogicalSize::new(width, height))?;

                    let outer = window.outer_size()?;
                    let monitor_pos = monitor.position();
                    let x =
                        monitor_pos.x + (monitor.size().width as i32 - outer.width as i32) / 2;
                    let y =
                        monitor_pos.y + (monitor.size().height as i32 - outer.height as i32) / 2;
                    window.set_position(PhysicalPosition::new(x, y))?;
                    sized_by_screen = true;
                }
            }
            if !sized_by_screen {
                window.center()?;
            }
            window.show()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
          network::network_fetch,
          network::network_get_system_proxy_url,
          network::network_check_connection,
          download_record::download_record_exists,
          download_record::download_record_upsert,
          download_record::download_record_search,
          download_record::download_record_delete,
          download_record::download_record_export,
          download_record::download_record_import,
          webdav::webdav_test,
          webdav::webdav_file_exists,
          webdav::webdav_upload,
          webdav::webdav_download,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
