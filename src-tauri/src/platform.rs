//! Cross-platform OS primitives (Windows, macOS, Linux).
//! Windows keeps its native Win32 implementations unchanged; macOS and Linux use
//! POSIX / XDG / Apple standard paths, atomic rename, `/dev/urandom` and `0o600` permissions.

use std::path::{Path, PathBuf};

/// Primary persistent application data directory:
/// - Windows: `%LOCALAPPDATA%\HongGuoRust`
/// - macOS:   `$HOME/Library/Application Support/HongGuoRust`
/// - Linux:   `$XDG_DATA_HOME/HongGuoRust` or `$HOME/.local/share/HongGuoRust`
pub fn app_data_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("LOCALAPPDATA").map(|root| PathBuf::from(root).join("HongGuoRust"))
    }
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME").map(|home| {
            PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join("HongGuoRust")
        })
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(xdg).join("HongGuoRust"));
        }
        std::env::var_os("HOME").map(|home| {
            PathBuf::from(home)
                .join(".local")
                .join("share")
                .join("HongGuoRust")
        })
    }
}

pub fn app_data_dir_or_temp() -> PathBuf {
    app_data_dir().unwrap_or_else(|| std::env::temp_dir().join("HongGuoRust"))
}

/// Atomically replace `target` with `pending` (already synced to disk).
pub fn atomic_replace(pending: &Path, target: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };
        let src: Vec<u16> = pending.as_os_str().encode_wide().chain(Some(0)).collect();
        let dst: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
        if unsafe {
            MoveFileExW(
                src.as_ptr(),
                dst.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error().to_string());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        std::fs::rename(pending, target).map_err(|e| e.to_string())
    }
}

/// Restrict a sensitive file to owner-only read/write (`0o600`) on Unix.
pub fn set_owner_only_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

/// Fill `buf` with cryptographically strong OS random bytes.
pub fn fill_os_random(buf: &mut [u8]) -> bool {
    if buf.is_empty() {
        return true;
    }
    #[cfg(windows)]
    {
        #[link(name = "advapi32")]
        extern "system" {
            #[link_name = "SystemFunction036"]
            fn rtl_gen_random(buffer: *mut u8, length: u32) -> u8;
        }
        unsafe { rtl_gen_random(buf.as_mut_ptr(), buf.len() as u32) != 0 }
    }
    #[cfg(unix)]
    {
        use std::io::Read;
        std::fs::File::open("/dev/urandom")
            .and_then(|mut f| f.read_exact(buf))
            .is_ok()
    }
}

/// `libmpv` strictly requires `LC_NUMERIC` to be `"C"` before `mpv_create()`.
/// GTK3 on Linux (and AppKit on macOS) sets the process locale from the user's
/// environment (e.g. `zh_CN.UTF-8`), which causes `mpv_initialize()` to fail
/// with `MPV_ERROR_UNSUPPORTED`.
pub fn ensure_c_numeric_locale() {
    #[cfg(unix)]
    {
        #[cfg(target_os = "linux")]
        const LC_NUMERIC: std::ffi::c_int = 1;
        #[cfg(target_os = "macos")]
        const LC_NUMERIC: std::ffi::c_int = 4;
        extern "C" {
            fn setlocale(
                category: std::ffi::c_int,
                locale: *const std::ffi::c_char,
            ) -> *mut std::ffi::c_char;
        }
        unsafe {
            setlocale(LC_NUMERIC, b"C\0".as_ptr().cast());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn os_random_fills_nonzero_bytes_and_atomic_replace_works() {
        let mut buf = [0u8; 32];
        assert!(fill_os_random(&mut buf));
        assert!(buf.iter().any(|&b| b != 0));

        let dir = std::env::temp_dir().join(format!("hgr-platform-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let pending = dir.join("a.pending");
        let target = dir.join("a.json");
        std::fs::write(&pending, b"ok").unwrap();
        atomic_replace(&pending, &target).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"ok");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn numeric_locale_is_reset_to_c_for_libmpv() {
        ensure_c_numeric_locale();
        #[cfg(target_os = "linux")]
        const LC_NUMERIC: std::ffi::c_int = 1;
        #[cfg(target_os = "macos")]
        const LC_NUMERIC: std::ffi::c_int = 4;
        extern "C" {
            fn setlocale(
                category: std::ffi::c_int,
                locale: *const std::ffi::c_char,
            ) -> *mut std::ffi::c_char;
        }
        let ptr = unsafe { setlocale(LC_NUMERIC, std::ptr::null()) };
        assert!(!ptr.is_null());
        let current = unsafe { std::ffi::CStr::from_ptr(ptr) }
            .to_string_lossy()
            .into_owned();
        assert!(
            current == "C" || current == "POSIX",
            "expected C/POSIX LC_NUMERIC, got {current}"
        );
    }
}
