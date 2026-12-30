// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod download_record;
mod network;
mod webdav;

use tauri::{LogicalSize, Manager, Monitor, PhysicalPosition};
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

fn current_monitor(window: &tauri::Window) -> tauri::Result<Option<Monitor>> {
    match window.current_monitor()? {
        Some(monitor) => Ok(Some(monitor)),
        None => window.primary_monitor(),
    }
}

// 可用工作区（不含任务栏/程序坞/菜单栏），单位统一为物理像素 (x, y, w, h)
fn work_area(window: &tauri::Window) -> Option<(f64, f64, f64, f64)> {
    #[cfg(windows)]
    {
        use std::mem;
        use windows_sys::Win32::Graphics::Gdi::{
            GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
        };

        let hwnd = window.hwnd().ok()?.0 as isize;
        let hmonitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
        if hmonitor == 0 {
            return None;
        }
        let mut info: MONITORINFO = unsafe { mem::zeroed() };
        info.cbSize = mem::size_of::<MONITORINFO>() as u32;
        if unsafe { GetMonitorInfoW(hmonitor, &mut info) } == 0 {
            return None;
        }
        let rc = info.rcWork;
        return Some((
            rc.left as f64,
            rc.top as f64,
            (rc.right - rc.left) as f64,
            (rc.bottom - rc.top) as f64,
        ));
    }

    #[cfg(target_os = "macos")]
    {
        use cocoa::appkit::NSScreen;
        use cocoa::base::{id, nil};
        use cocoa::foundation::NSArray;

        let monitor = current_monitor(window).ok().flatten()?;
        let scale = monitor.scale_factor();
        let (mx, my, mw, mh) = (
            monitor.position().x,
            monitor.position().y,
            monitor.size().width as i32,
            monitor.size().height as i32,
        );

        unsafe {
            // Cocoa 坐标原点在主屏左下角，需换算成全局左上角坐标并转成物理像素
            let screens: id = NSScreen::screens(nil);
            let count = screens.count();
            if count == 0 {
                return None;
            }
            let main_frame = NSScreen::frame(NSScreen::mainScreen(nil));
            let main_height = main_frame.size.height;

            for i in 0..count {
                let screen: id = screens.objectAtIndex(i);
                if screen.is_null() {
                    continue;
                }
                let frame = screen.frame();
                let fx = frame.origin.x;
                let fw = frame.size.width;
                let fh = frame.size.height;
                let fy = main_height - (frame.origin.y + fh);

                if (fx * scale - mx as f64).abs() < 4.0
                    && (fy * scale - my as f64).abs() < 4.0
                    && (fw * scale - mw as f64).abs() < 4.0
                    && (fh * scale - mh as f64).abs() < 4.0
                {
                    let vis = screen.visibleFrame();
                    let vy = main_height - (vis.origin.y + vis.size.height);
                    return Some((
                        vis.origin.x * scale,
                        vy * scale,
                        vis.size.width * scale,
                        vis.size.height * scale,
                    ));
                }
            }
            None
        }
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = window;
        None
    }
}

fn work_area_or_monitor(window: &tauri::Window, monitor: &Monitor) -> (f64, f64, f64, f64) {
    if let Some(area) = work_area(window) {
        return area;
    }
    // 兜底：取不到工作区时退回整块屏幕
    (
        monitor.position().x as f64,
        monitor.position().y as f64,
        monitor.size().width as f64,
        monitor.size().height as f64,
    )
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
            if let Some(monitor) = current_monitor(&window)? {
                let scale = monitor.scale_factor();
                let (wx, wy, ww, wh) = work_area_or_monitor(&window, &monitor);

                if !has_saved_window_state(app) {
                    let logical_width = ww / scale;
                    let logical_height = wh / scale;
                    let width = (logical_width * SCREEN_WIDTH_RATIO)
                        .max(MIN_WIDTH)
                        .min(logical_width);
                    let height = (logical_height * SCREEN_HEIGHT_RATIO)
                        .max(MIN_HEIGHT)
                        .min(logical_height);
                    window.set_size(LogicalSize::new(width, height))?;
                }

                let outer = window.outer_size()?;
                let ow = outer.width as f64;
                let oh = outer.height as f64;
                let x = if ww > ow { wx + (ww - ow) / 2.0 } else { wx };
                let y = if wh > oh { wy + (wh - oh) / 2.0 } else { wy };
                window.set_position(PhysicalPosition::new(
                    x.round() as i32,
                    y.round() as i32,
                ))?;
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
