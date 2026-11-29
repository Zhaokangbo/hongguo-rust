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
// Linux Implementation (X11 / XWayland dedicated child window + GTK3 file dialog)
// ============================================================================

#[cfg(target_os = "linux")]
mod imp {
    use super::{PickKind, Picker};
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use std::ffi::{c_char, c_int, c_uint, c_ulong, c_void};
    use std::path::PathBuf;
    use std::ptr::null;
    use std::sync::{Mutex, OnceLock};
    use tauri::WebviewWindow;

    #[link(name = "X11")]
    extern "C" {
        fn XOpenDisplay(display_name: *const c_char) -> *mut c_void;
        fn XDefaultScreen(display: *mut c_void) -> c_int;
        fn XBlackPixel(display: *mut c_void, screen_number: c_int) -> c_ulong;
        fn XCreateSimpleWindow(
            display: *mut c_void,
            parent: c_ulong,
            x: c_int,
            y: c_int,
            width: c_uint,
            height: c_uint,
            border_width: c_uint,
            border: c_ulong,
            background: c_ulong,
        ) -> c_ulong;
        fn XMoveResizeWindow(
            display: *mut c_void,
            w: c_ulong,
            x: c_int,
            y: c_int,
            width: c_uint,
            height: c_uint,
        ) -> c_int;
        fn XMapRaised(display: *mut c_void, w: c_ulong) -> c_int;
        fn XUnmapWindow(display: *mut c_void, w: c_ulong) -> c_int;
        fn XSync(display: *mut c_void, discard: c_int) -> c_int;
    }

    struct X11Display(*mut c_void);

    // Access to the X11 Display connection is strictly serialized behind a Mutex.
    unsafe impl Send for X11Display {}

    fn x11_display() -> &'static Mutex<Option<X11Display>> {
        static DISPLAY: OnceLock<Mutex<Option<X11Display>>> = OnceLock::new();
        DISPLAY.get_or_init(|| {
            let dpy = unsafe { XOpenDisplay(null()) };
            Mutex::new(if dpy.is_null() {
                None
            } else {
                Some(X11Display(dpy))
            })
        })
    }

    pub fn apply_dark_titlebar(_window: &WebviewWindow) {}

    pub fn create(window: &WebviewWindow) -> Result<isize, String> {
        let handle = window.window_handle().map_err(|e| e.to_string())?;
        let parent_xid = match handle.as_raw() {
            RawWindowHandle::Xlib(h) => h.window as c_ulong,
            RawWindowHandle::Xcb(h) => h.window.get() as c_ulong,
            // Pure Wayland (when user explicitly sets GDK_BACKEND=wayland or no XWayland):
            // return 0 so libmpv falls back to a native Wayland surface instead of failing.
            _ => return Ok(0),
        };
        if parent_xid == 0 {
            return Ok(0);
        }
        let guard = x11_display()
            .lock()
            .map_err(|_| "x11 display lock poisoned")?;
        let Some(dpy) = guard.as_ref() else {
            return Ok(0);
        };
        let (width, height) = window
            .inner_size()
            .map(|s| (s.width.max(1), s.height.max(1)))
            .unwrap_or((1, 1));
        let child_xid = unsafe {
            let screen = XDefaultScreen(dpy.0);
            let black = XBlackPixel(dpy.0, screen);
            let child =
                XCreateSimpleWindow(dpy.0, parent_xid, 0, 0, width, height, 0, black, black);
            // Synchronously commit creation before libmpv opens its own X11 connection.
            XSync(dpy.0, 0);
            child
        };
        if child_xid == 0 {
            return Err("Failed to create X11 video child window".into());
        }
        Ok(child_xid as isize)
    }

    pub fn layout_for_window(window: &WebviewWindow, host: isize) {
        if host == 0 {
            return;
        }
        let Ok(size) = window.inner_size() else {
            return;
        };
        let Ok(guard) = x11_display().lock() else {
            return;
        };
        let Some(dpy) = guard.as_ref() else {
            return;
        };
        unsafe {
            XMoveResizeWindow(
                dpy.0,
                host as c_ulong,
                0,
                0,
                size.width.max(1),
                size.height.max(1),
            );
            XSync(dpy.0, 0);
        }
    }

    pub fn set_video_visible(host: isize, visible: bool) {
        if host == 0 {
            return;
        }
        let Ok(guard) = x11_display().lock() else {
            return;
        };
        let Some(dpy) = guard.as_ref() else {
            return;
        };
        unsafe {
            if visible {
                XMapRaised(dpy.0, host as c_ulong);
            } else {
                XUnmapWindow(dpy.0, host as c_ulong);
            }
            XSync(dpy.0, 0);
        }
    }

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

// ============================================================================
// macOS Implementation (AppKit NSView + native NSOpenPanel)
// ============================================================================

#[cfg(target_os = "macos")]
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
