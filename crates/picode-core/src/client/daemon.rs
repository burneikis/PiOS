//! Starting the local daemon when its socket doesn't answer.

use std::ffi::{OsStr, OsString};
use std::fs::{self, OpenOptions};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::paths::Paths;

const START_WAIT: Duration = Duration::from_secs(5);

/// Makes sure something answers on the socket: connects, and if that fails
/// spawns `$PICODE_DAEMON`, else `picode-daemon` from `PATH`, detached, then
/// retries for 5 s. The daemon gets `PICODE_HOME` = `paths.root`.
pub fn ensure_running(paths: &Paths) -> Result<(), String> {
    ensure_running_with(paths, None)
}

/// As `ensure_running`, with the command chosen by the caller (it wins over
/// `$PICODE_DAEMON`).
pub fn ensure_running_with(paths: &Paths, command: Option<&OsStr>) -> Result<(), String> {
    let socket = paths.socket();
    if UnixStream::connect(&socket).is_ok() {
        return Ok(());
    }
    let command: OsString = match command {
        Some(c) => c.to_os_string(),
        None => std::env::var_os("PICODE_DAEMON").filter(|c| !c.is_empty()).unwrap_or_else(|| "picode-daemon".into()),
    };

    let logs = paths.logs();
    fs::create_dir_all(&logs).map_err(|e| format!("{}: {e}", logs.display()))?;
    let log_path = logs.join("daemon.log");
    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("{}: {e}", log_path.display()))?;
    let log_err = log.try_clone().map_err(|e| e.to_string())?;

    let mut cmd = Command::new(&command);
    cmd.env("PICODE_HOME", &paths.root).stdin(Stdio::null()).stdout(log).stderr(log_err);
    // SAFETY: setsid is async-signal-safe and touches no memory of ours; it
    // detaches the daemon so it outlives the client and its terminal.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = cmd.spawn().map_err(|e| format!("starting {}: {e}", command.to_string_lossy()))?;

    let start = Instant::now();
    loop {
        if UnixStream::connect(&socket).is_ok() {
            // Reaps the daemon if it ever exits while we are still alive.
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            return Ok(());
        }
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!(
                "{} exited ({status}) before the socket came up; see {}",
                command.to_string_lossy(),
                log_path.display()
            ));
        }
        if start.elapsed() > START_WAIT {
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            return Err(format!("daemon did not open {} within 5 s; see {}", socket.display(), log_path.display()));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}
