//! Smoke steps for the engine's security and plumbing: renderers run in
//! Chromium's sandbox.

use super::{schedule, Smoke};
use crate::app::{App, Target};

pub const FIRST: usize = 640;
pub const LAST: usize = 679;

pub fn step(app: &mut App, _target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    match n {
        640 => {
            // Renderers run at untrusted integrity (Chromium's renderer
            // policy); an unsandboxed one would be at the browser's medium.
            #[cfg(windows)]
            {
                let levels = child_integrity_levels();
                let untrusted = levels.iter().filter(|&&l| l == 0).count();
                smoke.check("renderer processes run in the sandbox", untrusted >= 2, format!("child integrity levels {levels:x?}"));
            }
            schedule(app, super::real_input::FIRST, 100);
        }
        _ => return Some(1),
    }
    None
}

/// The mandatory integrity level (the RID: 0 untrusted, 0x1000 low,
/// 0x2000 medium) of each process this one started.
#[cfg(windows)]
fn child_integrity_levels() -> Vec<u32> {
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
