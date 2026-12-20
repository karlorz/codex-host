//! Read process identity fields from Linux procfs stat records.
use super::PlatformError;

static LINUX_CLOCK_TICKS_PER_SECOND: std::sync::OnceLock<u64> = std::sync::OnceLock::new();

pub(super) struct LinuxStat {
    pub parent_id: u32,
    pub process_group_id: u32,
    pub started_at_micros: u64,
    pub exited: bool,
    pub session_id: u32,
}

pub(super) fn linux_stat_fields(process_id: u32) -> Result<(u32, u32, u64), PlatformError> {
    let file = std::fs::File::open(format!("/proc/{process_id}/stat"))
        .map_err(|error| linux_stat_error(process_id, error))?;
    let parsed = read_linux_stat(process_id, file);
    let proc_stat_absent =
        matches!(&parsed, Err(PlatformError::Invalid(_))) && linux_proc_stat_absent(process_id);
    linux_identity_from_stat(process_id, parsed, proc_stat_absent)
}

fn linux_stat_error(process_id: u32, error: std::io::Error) -> PlatformError {
    // /proc can return ESRCH if the process exits after stat was opened.
    if error.kind() == std::io::ErrorKind::NotFound
        || error.raw_os_error() == Some(nix::libc::ESRCH)
    {
        PlatformError::NotFound(format!("cannot inspect PID {process_id}: {error}"))
    } else {
        PlatformError::Io(error)
    }
}

fn linux_proc_stat_absent(process_id: u32) -> bool {
    match std::fs::File::open(format!("/proc/{process_id}/stat")) {
        Err(error)
            if error.kind() == std::io::ErrorKind::NotFound
                || error.raw_os_error() == Some(nix::libc::ESRCH) =>
        {
            true
        }
        _ => false,
    }
}

/// Map a parsed `/proc/PID/stat` record to live identity fields.
/// `Invalid` becomes `NotFound` only when `/proc/PID/stat` is confirmed gone.
/// A still-present process with unusable fields stays `Invalid`.
fn linux_identity_from_stat(
    process_id: u32,
    parsed: Result<LinuxStat, PlatformError>,
    proc_stat_absent: bool,
) -> Result<(u32, u32, u64), PlatformError> {
    match parsed {
        Ok(stat) if stat.exited => Err(PlatformError::NotFound(format!(
            "PID {process_id} has exited"
        ))),
        Ok(stat) => Ok((
            stat.parent_id,
            stat.process_group_id,
            stat.started_at_micros,
        )),
        Err(PlatformError::Invalid(_)) if proc_stat_absent => Err(PlatformError::NotFound(
            format!("cannot inspect PID {process_id}: process is gone"),
        )),
        Err(error) => Err(error),
    }
}

pub(super) fn read_linux_stat(
    process_id: u32,
    mut file: impl std::io::Read,
) -> Result<LinuxStat, PlatformError> {
    use std::io::ErrorKind;

    let io_error = |error| linux_stat_error(process_id, error);
    // Procfs reports a file size of zero; use a stack buffer for common records.
    let mut buffer = [0_u8; 512];
    let mut len = 0;
    while len < buffer.len() {
        match file.read(&mut buffer[len..]) {
            Ok(0) => return parse_linux_stat_bytes(process_id, &buffer[..len]),
            Ok(count) => {
                len += count;
                // The stat record ends with a newline. Avoid reading just to
                // confirm EOF when the fields we need are already complete.
                if buffer[..len].ends_with(b"\n") {
                    match parse_linux_stat_bytes(process_id, &buffer[..len]) {
                        // An early `)` can look like a truncated or exited
                        // record. Keep reading until the real terminator.
                        Err(PlatformError::Invalid(_) | PlatformError::NotFound(_)) => {}
                        result => return result,
                    }
                }
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) => return Err(io_error(error)),
        }
    }
    let mut full = buffer.to_vec();
    file.read_to_end(&mut full).map_err(io_error)?;
    parse_linux_stat_bytes(process_id, &full)
}

fn parse_u32_pid_field(process_id: u32, field: &str, name: &str) -> Result<u32, PlatformError> {
    let parsed = field.parse::<i64>().map_err(|error| {
        PlatformError::Invalid(format!("PID {process_id} has invalid {name}: {error}"))
    })?;
    u32::try_from(parsed).map_err(|_| {
        PlatformError::Invalid(format!("PID {process_id} has invalid {name}: {parsed}"))
    })
}

fn linux_clock_ticks_per_second() -> Result<u64, PlatformError> {
    if let Some(ticks) = LINUX_CLOCK_TICKS_PER_SECOND.get() {
        return Ok(*ticks);
    }
    let ticks = nix::unistd::sysconf(nix::unistd::SysconfVar::CLK_TCK)
        .map_err(|error| PlatformError::Io(std::io::Error::from_raw_os_error(error as i32)))?
        .and_then(|ticks| u64::try_from(ticks).ok())
        .filter(|ticks| *ticks > 0)
        .ok_or_else(|| PlatformError::Invalid("Linux clock tick rate is unavailable".into()))?;
    let _ = LINUX_CLOCK_TICKS_PER_SECOND.set(ticks);
    Ok(ticks)
}

fn linux_stat_from_tokens(
    process_id: u32,
    parent: &str,
    group: &str,
    session: &str,
    start: &str,
    exited: bool,
) -> Result<LinuxStat, PlatformError> {
    let parent_id = parse_u32_pid_field(process_id, parent, "parent PID")?;
    let process_group_id = parse_u32_pid_field(process_id, group, "process group")?;
    let session_id = parse_u32_pid_field(process_id, session, "session")?;
    let start_ticks = start.parse::<u64>().map_err(|error| {
        PlatformError::Invalid(format!("PID {process_id} has invalid start time: {error}"))
    })?;
    let ticks_per_second = linux_clock_ticks_per_second()?;
    let started_at_micros = start_ticks
        .saturating_mul(1_000_000)
        .checked_div(ticks_per_second)
        .ok_or_else(|| PlatformError::Invalid("Linux clock tick rate is zero".into()))?;
    Ok(LinuxStat {
        parent_id,
        process_group_id,
        started_at_micros,
        exited,
        session_id,
    })
}

fn parse_linux_stat_bytes(process_id: u32, bytes: &[u8]) -> Result<LinuxStat, PlatformError> {
    let command_end = bytes
        .iter()
        .rposition(|&byte| byte == b')')
        .ok_or_else(|| {
            PlatformError::Invalid(format!("PID {process_id} stat has no command terminator"))
        })?;
    let tail = bytes
        .get(command_end + 2..)
        .ok_or_else(|| PlatformError::Invalid(format!("PID {process_id} stat is truncated")))?;
    let tail = std::str::from_utf8(tail)
        .map_err(|error| PlatformError::Invalid(format!("PID {process_id} stat: {error}")))?;
    let mut fields = tail.split_ascii_whitespace();
    let Some(state) = fields.next() else {
        return Err(PlatformError::Invalid(format!(
            "PID {process_id} stat has too few fields"
        )));
    };
    let parent = fields.next();
    let group = fields.next();
    let session = fields.next();
    let start = fields.nth(15);
    let exited = state == "Z";
    match (parent, group, session, start) {
        (Some(parent), Some(group), Some(session), Some(start)) => {
            match linux_stat_from_tokens(process_id, parent, group, session, start, exited) {
                Ok(stat) => Ok(stat),
                Err(_) if exited => Err(PlatformError::NotFound(format!(
                    "PID {process_id} has exited"
                ))),
                Err(error) => Err(error),
            }
        }
        _ if exited => Err(PlatformError::NotFound(format!(
            "PID {process_id} has exited"
        ))),
        _ => Err(PlatformError::Invalid(format!(
            "PID {process_id} stat has too few fields"
        ))),
    }
}

#[cfg(test)]
mod tests {
    fn complete_stat(
        state: &str,
        parent: &str,
        group: &str,
        session: &str,
        tpgid: &str,
    ) -> Vec<u8> {
        let ticks_per_second = nix::unistd::sysconf(nix::unistd::SysconfVar::CLK_TCK)
            .unwrap()
            .unwrap();
        // After comm: state ppid pgrp session tty tpgid, then 13 placeholders, then starttime.
        let mut stat = format!("42 (worker) {state} {parent} {group} {session} 0 {tpgid}");
        for _ in 0..13 {
            stat.push_str(" 0");
        }
        stat.push_str(&format!(" {ticks_per_second}\n"));
        stat.into_bytes()
    }

    fn invalid_message(error: &super::PlatformError) -> &str {
        match error {
            super::PlatformError::Invalid(message) => message,
            other => panic!("expected Invalid, got {other}"),
        }
    }

    fn not_found_message(error: &super::PlatformError) -> &str {
        match error {
            super::PlatformError::NotFound(message) => message,
            other => panic!("expected NotFound, got {other}"),
        }
    }

    #[test]
    fn parses_linux_stat_with_opaque_command_bytes() {
        use super::{PlatformError, linux_stat_fields, parse_linux_stat_bytes};

        let mut stat = b"42 (worker ) \xff) S 7 8".to_vec();
        for _ in 0..16 {
            stat.extend_from_slice(b" 0");
        }
        let ticks_per_second = nix::unistd::sysconf(nix::unistd::SysconfVar::CLK_TCK)
            .unwrap()
            .unwrap();
        stat.extend_from_slice(format!(" {ticks_per_second}\n").as_bytes());
        let parsed = parse_linux_stat_bytes(42, &stat).unwrap();
        assert_eq!((parsed.parent_id, parsed.process_group_id), (7, 8));
        assert_eq!(parsed.started_at_micros, 1_000_000);
        assert!(!parsed.exited);
        let state = stat.iter().position(|&byte| byte == b'S').unwrap();
        stat[state] = b'Z';
        assert!(parse_linux_stat_bytes(42, &stat).unwrap().exited);
        assert!(matches!(
            parse_linux_stat_bytes(42, b"42 (worker) S 7 8"),
            Err(PlatformError::Invalid(_))
        ));
        assert!(linux_stat_fields(std::process::id()).unwrap().2 > 0);
    }

    #[test]
    fn valid_pgrp_is_not_shifted_by_negative_tpgid() {
        use super::parse_linux_stat_bytes;

        let parsed = parse_linux_stat_bytes(42, &complete_stat("S", "7", "8", "9", "-1")).unwrap();
        assert_eq!(
            (parsed.parent_id, parsed.process_group_id, parsed.session_id),
            (7, 8, 9)
        );
        assert!(!parsed.exited);
        assert_eq!(parsed.started_at_micros, 1_000_000);
    }

    #[test]
    fn signed_or_non_numeric_pgrp_on_a_live_record_is_invalid() {
        use super::{PlatformError, linux_identity_from_stat, parse_linux_stat_bytes};

        let negative = parse_linux_stat_bytes(42, &complete_stat("S", "7", "-1", "9", "0"))
            .expect_err("negative pgrp is not a live identity");
        assert_eq!(
            invalid_message(&negative),
            "PID 42 has invalid process group: -1"
        );
        assert!(matches!(
            linux_identity_from_stat(42, Err(negative), false),
            Err(PlatformError::Invalid(_))
        ));

        let garbage = parse_linux_stat_bytes(42, &complete_stat("S", "7", "foo", "9", "0"))
            .expect_err("non-numeric pgrp is not a live identity");
        assert!(invalid_message(&garbage).contains("invalid process group"));
        assert!(matches!(
            linux_identity_from_stat(42, Err(garbage), false),
            Err(PlatformError::Invalid(_))
        ));
    }

    #[test]
    fn zombie_with_malformed_later_fields_is_exited() {
        use super::{PlatformError, linux_identity_from_stat, parse_linux_stat_bytes};

        let negative_pgrp = parse_linux_stat_bytes(42, &complete_stat("Z", "7", "-1", "9", "0"))
            .expect_err("exited records must not require a live pgrp");
        assert_eq!(not_found_message(&negative_pgrp), "PID 42 has exited");
        assert!(matches!(
            linux_identity_from_stat(42, Err(negative_pgrp), false),
            Err(PlatformError::NotFound(_))
        ));

        let truncated = parse_linux_stat_bytes(42, b"42 (worker) Z 7\n")
            .expect_err("exited records with too few fields are still gone");
        assert_eq!(not_found_message(&truncated), "PID 42 has exited");

        let well_formed =
            parse_linux_stat_bytes(42, &complete_stat("Z", "7", "8", "9", "-1")).unwrap();
        assert!(well_formed.exited);
        assert_eq!(well_formed.process_group_id, 8);
        assert!(matches!(
            linux_identity_from_stat(42, Ok(well_formed), false),
            Err(PlatformError::NotFound(message)) if message == "PID 42 has exited"
        ));
    }

    #[test]
    fn malformed_and_truncated_live_records_stay_invalid() {
        use super::{PlatformError, parse_linux_stat_bytes, read_linux_stat};

        assert!(matches!(
            parse_linux_stat_bytes(42, b"42 (worker S 7 8 9\n"),
            Err(PlatformError::Invalid(message)) if message.contains("no command terminator")
        ));
        assert!(matches!(
            parse_linux_stat_bytes(42, b"42 (worker)"),
            Err(PlatformError::Invalid(message)) if message.contains("truncated")
        ));
        assert!(matches!(
            parse_linux_stat_bytes(42, b"42 (worker) S 7 8"),
            Err(PlatformError::Invalid(message)) if message.contains("too few fields")
        ));
        assert!(matches!(
            read_linux_stat(42, std::io::Cursor::new(b"42 (worker) S 7 8")),
            Err(PlatformError::Invalid(message)) if message.contains("too few fields")
        ));
    }

    #[test]
    fn invalid_observation_maps_to_absence_only_when_proc_is_gone() {
        use super::{PlatformError, linux_identity_from_stat};

        let invalid = PlatformError::Invalid("PID 42 has invalid process group: -1".into());
        assert!(matches!(
            linux_identity_from_stat(42, Err(invalid), true),
            Err(PlatformError::NotFound(message))
                if message == "cannot inspect PID 42: process is gone"
        ));

        let still_invalid = PlatformError::Invalid("PID 42 has invalid process group: -1".into());
        assert!(matches!(
            linux_identity_from_stat(42, Err(still_invalid), false),
            Err(PlatformError::Invalid(message))
                if message == "PID 42 has invalid process group: -1"
        ));
    }
}
