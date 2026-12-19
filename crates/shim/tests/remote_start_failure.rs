#![cfg(any(target_os = "macos", target_os = "linux"))]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use codexhost_platform::{ProcessSnapshot, process_snapshot, terminate_process_instance};

struct Fixture {
    directory: PathBuf,
    codex_path: PathBuf,
}

impl Fixture {
    fn new(name: &str) -> Self {
        let directory = std::env::temp_dir().join(format!("ch-fail-{name}-{}", std::process::id()));
        fs::create_dir(&directory).unwrap();
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        fs::create_dir(directory.join("data")).unwrap();
        #[cfg(feature = "test-utils")]
        let codex_path = PathBuf::from(env!("CARGO_BIN_EXE_fake-codex-cli"));
        #[cfg(not(feature = "test-utils"))]
        let codex_path = {
            let script = directory.join("codex");
            fs::write(
                &script,
                r#"#!/usr/bin/python3
import os, signal, time
child = os.fork()
if child == 0:
    os.setsid()
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    ready = os.environ['FAILURE_READY']
    tmp = ready + '.tmp'
    with open(tmp, 'w') as f:
        f.write(str(os.getppid()) + '\n' + str(os.getpid()))
    os.replace(tmp, ready)
while True:
    time.sleep(1)
"#,
            )
            .unwrap();
            fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
            script
        };
        Self {
            directory,
            codex_path,
        }
    }

    fn command(&self) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_codexhost-shim"));
        for (key, _) in std::env::vars_os() {
            if key.to_string_lossy().starts_with("CODEXHOST_") {
                command.env_remove(key);
            }
        }
        command
            .args(["app-server", "--listen", "unix://"])
            .env("CODEXHOST_STOCK_CODEX_PATH", &self.codex_path)
            .env("CODEXHOST_REMOTE_SSH_MANAGED", "1")
            .env("CODEXHOST_DATA_DIR", self.directory.join("data"))
            .env("CODEX_HOME", &self.directory)
            .env("FAILURE_READY", self.directory.join("ready"))
            .env_remove("CODEXHOST_LAUNCHER_PID")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }

    fn descendants(&self, child: &mut Child) -> Vec<ProcessSnapshot> {
        let started = Instant::now();
        let deadline = started + Duration::from_secs(5);
        loop {
            let observation = match fs::read_to_string(self.directory.join("ready")) {
                Ok(text) => {
                    let mut snapshots = Vec::new();
                    let mut errors = Vec::new();
                    for (index, line) in text.lines().enumerate() {
                        let error = match line.parse::<u32>() {
                            Ok(pid) => match process_snapshot(pid) {
                                Ok(snapshot) => {
                                    snapshots.push(snapshot);
                                    continue;
                                }
                                Err(error) => format!("pid {pid}: {error}"),
                            },
                            Err(error) => format!("line {}: {:?}", index + 1, error.kind()),
                        };
                        if errors.len() < 2 {
                            errors.push(error);
                        }
                    }
                    if snapshots.len() == 2 {
                        return snapshots;
                    }
                    format!(
                        "lines={} (expected 2), snapshots={}, errors={errors:?}",
                        text.lines().count(),
                        snapshots.len(),
                    )
                }
                Err(error) => format!(
                    "marker read: {:?}, errno={:?}",
                    error.kind(),
                    error.raw_os_error(),
                ),
            };
            if Instant::now() >= deadline {
                let status = match child.try_wait() {
                    Ok(Some(status)) => format!("exited {status}"),
                    Ok(None) => "still running".to_owned(),
                    Err(error) => format!(
                        "try_wait: {:?}, errno={:?}",
                        error.kind(),
                        error.raw_os_error(),
                    ),
                };
                panic!(
                    "fixture did not start after {:?} ({}-{}): {observation}; child {status}",
                    started.elapsed(),
                    std::env::consts::OS,
                    std::env::consts::ARCH,
                );
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        // Also clean up the fixture when a regression leaves its descendants alive.
        if let Ok(text) = fs::read_to_string(self.directory.join("ready")) {
            for pid in text.lines().filter_map(|line| line.parse().ok()) {
                if let Ok(snapshot) = process_snapshot(pid) {
                    let _ = terminate_process_instance(&snapshot, true);
                }
            }
        }
        let _ = fs::remove_dir_all(&self.directory);
    }
}

fn assert_gone(expected: &[ProcessSnapshot]) {
    for expected in expected {
        assert!(
            !process_snapshot(expected.id)
                .is_ok_and(|current| current.started_at_micros == expected.started_at_micros),
            "failed startup left descendant {} alive",
            expected.id,
        );
    }
}

fn failed_start_cleans_descendants(session: &str) {
    let fixture = Fixture::new(session);
    let mut child = fixture
        .command()
        .env("CODEXHOST_REMOTE_EXECUTION_SESSION", session)
        .spawn()
        .unwrap();
    let descendants = fixture.descendants(&mut child);
    let output = child.wait_with_output().unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success(), "{stderr}");
    assert!(stderr.contains("did not become ready"), "{stderr}");
    assert_gone(&descendants);
}

#[test]
fn failed_ssh_start_cleans_descendants_ignoring_sigterm() {
    failed_start_cleans_descendants("ssh");
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires the current user's logged-in macOS desktop and launchd"]
fn failed_desktop_start_cleans_descendants_ignoring_sigterm() {
    failed_start_cleans_descendants("desktop");
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires the current user's logged-in macOS desktop"]
fn rejected_desktop_handoff_cleans_descendants_ignoring_sigterm() {
    use std::io::{Read, Write};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::net::UnixListener;

    let fixture = Fixture::new("rejected");
    let socket = fixture.directory.join("ipc");
    let listener = UnixListener::bind(&socket).unwrap();
    fs::set_permissions(&socket, fs::Permissions::from_mode(0o600)).unwrap();
    let mut helper = Command::new(env!("CARGO_BIN_EXE_codexhost-shim"))
        .arg(codexhost_platform::AQUA_SPAWN_ARGUMENT)
        .arg(&socket)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let (mut stream, _) = listener.accept().unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut command = fixture.command();
    command.env("CODEXHOST_REMOTE_LISTENER_CHILD", "1");
    let environment = command
        .get_envs()
        .filter_map(|(key, value)| {
            value.map(|value| format!("[{:?},{:?}]", key.as_bytes(), value.as_bytes()))
        })
        .collect::<Vec<_>>()
        .join(",");
    let request = format!(
        "{{\"program\":{:?},\"arguments\":{:?},\"environment\":[{}],\"directory\":{:?}}}",
        command.get_program().as_bytes(),
        [b"app-server".as_slice(), b"--listen", b"unix://"],
        environment,
        fixture.directory.as_os_str().as_bytes(),
    );
    stream
        .write_all(&(request.len() as u32).to_be_bytes())
        .unwrap();
    stream.write_all(request.as_bytes()).unwrap();
    let mut size = [0; 4];
    stream.read_exact(&mut size).unwrap();
    let size = u32::from_be_bytes(size) as usize;
    assert!(size < 4096);
    let mut reply = vec![0; size];
    stream.read_exact(&mut reply).unwrap();
    assert!(String::from_utf8_lossy(&reply).contains("Started"));
    let descendants = fixture.descendants(&mut helper);
    // Reject the handoff only after the native supervisor has observed the child.
    std::thread::sleep(Duration::from_secs(1));
    drop(stream);
    let output = helper.wait_with_output().unwrap();
    assert!(!output.status.success());
    assert_gone(&descendants);
}
