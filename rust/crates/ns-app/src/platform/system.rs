//! What the system says about the machine and the process: memory pressure,
//! a running screen reader, the console's quit signals, and (for the smoke
//! run's sandbox check) the integrity level of the processes this one started.

/// The share of physical memory in use (%), where the OS says.
#[cfg(windows)]
pub fn memory_load() -> Option<u32> {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut m = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
    // SAFETY: a sized out-structure.
    match unsafe { GlobalMemoryStatusEx(&mut m) } {
        Ok(()) => Some(m.dwMemoryLoad),
        Err(e) => {
            log::warn!("tab-sleep: memory status: {e}");
            None
        }
    }
}

#[cfg(not(windows))]
pub fn memory_load() -> Option<u32> {
    None
}

/// How long ago (ms) the OS created this process: before `main` it loaded
/// the executable and the engine's libraries, which a cold disk makes slow.
#[cfg(windows)]
pub fn process_age_ms() -> Option<f64> {
    use windows::Win32::{
        Foundation::FILETIME,
        System::{SystemInformation::GetSystemTimeAsFileTime, Threading::{GetCurrentProcess, GetProcessTimes}},
    };
    let (mut created, mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
    // SAFETY: this process's own handle and sized out-structures.
    unsafe { GetProcessTimes(GetCurrentProcess(), &mut created, &mut exited, &mut kernel, &mut user) }.ok()?;
    // SAFETY: no arguments.
    let now = unsafe { GetSystemTimeAsFileTime() };
    let ticks = |f: FILETIME| ((f.dwHighDateTime as u64) << 32) | f.dwLowDateTime as u64;
    // 100-nanosecond ticks.
    Some(ticks(now).saturating_sub(ticks(created)) as f64 / 10_000.0)
}

#[cfg(not(windows))]
pub fn process_age_ms() -> Option<f64> {
    None
}

/// Whether a screen reader says it is running (Windows' SPI_GETSCREENREADER).
#[cfg(windows)]
pub fn screen_reader_on() -> bool {
    use windows::{
        core::BOOL,
        Win32::UI::WindowsAndMessaging::{SystemParametersInfoW, SPI_GETSCREENREADER, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS},
    };
    let mut on = BOOL::default();
    let ok = unsafe { SystemParametersInfoW(SPI_GETSCREENREADER, 0, Some(&mut on as *mut BOOL as _), SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0)) };
    ok.is_ok() && on.as_bool()
}

#[cfg(not(windows))]
pub fn screen_reader_on() -> bool {
    false
}

/// The handler [`on_console_event`] installed.
#[cfg(windows)]
static CONSOLE: std::sync::OnceLock<fn(u32) -> bool> = std::sync::OnceLock::new();

#[cfg(windows)]
unsafe extern "system" fn console_trampoline(kind: u32) -> windows::core::BOOL {
    CONSOLE.get().is_some_and(|f| f(kind)).into()
}

/// Call `f` with each console control event (Ctrl+C 0, Ctrl+Break 1, the
/// console closing 2, log-off 5, shutdown 6) on a thread the system starts;
/// `f` says whether it handled it. Windows ends the process when `f` returns
/// for the last three (or ~5 s after they arrive). Once per process.
#[cfg(windows)]
pub fn on_console_event(f: fn(u32) -> bool) -> Result<(), String> {
    CONSOLE.set(f).map_err(|_| "a console handler is already installed".to_string())?;
    // SAFETY: the trampoline only calls `f`.
    unsafe { windows::Win32::System::Console::SetConsoleCtrlHandler(Some(console_trampoline), true) }.map_err(|e| e.to_string())
}

/// The mandatory integrity level (the RID: 0 untrusted, 0x1000 low,
/// 0x2000 medium) of each process this one started.
#[cfg(windows)]
#[cfg(feature = "dev")]
pub fn child_integrity_levels() -> Vec<u32> {
    use windows::Win32::{
        Foundation::{CloseHandle, HANDLE},
        Security::{GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel, TOKEN_MANDATORY_LABEL, TOKEN_QUERY},
        System::{
            Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS},
            Threading::{OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION},
        },
    };
    let me = std::process::id();
    let mut out = Vec::new();
    unsafe {
        let snap = match CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
            Ok(s) => s,
            Err(e) => {
                log::warn!("smoke: process snapshot: {e}");
                return out;
            }
        };
        let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut more = Process32FirstW(snap, &mut entry).is_ok();
        while more {
            if entry.th32ParentProcessID == me {
                let level = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, entry.th32ProcessID).ok().and_then(|p| {
                    let mut token = HANDLE::default();
                    let ok = OpenProcessToken(p, TOKEN_QUERY, &mut token).is_ok();
                    let _ = CloseHandle(p);
                    if !ok {
                        return None;
                    }
                    let mut buf = [0u8; 256];
                    let mut len = 0;
                    let got = GetTokenInformation(token, TokenIntegrityLevel, Some(buf.as_mut_ptr().cast()), buf.len() as u32, &mut len).is_ok();
                    let _ = CloseHandle(token);
                    if !got {
                        return None;
                    }
                    let label = &*(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL);
                    let sid = label.Label.Sid;
                    let count = *GetSidSubAuthorityCount(sid);
                    Some(*GetSidSubAuthority(sid, count as u32 - 1))
                });
                match level {
                    Some(l) => out.push(l),
                    None => log::warn!("smoke: cannot read the integrity level of process {}", entry.th32ProcessID),
                }
            }
            more = Process32NextW(snap, &mut entry).is_ok();
        }
        let _ = CloseHandle(snap);
    }
    out
}
