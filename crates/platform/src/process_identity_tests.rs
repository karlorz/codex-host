use super::{process_identity, process_instance};

#[test]
fn process_instance_rejects_a_different_start_time() {
    let live = process_identity(std::process::id()).unwrap();
    assert_eq!(live.id, std::process::id());
    assert!(process_instance(live.id, live.started_at_micros).is_some());
    assert!(process_instance(live.id, live.started_at_micros + 1).is_none());
}

#[cfg(target_os = "macos")]
#[test]
fn observation_distinguishes_absent_invalid_and_live_pids() {
    use super::observe_process_identity;
    assert!(observe_process_identity(i32::MAX as u32).unwrap().is_none());
    assert!(observe_process_identity(0).is_err());
    let own = std::process::id();
    assert_eq!(observe_process_identity(own).unwrap().unwrap().id, own);
}

#[cfg(target_os = "linux")]
#[test]
fn observation_distinguishes_absent_and_live_pids() {
    use super::observe_process_identity;
    assert!(observe_process_identity(u32::MAX).unwrap().is_none());
    let own = std::process::id();
    let observed = observe_process_identity(own).unwrap().unwrap();
    let live = process_identity(own).unwrap();
    assert_eq!(observed.id, own);
    assert_eq!(observed.started_at_micros, live.started_at_micros);
    assert!(process_instance(own, live.started_at_micros).is_some());
    assert!(process_instance(own, live.started_at_micros.saturating_add(1)).is_none());
}

#[cfg(target_os = "linux")]
#[test]
fn an_unreaped_exited_process_is_not_a_running_instance() {
    use super::observe_process_identity;
    use std::process::Command;
    use std::time::{Duration, Instant};
    use std::{fs, thread};

    let mut child = Command::new("/bin/sleep").arg("0.1").spawn().unwrap();
    let result = std::panic::catch_unwind(|| {
        let live = process_identity(child.id()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let stat = fs::read_to_string(format!("/proc/{}/stat", live.id)).unwrap();
            if stat[stat.rfind(')').unwrap() + 2..].starts_with("Z ") {
                break;
            }
            assert!(Instant::now() < deadline, "fixture did not exit");
            thread::sleep(Duration::from_millis(10));
        }
        assert!(process_instance(live.id, live.started_at_micros).is_none());
        assert!(observe_process_identity(live.id).unwrap().is_none());
    });
    let _ = child.kill();
    child.wait().unwrap();
    result.unwrap();
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn identifies_and_signals_a_process_after_its_executable_is_replaced() {
    use crate::{process_snapshot, terminate_process_identity};
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};
    use std::{env, fs, thread};

    struct Fixture {
        child: Child,
        root: std::path::PathBuf,
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
            let _ = fs::remove_dir_all(&self.root);
        }
    }
    let root = env::temp_dir().join(format!(
        "codexhost-image-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(root.join("package")).unwrap();
    let executable = root.join("package/sleep");
    let source = root.join("sleep.c");
    fs::write(
        &source,
        "#include <unistd.h>\nint main(void) { for (;;) pause(); }\n",
    )
    .unwrap();
    assert!(
        Command::new("cc")
            .arg("-o")
            .arg(&executable)
            .arg(&source)
            .status()
            .unwrap()
            .success(),
        "cc failed to build the process-identity fixture"
    );
    let child = Command::new(&executable)
        .stdin(Stdio::null())
        .spawn()
        .unwrap();
    let mut fixture = Fixture { child, root };
    let deadline = Instant::now() + Duration::from_secs(5);
    let original = loop {
        if let Ok(snapshot) = process_snapshot(fixture.child.id())
            && snapshot.executable == executable.canonicalize().unwrap()
        {
            break snapshot;
        }
        assert!(Instant::now() < deadline, "fixture did not exec");
        assert!(
            fixture.child.try_wait().unwrap().is_none(),
            "fixture exited"
        );
        thread::sleep(Duration::from_millis(10));
    };
    let live = process_identity(fixture.child.id()).unwrap();
    // macOS SIGKILLs a still-loading image if the last directory entry is removed too early.
    thread::sleep(Duration::from_millis(200));
    assert!(
        fixture.child.try_wait().unwrap().is_none(),
        "fixture exited before replace"
    );

    fs::rename(
        fixture.root.join("package"),
        fixture.root.join("old-package"),
    )
    .unwrap();
    assert!(process_instance(live.id, live.started_at_micros).is_some());
    fs::remove_dir_all(fixture.root.join("old-package")).unwrap();
    assert!(process_instance(live.id, live.started_at_micros).is_some());
    #[cfg(target_os = "macos")]
    assert!(process_snapshot(live.id).is_err());
    #[cfg(target_os = "linux")]
    assert_ne!(
        process_snapshot(live.id).unwrap().executable,
        original.executable
    );
    fs::create_dir(fixture.root.join("package")).unwrap();
    fs::copy("/bin/sleep", &executable).unwrap();
    assert!(process_instance(live.id, live.started_at_micros).is_some());
    assert!(fixture.child.try_wait().unwrap().is_none());

    let reused = super::ProcessIdentity {
        started_at_micros: live.started_at_micros + 1,
        ..live
    };
    assert!(terminate_process_identity(&reused, true).is_err());
    assert!(fixture.child.try_wait().unwrap().is_none());
    // Exact signalling must not need the recorded image to remain on disk.
    terminate_process_identity(&live, true).unwrap();
    assert!(!fixture.child.wait().unwrap().success());
    assert!(process_instance(live.id, live.started_at_micros).is_none());
    assert_eq!(original.id, live.id);
}

#[cfg(target_os = "macos")]
#[test]
fn observation_treats_an_unreaped_exited_child_as_absent() {
    use nix::libc::timespec;
    use nix::sys::event::{EvFlags, EventFilter, FilterFlag, KEvent, Kqueue};
    use nix::{
        sys::signal::{Signal, kill},
        unistd::Pid,
    };
    use std::process::Command;
    use std::time::{Duration, Instant};

    let mut child = Command::new("/bin/sleep").arg("30").spawn().unwrap();
    let child_id = child.id();
    let pid = Pid::from_raw(child_id as i32);
    let result = std::panic::catch_unwind(|| {
        let queue = Kqueue::new().unwrap();
        let watch = KEvent::new(
            child_id as usize,
            EventFilter::EVFILT_PROC,
            EvFlags::EV_ADD | EvFlags::EV_ONESHOT,
            FilterFlag::NOTE_EXIT,
            0,
            0,
        );
        queue.kevent(&[watch], &mut [], None).unwrap();
        kill(pid, Signal::SIGKILL).unwrap();
        let mut events = [watch];
        assert_eq!(
            queue
                .kevent(
                    &[],
                    &mut events,
                    Some(timespec {
                        tv_sec: 5,
                        tv_nsec: 0
                    })
                )
                .unwrap(),
            1,
            "fixture did not exit",
        );
        assert!(events[0].fflags().contains(FilterFlag::NOTE_EXIT));
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            assert!(kill(pid, None).is_ok());
            if super::observe_process_identity(child_id).unwrap().is_none() {
                break;
            }
            assert!(Instant::now() < deadline, "fixture remained observable");
            std::thread::sleep(Duration::from_millis(10));
        }
    });
    let _ = child.kill();
    child.wait().unwrap();
    result.unwrap();
}

#[test]
fn windows_access_denied_treats_proven_reused_pid_as_absent_but_keeps_matching_process_unconfirmed()
{
    use std::collections::VecDeque;
    use std::io;

    use super::{
        ProcessIdentityExpectation, observe_expected_windows_process_with,
        windows_executable_name_matches,
    };
    use crate::PlatformError;

    let access_denied = |pid, _parent_id| -> Result<Option<()>, PlatformError> {
        Err(PlatformError::ProcessInspection {
            process_id: pid,
            operation: "read start time",
            source: io::Error::from_raw_os_error(5),
        })
    };
    let child_expected = ProcessIdentityExpectation {
        parent_id: Some(1200),
        executable_name: Some("node.exe"),
    };

    for (parent, image) in [(1200, "svchost.exe"), (716, "node.exe")] {
        let observed = observe_expected_windows_process_with(
            4896,
            child_expected,
            5,
            |_| Ok(Some((parent, image.into()))),
            access_denied,
            |_| false,
            || panic!("either proven mismatch rules out the recorded child"),
        )
        .expect("a protected process reusing a stale child PID must be ignored");
        assert_eq!(observed, None);
    }

    for image in ["NODE.EXE", ""] {
        let mut waits = 0;
        let error = observe_expected_windows_process_with(
            4896,
            child_expected,
            3,
            |_| Ok(Some((1200, image.into()))),
            access_denied,
            |_| false,
            || waits += 1,
        )
        .expect_err("a matching or unreadable image cannot disprove a child identity");
        assert!(matches!(
            error,
            PlatformError::ProcessInspection {
                process_id: 4896,
                ref source,
                ..
            } if source.raw_os_error() == Some(5)
        ));
        assert_eq!(waits, 2);
    }

    let mut entries = VecDeque::from([Some((1200, "node.exe".into())), None]);
    let observed = observe_expected_windows_process_with(
        4896,
        child_expected,
        3,
        |_| Ok(entries.pop_front().flatten()),
        access_denied,
        |_| false,
        || {},
    )
    .expect("transient access denial during exit must resolve to confirmed absence");
    assert_eq!(observed, None);

    let owner_expected = ProcessIdentityExpectation {
        parent_id: None,
        executable_name: Some("codexhost.exe"),
    };
    let observed = observe_expected_windows_process_with(
        1200,
        owner_expected,
        3,
        |_| Ok(Some((716, "svchost.exe".into()))),
        access_denied,
        |_| false,
        || panic!("proven supervisor image mismatch must not retry"),
    )
    .expect("system service reusing supervisor PID must be recognized as replaced");
    assert_eq!(observed, None);

    assert!(
        observe_expected_windows_process_with(
            1200,
            owner_expected,
            2,
            |_| Ok(Some((900, "codexhost.exe".into()))),
            access_denied,
            |_| false,
            || {},
        )
        .is_err(),
        "matching inaccessible supervisor must stay unconfirmed"
    );

    assert!(windows_executable_name_matches("NODE.EXE", "node"));
    assert!(windows_executable_name_matches("node.exe", "node.exe"));
    assert!(windows_executable_name_matches("程序.exe", "程序"));
    assert!(!windows_executable_name_matches("svchost.exe", "node.exe"));
    assert!(!windows_executable_name_matches("程序", "node"));
}

#[test]
fn windows_process_observation_retries_unavailable_toolhelp_and_preserves_other_errors() {
    use std::io;

    use super::{ProcessIdentityExpectation, observe_expected_windows_process_with};
    use crate::PlatformError;

    let expected = ProcessIdentityExpectation {
        parent_id: None,
        executable_name: Some("node.exe"),
    };
    let mut waits = 0;
    let error = observe_expected_windows_process_with::<()>(
        4896,
        expected,
        3,
        |_| Err(PlatformError::Io(io::Error::other("Toolhelp unavailable"))),
        |_, _| panic!("there is no Toolhelp entry to inspect"),
        |_| false,
        || waits += 1,
    )
    .expect_err("a failed enumeration does not prove absence");
    assert!(error.to_string().contains("Toolhelp unavailable"));
    assert_eq!(waits, 2);

    let error = observe_expected_windows_process_with::<()>(
        4896,
        expected,
        2,
        |_| Ok(Some((716, "svchost.exe".into()))),
        |_, _| Err(PlatformError::Io(io::Error::from_raw_os_error(31))),
        |_| false,
        || {},
    )
    .expect_err("a mismatch only disproves identity on Windows access denial");
    assert!(matches!(error, PlatformError::Io(ref source) if source.raw_os_error() == Some(31)));
}

#[cfg(target_os = "windows")]
#[test]
fn full_snapshot_observation_requires_the_recorded_start_time() {
    use super::{ProcessIdentityExpectation, observe_expected_process_snapshot};

    let pid = std::process::id();
    let snapshot = crate::process_snapshot(pid).unwrap();
    let expected = ProcessIdentityExpectation::default();
    assert_eq!(
        observe_expected_process_snapshot(pid, expected, Some(snapshot.started_at_micros)).unwrap(),
        Some(snapshot.clone())
    );
    assert_eq!(
        observe_expected_process_snapshot(pid, expected, Some(snapshot.started_at_micros + 1))
            .unwrap(),
        None
    );
}
