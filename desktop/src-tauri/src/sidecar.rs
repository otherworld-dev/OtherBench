//! The OtherBench server as a child process of the shell.
//!
//! The server is started with `serve --port 0 --announce --desktop-rpc`, its
//! per-launch token in `OTHERBENCH_TOKEN` (never on the command line, which every
//! process on the machine can read), and stdin piped. Its first stdout line is
//! `{"port":N,"rpc":"<word>"}`; after it, stdout and stdin carry only the
//! computer-use channel (rpc.rs). Everything it logs goes to stderr, which is
//! copied to `server.log` in the app's log directory; the runs before it are
//! kept beside it (`open_log`). Dropping our end of
//! stdin is the shutdown signal: the server closes and exits when its stdin
//! ends, which also covers this process dying without running any cleanup.

use std::fs::{self, File};
use std::io::{BufReader, Read, Write};

use crate::{job, rpc, supervise};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

/// A Windows path without its `\\?\` (verbatim) prefix. Tauri's resource
/// directory carries one, and Node can't start a script from such a path
/// (it fails with `EISDIR: lstat 'C:'`). `\\?\UNC\server\share` becomes
/// `\\server\share`; any other path is returned as it was.
pub fn plain_path(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

/// How long to wait for the announce line before giving up. A server that dies says so at once
/// (its stdout ends), so this only bounds one that is slow or stuck. The first start after an
/// update took over 15 s on 2026-11-18 (11 s just to load, with the new files still being scanned)
/// where the same build starts in 3 s once warm.
const ANNOUNCE_TIMEOUT: Duration = Duration::from_secs(60);
/// The same for the smoke tests' build, which runs on machines busy with other test runs: a fresh
/// server took 18-25 s to start on a machine at 100% CPU, where the app's own 15 s failed the run.
const TEST_ANNOUNCE_TIMEOUT: Duration = Duration::from_secs(90);
/// How long the server gets to exit on its own after stdin closes before it is killed. The server
/// exits as soon as it has closed everything, so a normal quit takes no longer for this; the time is
/// for the slow case: it waits up to 5 s for an add-on to stop and 2.5 s more to close the database
/// and unmount the sandbox's folders (server/src/cli.ts, addons/loader.ts), and at 3 s it was killed
/// in the middle of that.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(10);

pub struct LaunchSpec {
    pub node: PathBuf,
    pub script: PathBuf,
    pub cors_origins: Vec<String>,
    pub log_dir: PathBuf,
    /// This build's version, handed to the server as `OTHERBENCH_APP_VERSION` for paired machines to see.
    pub app_version: String,
    /// The desktop smoke tests' build only (main.rs `test_data_dir`): the folder its database goes in,
    /// instead of `~/.otherbench`. Its peer listener then takes any free port, never the real app's 4748.
    pub data_dir: Option<PathBuf>,
}

/// The server's arguments: announce mode on `port` (0: any free one), the CORS origins, and for a test build its own data folder.
fn serve_args(spec: &LaunchSpec, port: u16) -> Vec<String> {
    let mut args: Vec<String> = ["serve", "--port", &port.to_string(), "--announce", "--desktop-rpc"].map(String::from).to_vec();
    for origin in &spec.cors_origins {
        args.extend(["--cors-origin".to_string(), origin.clone()]);
    }
    if let Some(dir) = &spec.data_dir {
        args.extend(["--db".to_string(), dir.join("otherbench.db").to_string_lossy().into_owned()]);
        args.extend(["--peer-port".to_string(), "0".to_string()]);
    }
    args
}

pub struct Server {
    child: Child,
    /// Ends what the server started if it dies hard (job.rs).
    job: job::Guard,
    /// Our end of the server's stdin: answers and events go through it, and closing it is the shutdown signal.
    writer: rpc::Writer,
    /// This run's log, for a last line saying how it ended.
    log: File,
    pub port: u16,
    pub token: String,
}

/// 32 random bytes as lowercase hex.
pub fn generate_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("no randomness available: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// The port in the server's `{"port":N,"rpc":"<word>"}` handshake line (the
/// reader thread in `start` takes the word too). The error never quotes the
/// line: it may hold this launch's word.
#[cfg(test)]
fn parse_announce(line: &str) -> Result<u16, String> {
    rpc::parse_announce(line).map(|a| a.port)
}

fn tail(path: &Path, max_bytes: u64) -> String {
    let Ok(mut f) = File::open(path) else { return String::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mut buf = String::new();
    if len > max_bytes {
        use std::io::{Seek, SeekFrom};
        let _ = f.seek(SeekFrom::Start(len - max_bytes));
    }
    let _ = f.read_to_string(&mut buf);
    buf
}

/// This run's log.
const LOG_NAME: &str = "server.log";
/// How many earlier runs' logs are kept: more than the supervisor restarts in a row (supervise.rs), so the
/// log of the crash that began it is still there.
const PREV_LOGS: u32 = 8;

/// The log of the run `ago` runs before this one: `server.prev.log`, `server.prev2.log` and so on.
fn prev_log_name(ago: u32) -> String {
    if ago == 1 {
        "server.prev.log".into()
    } else {
        format!("server.prev{ago}.log")
    }
}

/// Opens a new, empty `server.log` in `log_dir`, first moving the earlier runs' logs along by one (the
/// oldest goes): after a crash and a restart, the crashed run's log is still there to read. A rename that
/// fails (an old log open in a program that locks it, say) is not an error: the server must still start,
/// so the log in its way is then overwritten.
fn open_log(log_dir: &Path) -> Result<(PathBuf, File), String> {
    let log_path = log_dir.join(LOG_NAME);
    for ago in (1..PREV_LOGS).rev() {
        let _ = fs::rename(log_dir.join(prev_log_name(ago)), log_dir.join(prev_log_name(ago + 1)));
    }
    let _ = fs::rename(&log_path, log_dir.join(prev_log_name(1)));
    let log = File::create(&log_path).map_err(|e| format!("cannot create {}: {e}", log_path.display()))?;
    Ok((log_path, log))
}

/// Starts the server. `handler` reads the computer-use channel (computer.rs)
/// from the server's stdout, on a thread of its own, and is told when the
/// channel is lost.
///
/// `address`: the port and token of the server this one replaces, so the windows already open reach
/// it as they reached that one. Without it, any free port and a new token.
pub fn start(spec: &LaunchSpec, handler: Arc<dyn rpc::Handler>, address: Option<(u16, String)>) -> Result<Server, String> {
    let (port, token) = match address {
        Some(address) => address,
        None => (0, generate_token()?),
    };
    fs::create_dir_all(&spec.log_dir).map_err(|e| format!("cannot create log directory: {e}"))?;
    let (log_path, mut log) = open_log(&spec.log_dir)?;

    let mut cmd = Command::new(plain_path(&spec.node));
    cmd.arg(plain_path(&spec.script)).args(serve_args(spec, port));
    cmd.env("OTHERBENCH_TOKEN", &token)
        .env("OTHERBENCH_APP_VERSION", &spec.app_version)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(|e| {
        format!(
            "could not start the OtherBench server ({} {}): {e}",
            spec.node.display(),
            spec.script.display()
        )
    })?;

    let job = job::Guard::attach(&child);
    let stdout = child.stdout.take().expect("stdout is piped");
    let mut stderr = child.stderr.take().expect("stderr is piped");

    // stderr -> server.log, for the life of the process.
    let mut log_for_thread = log.try_clone().map_err(|e| e.to_string())?;
    thread::spawn(move || {
        let mut buf = [0u8; 8192];
        while let Ok(n) = stderr.read(&mut buf) {
            if n == 0 {
                break;
            }
            let _ = log_for_thread.write_all(&buf[..n]);
        }
    });

    // Our end of the server's stdin. A write that fails means the server is
    // gone: the channel is lost, as when its stdout ends.
    let writer = rpc::Writer::new(child.stdin.take().map(|s| Box::new(s) as Box<dyn Write + Send>));
    {
        let handler = handler.clone();
        writer.on_broken(move || handler.lost());
    }

    // The first stdout line is the handshake; it carries this launch's word,
    // which stays in this thread. After it come OTHERBENCH-RPC requests (rpc.rs);
    // anything else is read and dropped, so a stray write can never block the
    // server on a full pipe.
    let (tx, rx) = mpsc::channel::<Result<u16, String>>();
    let pump_writer = writer.clone();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let word = match rpc::read_announce(&mut reader).and_then(|line| rpc::parse_announce(&line)) {
            Ok(announce) => {
                let _ = tx.send(Ok(announce.port));
                announce.word
            }
            Err(e) => {
                let _ = tx.send(Err(e));
                None
            }
        };
        drop(tx);
        rpc::pump(reader, word, &pump_writer, &*handler);
    });

    let timeout = if spec.data_dir.is_some() { TEST_ANNOUNCE_TIMEOUT } else { ANNOUNCE_TIMEOUT };
    let port = match rx.recv_timeout(timeout) {
        Ok(Ok(port)) => port,
        Ok(Err(e)) => {
            let _ = writeln!(log, "[otherbench-desktop] {e}");
            return Err(fail(child, job, &log_path, e));
        }
        Err(_) => return Err(fail(child, job, &log_path, format!("the server did not announce a port within {}s", timeout.as_secs()))),
    };

    Ok(Server { writer, child, job, log, port, token })
}

fn fail(mut child: Child, job: job::Guard, log_path: &Path, reason: String) -> String {
    job.stopping();
    let _ = child.kill();
    let _ = child.wait();
    job.exited_forcibly();
    let log_tail = tail(log_path, 4000);
    if log_tail.trim().is_empty() {
        reason
    } else {
        format!("{reason}\n\nServer log ({}):\n{log_tail}", log_path.display())
    }
}

impl supervise::Running for Server {
    fn exited(&mut self) -> Option<String> {
        let status = self.child.try_wait().ok()??;
        let _ = writeln!(self.log, "[otherbench-desktop] the server exited without being asked to ({status})");
        Some(status.to_string())
    }

    /// Closes the server's stdin, waits briefly for it to exit, then kills it.
    /// What it started goes too only if it had to be killed (job.rs).
    fn stop(mut self) {
        self.job.stopping();
        self.writer.close();
        let deadline = Instant::now() + SHUTDOWN_GRACE;
        while Instant::now() < deadline {
            match self.child.try_wait() {
                Ok(Some(_)) => return self.job.exited_cleanly(),
                Ok(None) => thread::sleep(Duration::from_millis(50)),
                Err(_) => break,
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        self.job.exited_forcibly();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_valid_announce_line() {
        assert_eq!(parse_announce("{\"port\":51234}\n"), Ok(51234));
    }

    #[test]
    fn tolerates_crlf() {
        assert_eq!(parse_announce("{\"port\":4747}\r\n"), Ok(4747));
    }

    #[test]
    fn rejects_garbage() {
        assert!(parse_announce("OtherBench server listening on http://127.0.0.1:4747").is_err());
    }

    #[test]
    fn rejects_port_zero_and_out_of_range() {
        assert!(parse_announce("{\"port\":0}").is_err());
        assert!(parse_announce("{\"port\":70000}").is_err());
    }

    #[test]
    fn strips_the_verbatim_prefix_node_cannot_start_a_script_from() {
        assert_eq!(
            plain_path(Path::new(r"\\?\C:\Users\Alex\AppData\Local\OtherBench\server\cli.js")),
            PathBuf::from(r"C:\Users\Alex\AppData\Local\OtherBench\server\cli.js")
        );
        assert_eq!(plain_path(Path::new(r"\\?\UNC\server\share\cli.js")), PathBuf::from(r"\\server\share\cli.js"));
        assert_eq!(plain_path(Path::new(r"C:\plain\cli.js")), PathBuf::from(r"C:\plain\cli.js"));
    }

    fn spec(data_dir: Option<PathBuf>) -> LaunchSpec {
        LaunchSpec {
            node: PathBuf::from("node"),
            script: PathBuf::from("cli.js"),
            cors_origins: vec!["http://tauri.localhost".into()],
            log_dir: PathBuf::from("logs"),
            app_version: "0.0.0".into(),
            data_dir,
        }
    }

    #[test]
    fn the_real_app_uses_the_default_database_and_peer_port() {
        assert_eq!(serve_args(&spec(None), 0), ["serve", "--port", "0", "--announce", "--desktop-rpc", "--cors-origin", "http://tauri.localhost"]);
    }

    #[test]
    fn a_restarted_server_is_given_the_port_it_had() {
        assert_eq!(serve_args(&spec(None), 51234)[1..3], ["--port", "51234"]);
    }

    #[test]
    fn a_test_build_gets_its_own_database_and_any_free_peer_port() {
        let args = serve_args(&spec(Some(PathBuf::from(r"C:\Temp\e2e"))), 0);
        let db = args.iter().position(|a| a == "--db").expect("--db");
        assert_eq!(PathBuf::from(&args[db + 1]), PathBuf::from(r"C:\Temp\e2e").join("otherbench.db"));
        let peer = args.iter().position(|a| a == "--peer-port").expect("--peer-port");
        assert_eq!(args[peer + 1], "0");
    }

    fn temp_logs(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("otherbench-sidecar-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_first_start_makes_an_empty_log_and_no_previous_one() {
        let dir = temp_logs("first");
        let (path, _log) = open_log(&dir).unwrap();
        assert_eq!(path, dir.join("server.log"));
        assert_eq!(fs::read_to_string(&path).unwrap(), "");
        assert!(!dir.join("server.prev.log").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_new_start_keeps_the_earlier_runs_logs_and_drops_the_oldest() {
        let dir = temp_logs("rotate");
        for run in 0..PREV_LOGS + 3 {
            let (path, mut log) = open_log(&dir).unwrap();
            assert_eq!(fs::read_to_string(&path).unwrap(), "");
            log.write_all(format!("run {run}").as_bytes()).unwrap();
        }
        let newest = PREV_LOGS + 2;
        assert_eq!(fs::read_to_string(dir.join("server.log")).unwrap(), format!("run {newest}"));
        assert_eq!(fs::read_to_string(dir.join("server.prev.log")).unwrap(), format!("run {}", newest - 1));
        assert_eq!(fs::read_to_string(dir.join("server.prev2.log")).unwrap(), format!("run {}", newest - 2));
        assert_eq!(fs::read_dir(&dir).unwrap().count() as u32, PREV_LOGS + 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn logs_that_cannot_be_moved_along_do_not_stop_the_new_one() {
        // A folder in every name's place can't be replaced by a file, so nothing can move.
        let dir = temp_logs("blocked");
        for ago in 1..=PREV_LOGS {
            fs::create_dir_all(dir.join(prev_log_name(ago)).join("in the way")).unwrap();
        }
        fs::write(dir.join("server.log"), "the run before").unwrap();
        let (path, _log) = open_log(&dir).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn token_is_64_lowercase_hex_chars_and_unique() {
        let a = generate_token().unwrap();
        let b = generate_token().unwrap();
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert_ne!(a, b);
    }
}
