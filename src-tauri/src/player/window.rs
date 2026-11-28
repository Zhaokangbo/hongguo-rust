//! Cross-platform native video host window & file picker.
//! - Windows: native Win32 dark titlebar (DWM), child STATIC HWND, `GetOpenFileNameW`.
//! - macOS:   AppKit `NSView*` host handle via `raw-window-handle`, native `rfd` NSOpenPanel.
//! - Linux:   X11 XID host handle (or native Wayland fallback when `wid == 0`), GTK3 `rfd` dialog.

use std::path::PathBuf;
use std::sync::{Condvar, Mutex};
use tauri::WebviewWindow;

#[derive(Clone, Copy)]
enum PickKind {
    Mp4,
    Video,
    Manifest,
}

#[derive(Default)]
struct PickerState {
    active: bool,
    closing: bool,
}

#[derive(Default)]
pub struct Picker {
    state: Mutex<PickerState>,
    returned: Condvar,
}

impl Picker {
    pub fn choose(&self, parent: isize) -> Result<Option<PathBuf>, String> {
        self.choose_filtered(parent, PickKind::Mp4)
    }

    pub fn choose_video(&self, parent: isize) -> Result<Option<PathBuf>, String> {
        self.choose_filtered(parent, PickKind::Video)
    }

    pub fn choose_manifest(&self, parent: isize) -> Result<Option<PathBuf>, String> {
        self.choose_filtered(parent, PickKind::Manifest)
    }

    fn choose_filtered(&self, parent: isize, kind: PickKind) -> Result<Option<PathBuf>, String> {
        {
            let mut state = self.state.lock().unwrap();
            if state.closing || state.active {
                return Err("File picker unavailable".into());
            }
            state.active = true;
        }
        let result = imp::pick(parent, kind);
        self.state.lock().unwrap().active = false;
        self.returned.notify_all();
        result
    }

    pub fn shutdown(&self, parent: isize) {
        imp::shutdown_picker(self, parent);
    }
}

pub fn apply_dark_titlebar(window: &WebviewWindow) {
    imp::apply_dark_titlebar(window);
}

pub fn create(window: &WebviewWindow) -> Result<isize, String> {
    imp::create(window)
}

pub fn layout_for_window(window: &WebviewWindow, host: isize) {
    imp::layout_for_window(window, host);
}

pub fn set_video_visible(host: isize, visible: bool) {
    imp::set_video_visible(host, visible);
}

pub fn owner_handle(window: &WebviewWindow) -> isize {
    imp::owner_handle(window)
}

// ============================================================================
// Windows Win32 Implementation
// ============================================================================

#[cfg(windows)]
mod imp {
    use super::{PickKind, Picker};
    use std::ffi::{c_void, OsString};
    use std::os::windows::ffi::OsStringExt;
    use std::path::PathBuf;
    use std::ptr::null_mut;
    use std::time::Duration;
    use tauri::WebviewWindow;
    use windows_sys::Win32::Foundation::{HWND, RECT};
    use windows_sys::Win32::UI::Controls::Dialogs::{
        CommDlgExtendedError, GetOpenFileNameW, OFN_FILEMUSTEXIST, OFN_NOCHANGEDIR,
        OFN_PATHMUSTEXIST, OPENFILENAMEW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, GetClientRect, SetWindowPos, ShowWindow, HWND_TOP, SWP_NOACTIVATE,
        SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_HIDE, WS_CHILD, WS_CLIPCHILDREN,
        WS_CLIPSIBLINGS, WS_VISIBLE,
    };

    const SS_BLACKRECT: u32 = 0x0000_0004;

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: HWND,
            dw_attribute: u32,
            pv_attribute: *const c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    pub fn apply_dark_titlebar(window: &WebviewWindow) {
        let Ok(hwnd) = window.hwnd() else {
            return;
        };
        let hwnd = hwnd.0;
        let dark_mode: u32 = 1;
        // Win32 COLORREF is 0x00BBGGRR: #141414 caption, #D8D8D8 text, #242424 border.
        let caption_color: u32 = 0x0014_1414;
        let text_color: u32 = 0x00D8_D8D8;
        let border_color: u32 = 0x0024_2424;
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                20,
                (&dark_mode as *const u32).cast(),
                std::mem::size_of::<u32>() as u32,
            );
            let _ = DwmSetWindowAttribute(
                hwnd,
                19,
                (&dark_mode as *const u32).cast(),
                std::mem::size_of::<u32>() as u32,
            );
            let _ = DwmSetWindowAttribute(
                hwnd,
                35,
                (&caption_color as *const u32).cast(),
                std::mem::size_of::<u32>() as u32,
            );
            let _ = DwmSetWindowAttribute(
                hwnd,
                36,
                (&text_color as *const u32).cast(),
                std::mem::size_of::<u32>() as u32,
            );
            let _ = DwmSetWindowAttribute(
                hwnd,
                34,
                (&border_color as *const u32).cast(),
                std::mem::size_of::<u32>() as u32,
            );
        }
    }

    pub fn create(window: &WebviewWindow) -> Result<isize, String> {
        let parent = window.hwnd().map_err(|e| e.to_string())?.0;
        let host = unsafe {
            CreateWindowExW(
                0,
                windows_sys::w!("STATIC"),
                windows_sys::w!("HongGuoRust video"),
                WS_CHILD | WS_VISIBLE | WS_CLIPCHILDREN | WS_CLIPSIBLINGS | SS_BLACKRECT,
                0,
                0,
                1,
                1,
                parent,
                null_mut(),
                null_mut(),
                null_mut(),
            )
        };
        if host.is_null() {
            return Err(std::io::Error::last_os_error().to_string());
        }
        layout(parent, host as isize);
        Ok(host as isize)
    }

    fn layout(parent: HWND, host: isize) {
        let mut rect = RECT::default();
        if unsafe { GetClientRect(parent, &mut rect) } == 0 {
            return;
        }
        unsafe {
            SetWindowPos(
                host as HWND,
                HWND_TOP,
                0,
                0,
                (rect.right - rect.left).max(1),
                (rect.bottom - rect.top).max(1),
                SWP_NOACTIVATE,
            );
        }
    }

    pub fn layout_for_window(window: &WebviewWindow, host: isize) {
        if let Ok(hwnd) = window.hwnd() {
            layout(hwnd.0, host);
        }
    }

    pub fn set_video_visible(host: isize, visible: bool) {
        unsafe {
            if visible {
                SetWindowPos(
                    host as HWND,
                    HWND_TOP,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
            } else {
                ShowWindow(host as HWND, SW_HIDE);
            }
        }
    }

    pub fn owner_handle(window: &WebviewWindow) -> isize {
        window.hwnd().map(|h| h.0 as isize).unwrap_or(0)
    }

    pub fn shutdown_picker(picker: &Picker, parent: isize) {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetClassNameW, GetLastActivePopup, GetWindow, PostMessageW, GW_OWNER, WM_CLOSE,
        };
        let parent = parent as HWND;
        let mut state = picker.state.lock().unwrap();
        state.closing = true;
        while state.active {
            unsafe {
                let dialog = GetLastActivePopup(parent);
                let mut class = [0u16; 32];
                let len = GetClassNameW(dialog, class.as_mut_ptr(), class.len() as i32);
                if dialog != parent
                    && GetWindow(dialog, GW_OWNER) == parent
                    && String::from_utf16_lossy(&class[..len as usize]) == "#32770"
                {
                    PostMessageW(dialog, WM_CLOSE, 0, 0);
                }
            }
            state = picker
                .returned
                .wait_timeout(state, Duration::from_millis(40))
                .unwrap()
                .0;
        }
    }

    pub fn pick(parent: isize, kind: PickKind) -> Result<Option<PathBuf>, String> {
        let mut buffer = vec![0u16; 32768];
        let filter: Vec<_> = match kind {
            PickKind::Manifest => "JSON manifest\0*.json\0\0".encode_utf16().collect(),
            PickKind::Mp4 => "MP4 video\0*.mp4\0\0".encode_utf16().collect(),
            PickKind::Video => "Video files\0*.mp4;*.mkv;*.mov;*.m4v;*.webm;*.avi;*.flv;*.ts\0\0"
                .encode_utf16()
                .collect(),
        };
        let mut dialog = OPENFILENAMEW::default();
        dialog.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
        dialog.hwndOwner = parent as HWND;
        dialog.lpstrFilter = filter.as_ptr();
        dialog.lpstrFile = buffer.as_mut_ptr();
        dialog.nMaxFile = buffer.len() as u32;
        dialog.Flags = OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR;
        if unsafe { GetOpenFileNameW(&mut dialog) } == 0 {
            let code = unsafe { CommDlgExtendedError() };
            return if code == 0 {
                Ok(None)
            } else {
                Err(format!("File dialog error {code}"))
            };
        }
        let len = buffer
            .iter()
            .position(|&c| c == 0)
            .ok_or("Unterminated file path")?;
        Ok(Some(OsString::from_wide(&buffer[..len]).into()))
    }
}

// ============================================================================
// macOS & Linux Implementation
// ============================================================================

#[cfg(not(windows))]
mod imp {
    use super::{PickKind, Picker};
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use std::path::PathBuf;
    use tauri::WebviewWindow;

    pub fn apply_dark_titlebar(_window: &WebviewWindow) {}

    pub fn create(window: &WebviewWindow) -> Result<isize, String> {
        let handle = window.window_handle().map_err(|e| e.to_string())?;
        let wid = match handle.as_raw() {
            RawWindowHandle::AppKit(h) => h.ns_view.as_ptr() as isize,
            RawWindowHandle::Xlib(h) => h.window as isize,
            RawWindowHandle::Xcb(h) => h.window.get() as isize,
            // Pure Wayland does not support `libmpv` wid embedding; return 0 so
            // `Engine::load` opens a native Wayland mpv surface instead of failing.
            _ => 0,
        };
        Ok(wid)
    }

    pub fn layout_for_window(_window: &WebviewWindow, _host: isize) {}

    pub fn set_video_visible(_host: isize, _visible: bool) {}

    pub fn owner_handle(_window: &WebviewWindow) -> isize {
        0
    }

    pub fn shutdown_picker(picker: &Picker, _parent: isize) {
        if let Ok(mut state) = picker.state.lock() {
            state.closing = true;
        }
    }

    pub fn pick(_parent: isize, kind: PickKind) -> Result<Option<PathBuf>, String> {
        let dialog = match kind {
            PickKind::Manifest => rfd::FileDialog::new().add_filter("JSON manifest", &["json"]),
            PickKind::Mp4 => rfd::FileDialog::new().add_filter("MP4 video", &["mp4"]),
            PickKind::Video => rfd::FileDialog::new().add_filter(
                "Video files",
                &["mp4", "mkv", "mov", "m4v", "webm", "avi", "flv", "ts"],
            ),
        };
        Ok(dialog.pick_file())
    }
}
