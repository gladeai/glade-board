//! Minimal Windows GUI-subsystem (`windows_subsystem = "windows"`) launcher
//! for `glade-board` background supervision.
//!
//! Because `glade-board.exe` is a console-subsystem CLI, Windows Task Scheduler
//! allocates a visible blank console window when starting it directly under an
//! interactive logon (`LogonType = Interactive`). Launching this sibling
//! `glade-boardw.exe` instead avoids creating any console window at all, while
//! forwarding all arguments to sibling `glade-board.exe` with
//! `CREATE_NO_WINDOW`, `GLADE_BOARD_HEADLESS=1`, and a Windows Job Object
//! (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) so stopping the scheduled task tears
//! down the entire supervised process tree cleanly.
#![cfg_attr(windows, windows_subsystem = "windows")]

use std::{
    env,
    ffi::OsString,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

fn sibling_board_binary(current_exe: &Path) -> Option<PathBuf> {
    let dir = current_exe.parent()?;
    let name = if cfg!(windows) {
        "glade-board.exe"
    } else {
        "glade-board"
    };
    let candidate = dir.join(name);
    if candidate.is_file() {
        Some(candidate)
    } else {
        None
    }
}

#[cfg(windows)]
mod win_job {
    use std::{
        ffi::c_void,
        mem::size_of,
        os::windows::io::AsRawHandle,
        process::Child,
        ptr,
    };

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[cfg(target_pointer_width = "64")]
    const _: () = assert!(size_of::<JobObjectExtendedLimitInformation>() == 144);

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(
            lp_job_attributes: *const c_void,
            lp_name: *const u16,
        ) -> *mut c_void;
        fn SetInformationJobObject(
            h_job: *mut c_void,
            job_object_information_class: u32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(h_job: *mut c_void, h_process: *mut c_void) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    pub struct KillOnCloseJob(*mut c_void);

    impl KillOnCloseJob {
        /// Create an anonymous Job Object configured with `KILL_ON_JOB_CLOSE`
        /// and attach `child` to it on a best-effort basis.
        pub fn attach(child: &Child) -> Option<Self> {
            unsafe {
                let job = CreateJobObjectW(ptr::null(), ptr::null());
                if job.is_null() {
                    return None;
                }
                let mut info = JobObjectExtendedLimitInformation::default();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    job,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&info as *const JobObjectExtendedLimitInformation).cast::<c_void>(),
                    size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok == 0 {
                    CloseHandle(job);
                    return None;
                }
                let assigned = AssignProcessToJobObject(job, child.as_raw_handle());
                if assigned == 0 {
                    CloseHandle(job);
                    return None;
                }
                Some(Self(job))
            }
        }
    }

    impl Drop for KillOnCloseJob {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }
}

fn run(current_exe: &Path, args: &[OsString]) -> Result<i32, String> {
    let target = sibling_board_binary(current_exe).ok_or_else(|| {
        format!(
            "sibling glade-board binary not found next to {}",
            current_exe.display()
        )
    })?;

    let mut cmd = Command::new(&target);
    cmd.args(args)
        .env("GLADE_BOARD_HEADLESS", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn {}: {e}", target.display()))?;

    #[cfg(windows)]
    let _job = win_job::KillOnCloseJob::attach(&child);

    let status = child
        .wait()
        .map_err(|e| format!("failed waiting on {}: {e}", target.display()))?;
    Ok(status.code().unwrap_or(1))
}

fn main() {
    let current_exe = env::current_exe().unwrap_or_else(|_| PathBuf::from("glade-boardw"));
    let args: Vec<OsString> = env::args_os().skip(1).collect();
    match run(&current_exe, &args) {
        Ok(code) => std::process::exit(code),
        Err(_) => std::process::exit(1),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn resolves_sibling_glade_board_binary() {
        let dir = env::temp_dir().join(format!("glade-boardw-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let bin_name = if cfg!(windows) {
            "glade-board.exe"
        } else {
            "glade-board"
        };
        let board_bin = dir.join(bin_name);
        let wrapper_bin = dir.join(if cfg!(windows) {
            "glade-boardw.exe"
        } else {
            "glade-boardw"
        });
        assert_eq!(sibling_board_binary(&wrapper_bin), None);
        fs::write(&board_bin, b"stub").unwrap();
        assert_eq!(sibling_board_binary(&wrapper_bin), Some(board_bin));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn compiled_windows_binary_uses_gui_subsystem() {
        // Verify the compiled `glade-boardw.exe` binary itself declares
        // IMAGE_SUBSYSTEM_WINDOWS_GUI (2) in its PE Optional Header so Windows
        // Task Scheduler never opens a console window.
        let exe = env::current_exe().unwrap();
        let bin = exe
            .parent()
            .and_then(|p| p.parent())
            .map(|p| p.join("glade-boardw.exe"))
            .filter(|p| p.is_file());
        let Some(bin_path) = bin else {
            // `cargo test --lib` or nextest may not have built the binary target yet.
            return;
        };
        let bytes = fs::read(&bin_path).unwrap();
        assert!(bytes.len() > 0x40 && &bytes[0..2] == b"MZ", "valid DOS header");
        let pe_offset =
            u32::from_le_bytes(bytes[0x3c..0x40].try_into().unwrap()) as usize;
        assert_eq!(&bytes[pe_offset..pe_offset + 4], b"PE\0\0", "valid PE signature");
        let opt_offset = pe_offset + 24;
        // Subsystem is at offset 68 inside PE32 / PE32+ Optional Header.
        let subsystem =
            u16::from_le_bytes(bytes[opt_offset + 68..opt_offset + 70].try_into().unwrap());
        assert_eq!(
            subsystem, 2,
            "glade-boardw.exe must use IMAGE_SUBSYSTEM_WINDOWS_GUI (2), got {subsystem}"
        );
    }
}
