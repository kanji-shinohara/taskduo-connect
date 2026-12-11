mod diagnostics;

use diagnostics::DroppedDiagnostics;
use std::{
    collections::VecDeque,
    io::{self, Read, Write},
    process::{Child, ChildStdin, Command, ExitStatus, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread::{self, JoinHandle},
    time::Duration,
};

#[cfg(windows)]
use std::os::windows::{
    io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle},
    process::CommandExt,
};
#[cfg(unix)]
use std::os::{
    fd::AsRawFd,
    unix::process::{CommandExt, ExitStatusExt},
};

const PIPE_POLL: Duration = Duration::from_millis(5);
const OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const TERMINATION_GRACE: Duration = Duration::from_millis(120);

pub(super) struct Process {
    child: Child,
    reaped: bool,
    #[cfg(windows)]
    job: OwnedHandle,
}

impl Process {
    pub(super) fn spawn(
        mut command: Command,
        prompt: Option<String>,
    ) -> io::Result<(Self, ProcessIo)> {
        command
            .stdin(if prompt.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        command.process_group(0);
        #[cfg(windows)]
        command.creation_flags(windows::CREATE_NO_WINDOW | windows::CREATE_SUSPENDED);
        let child = command.spawn()?;
        #[cfg(windows)]
        let (child, job) = windows::contain_and_resume(child)?;
        let mut process = Self {
            child,
            reaped: false,
            #[cfg(windows)]
            job,
        };
        let output = ProcessIo::start(&mut process.child, prompt);
        Ok((process, output))
    }

    pub(super) fn has_exited(&mut self) -> io::Result<bool> {
        #[cfg(unix)]
        {
            // Keep the group leader's PID reserved until the last tree signal.
            let mut status: libc::siginfo_t = unsafe { std::mem::zeroed() };
            let result = unsafe {
                libc::waitid(
                    libc::P_PID,
                    self.child.id() as libc::id_t,
                    &mut status,
                    libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
                )
            };
            if result == 0 {
                return Ok(status.si_signo == libc::SIGCHLD);
            }
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                return Ok(false);
            }
            Err(error)
        }
        #[cfg(not(unix))]
        self.child.try_wait().map(|status| status.is_some())
    }

    pub(super) fn terminate_and_reap(&mut self) -> io::Result<ExitStatus> {
        #[cfg(unix)]
        self.terminate_group();
        #[cfg(windows)]
        {
            if matches!(self.child.try_wait(), Ok(None)) {
                windows::taskkill(self.child.id());
            }
            windows::terminate_job(&self.job);
            let _ = self.child.kill();
        }
        #[cfg(not(any(unix, windows)))]
        let _ = self.child.kill();
        let status = self.child.wait();
        self.reaped = status.is_ok();
        status
    }

    #[cfg(unix)]
    fn terminate_group(&mut self) {
        // A negative PID targets the process group created at spawn.
        let group = -(self.child.id() as libc::pid_t);
        if unsafe { libc::kill(group, libc::SIGTERM) } != 0 {
            let _ = self.child.kill();
            return;
        }
        thread::sleep(TERMINATION_GRACE);
        if unsafe { libc::kill(group, libc::SIGKILL) } != 0 {
            let _ = self.child.kill();
        }
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        if !self.reaped {
            let _ = self.terminate_and_reap();
        }
    }
}

pub(super) fn exit_signal(_status: &ExitStatus) -> Option<String> {
    #[cfg(unix)]
    {
        _status.signal().map(|signal| match signal {
            libc::SIGTERM => "SIGTERM".into(),
            libc::SIGKILL => "SIGKILL".into(),
            libc::SIGINT => "SIGINT".into(),
            libc::SIGHUP => "SIGHUP".into(),
            libc::SIGABRT => "SIGABRT".into(),
            libc::SIGSEGV => "SIGSEGV".into(),
            _ => signal.to_string(),
        })
    }
    #[cfg(not(unix))]
    None
}

pub(super) struct ProcessIo {
    closing: Arc<AtomicBool>,
    stdout: JoinHandle<String>,
    stderr: JoinHandle<String>,
    stdin: Option<JoinHandle<io::Result<()>>>,
}

impl ProcessIo {
    fn start(child: &mut Child, prompt: Option<String>) -> Self {
        let closing = Arc::new(AtomicBool::new(false));
        let stdout = start_reader(child.stdout.take().expect("stdout piped"), &closing);
        let stderr = start_reader(child.stderr.take().expect("stderr piped"), &closing);
        let stdin = prompt.zip(child.stdin.take()).map(|(prompt, pipe)| {
            let closing = Arc::clone(&closing);
            thread::spawn(move || write_prompt(pipe, &prompt, &closing))
        });
        Self {
            closing,
            stdout,
            stderr,
            stdin,
        }
    }

    pub(super) fn finish(self) -> (String, String, Option<String>) {
        self.closing.store(true, Ordering::Release);
        #[cfg(windows)]
        if let Some(writer) = &self.stdin {
            let deadline = std::time::Instant::now() + TERMINATION_GRACE;
            while !writer.is_finished() && std::time::Instant::now() < deadline {
                windows::cancel_synchronous_io(writer.as_raw_handle());
                thread::sleep(PIPE_POLL);
            }
        }
        let stdout = self.stdout.join().unwrap_or_default();
        let stderr = self.stderr.join().unwrap_or_default();
        let stdin_error = self.stdin.and_then(|writer| {
            #[cfg(windows)]
            if !writer.is_finished() {
                return Some("Failed writing agent stdin: pipe remained open after exit".into());
            }
            match writer.join() {
                Ok(Ok(())) => None,
                Ok(Err(error)) => Some(format!("Failed writing agent stdin: {error}")),
                Err(_) => Some("Failed writing agent stdin: writer panicked".into()),
            }
        });
        (stdout, stderr, stdin_error)
    }
}

#[cfg(unix)]
trait Pipe: AsRawFd {}
#[cfg(unix)]
impl<T: AsRawFd> Pipe for T {}
#[cfg(windows)]
trait Pipe: AsRawHandle {}
#[cfg(windows)]
impl<T: AsRawHandle> Pipe for T {}
#[cfg(not(any(unix, windows)))]
trait Pipe {}
#[cfg(not(any(unix, windows)))]
impl<T> Pipe for T {}

fn configure_pipe<T: Pipe>(_pipe: &T) -> io::Result<()> {
    #[cfg(unix)]
    {
        let fd = _pipe.as_raw_fd();
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

fn read_pipe<R: Read + Pipe>(reader: &mut R, buffer: &mut [u8]) -> io::Result<usize> {
    #[cfg(windows)]
    let buffer = {
        let available = windows::readable_bytes(reader.as_raw_handle())?;
        if available == 0 {
            return Err(io::Error::from(io::ErrorKind::WouldBlock));
        }
        let length = available.min(buffer.len());
        &mut buffer[..length]
    };
    reader.read(buffer)
}

fn start_reader<R: Read + Pipe + Send + 'static>(
    mut pipe: R,
    closing: &Arc<AtomicBool>,
) -> JoinHandle<String> {
    let closing = Arc::clone(closing);
    thread::spawn(move || {
        let mut output = BoundedOutput::default();
        if configure_pipe(&pipe).is_err() {
            return String::new();
        }
        let mut buffer = [0; 8192];
        let mut after_exit = 0;
        loop {
            let closing = closing.load(Ordering::Acquire);
            match read_pipe(&mut pipe, &mut buffer) {
                Ok(0) => break,
                Ok(read) => {
                    output.append(&buffer[..read]);
                    if closing {
                        after_exit += read;
                        if after_exit >= 256 * 1024 {
                            break;
                        }
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock && !closing => {
                    thread::sleep(PIPE_POLL)
                }
                Err(_) => break,
            }
        }
        output.into_string()
    })
}

fn write_prompt(mut pipe: ChildStdin, prompt: &str, closing: &AtomicBool) -> io::Result<()> {
    configure_pipe(&pipe)?;
    let mut input = prompt.as_bytes();
    while !input.is_empty() {
        if closing.load(Ordering::Acquire) {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "agent exited before reading the prompt",
            ));
        }
        let chunk = &input[..input.len().min(8192)];
        match pipe.write(chunk) {
            Ok(0) => return Err(io::Error::from(io::ErrorKind::WriteZero)),
            Ok(written) => input = &input[written..],
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => thread::sleep(PIPE_POLL),
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

#[derive(Default)]
struct BoundedOutput {
    head: Vec<u8>,
    tail: VecDeque<u8>,
    diagnostics: DroppedDiagnostics,
    truncated: bool,
}

impl BoundedOutput {
    fn append(&mut self, bytes: &[u8]) {
        if !self.truncated && self.head.len() + bytes.len() <= OUTPUT_BYTES {
            self.head.extend_from_slice(bytes);
            return;
        }
        if !self.truncated {
            self.head.extend_from_slice(bytes);
            let tail = self.head.split_off(OUTPUT_BYTES / 2);
            self.tail.extend(tail);
            let partial_line = self
                .head
                .rsplit(|byte| *byte == b'\n')
                .next()
                .unwrap_or_default();
            self.diagnostics.append_partial(partial_line);
            self.truncated = true;
        } else {
            self.tail.extend(bytes);
        }
        let excess = self.tail.len().saturating_sub(OUTPUT_BYTES / 2);
        if excess > 0 {
            let (front, back) = self.tail.as_slices();
            let first = front.len().min(excess);
            self.diagnostics.scan(&front[..first]);
            self.diagnostics.scan(&back[..excess - first]);
            self.tail.drain(..excess);
        }
    }

    fn into_string(mut self) -> String {
        let mut captured = String::from_utf8_lossy(&self.head).into_owned();
        if self.truncated {
            let tail = Vec::from(self.tail);
            // Complete a dropped line that crosses the start of the retained tail.
            if self.diagnostics.has_partial_line() {
                let end = tail
                    .iter()
                    .position(|byte| *byte == b'\n')
                    .unwrap_or(tail.len());
                self.diagnostics.append_partial(&tail[..end]);
                self.diagnostics.finish_line();
            }
            captured.push_str("\n[Agent output truncated]\n");
            self.diagnostics.append_to(&mut captured);
            captured.push_str(&String::from_utf8_lossy(&tail));
        }
        captured
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncated_output_preserves_complete_error_lines_across_chunks() {
        let mut output = BoundedOutput::default();
        output.append(b"output begins\n");
        output.append(&vec![b'x'; OUTPUT_BYTES / 2]);
        output.append(b"\n{\"event\": \"error\", ");
        output.append(b"\"error\":{\"code\":429,\"message\":\"Try again later\"}}\n");
        output.append(&vec![b'y'; OUTPUT_BYTES / 2]);
        output.append(b"\noutput ends\n");

        let captured = output.into_string();
        assert!(captured.starts_with("output begins\n"));
        assert!(captured.ends_with("\noutput ends\n"));
        assert!(captured.contains("[Agent output truncated]"));
        assert!(captured.lines().any(|line| {
            serde_json::from_str::<serde_json::Value>(line)
                .is_ok_and(|value| value["error"]["code"] == 429)
        }));
    }

    #[test]
    fn oversized_dropped_result_keeps_nested_error_metadata_near_the_end() {
        let mut output = BoundedOutput::default();
        output.append(&vec![b'x'; OUTPUT_BYTES / 2]);
        output.append(b"\n{\"event\":\"result\",\"result\":{\"text\":\"");
        for _ in 0..150 {
            output.append(&[b'y'; 8192]);
        }
        output.append(b"\",\"error\":{\"error_code\":429,\"message\":\"Try again later\"}}}\n");
        output.append(&vec![b'z'; OUTPUT_BYTES / 2]);

        let captured = output.into_string();
        assert!(captured.len() < OUTPUT_BYTES + 1024);
        assert!(captured.lines().any(|line| {
            serde_json::from_str::<serde_json::Value>(line)
                .is_ok_and(|value| value["result"]["error"]["error_code"] == 429)
        }));
    }

    #[test]
    fn oversized_dropped_tool_payload_is_not_a_top_level_execution_error() {
        let mut output = BoundedOutput::default();
        output.append(&vec![b'x'; OUTPUT_BYTES / 2]);
        output.append(b"\n{\"event\":\"tool_result\",\"output\":\"");
        for _ in 0..150 {
            output.append(&[b'y'; 8192]);
        }
        output.append(b"\",\"result\":{\"type\":\"error\",\"error\":{\"code\":429}}}\n");
        output.append(&vec![b'z'; OUTPUT_BYTES / 2]);

        assert!(!output.into_string().contains("429"));
    }

    #[test]
    fn dropped_result_lines_do_not_evict_execution_errors() {
        let mut output = BoundedOutput::default();
        output.append(&vec![b'x'; OUTPUT_BYTES / 2]);
        output.append(b"\n{\"type\":\"turn.failed\",\"error\":\"Unexpected failure\"}\n");
        let result = format!(
            "{{\"type\":\"result\",\"result\":\"{}\"}}\n",
            "y".repeat(8192)
        );
        for _ in 0..10 {
            output.append(result.as_bytes());
        }
        output.append(&vec![b'z'; OUTPUT_BYTES / 2]);

        let captured = output.into_string();
        assert!(captured.len() < OUTPUT_BYTES + 33 * 1024);
        assert!(captured.contains("\"type\":\"turn.failed\""));
        assert!(captured.contains("\"type\":\"result\""));
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::{ffi::c_void, path::PathBuf, time::Instant};

    pub(super) const CREATE_NO_WINDOW: u32 = 0x08000000;
    pub(super) const CREATE_SUSPENDED: u32 = 0x00000004;
    const SNAPSHOT_THREADS: u32 = 0x00000004;
    const THREAD_SUSPEND_RESUME: u32 = 0x0002;
    const EXTENDED_LIMIT_INFORMATION: i32 = 9;
    const JOB_KILL_ON_CLOSE: u32 = 0x00002000;

    #[repr(C)]
    #[derive(Default)]
    struct ThreadEntry {
        size: u32,
        usage_count: u32,
        thread_id: u32,
        process_id: u32,
        base_priority: i32,
        priority_delta: i32,
        flags: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct BasicJobLimits {
        process_time_limit: i64,
        job_time_limit: i64,
        flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct ExtendedJobLimits {
        basic: BasicJobLimits,
        io_counters: [u64; 6],
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory: usize,
        peak_job_memory: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(attrs: *const c_void, name: *const u16) -> RawHandle;
        fn SetInformationJobObject(
            job: RawHandle,
            class: i32,
            info: *const c_void,
            length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: RawHandle, process: RawHandle) -> i32;
        fn TerminateJobObject(job: RawHandle, exit_code: u32) -> i32;
        fn CreateToolhelp32Snapshot(flags: u32, process: u32) -> RawHandle;
        fn Thread32First(snapshot: RawHandle, entry: *mut ThreadEntry) -> i32;
        fn Thread32Next(snapshot: RawHandle, entry: *mut ThreadEntry) -> i32;
        fn OpenThread(access: u32, inherit: i32, id: u32) -> RawHandle;
        fn ResumeThread(thread: RawHandle) -> u32;
        fn PeekNamedPipe(
            pipe: RawHandle,
            buffer: *mut c_void,
            buffer_size: u32,
            read: *mut u32,
            available: *mut u32,
            remaining: *mut u32,
        ) -> i32;
        fn CancelSynchronousIo(thread: RawHandle) -> i32;
    }

    fn create_kill_on_close_job(child: &Child) -> io::Result<OwnedHandle> {
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = unsafe { OwnedHandle::from_raw_handle(job) };
        let mut limits = ExtendedJobLimits::default();
        limits.basic.flags = JOB_KILL_ON_CLOSE;
        let configured = unsafe {
            SetInformationJobObject(
                job.as_raw_handle(),
                EXTENDED_LIMIT_INFORMATION,
                (&limits as *const ExtendedJobLimits).cast(),
                std::mem::size_of_val(&limits) as u32,
            )
        };
        if configured == 0 {
            return Err(io::Error::last_os_error());
        }
        if unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }

    fn resume_primary_thread(process_id: u32) -> io::Result<()> {
        let snapshot = unsafe { CreateToolhelp32Snapshot(SNAPSHOT_THREADS, 0) };
        if snapshot as isize == -1 {
            return Err(io::Error::last_os_error());
        }
        let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
        let mut entry = ThreadEntry {
            size: std::mem::size_of::<ThreadEntry>() as u32,
            ..ThreadEntry::default()
        };
        let mut found = unsafe { Thread32First(snapshot.as_raw_handle(), &mut entry) };
        while found != 0 {
            if entry.process_id == process_id {
                let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.thread_id) };
                if thread.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let thread = unsafe { OwnedHandle::from_raw_handle(thread) };
                return match unsafe { ResumeThread(thread.as_raw_handle()) } {
                    1 => Ok(()),
                    u32::MAX => Err(io::Error::last_os_error()),
                    _ => Err(io::Error::other("Runner thread suspension state changed")),
                };
            }
            entry.size = std::mem::size_of::<ThreadEntry>() as u32;
            found = unsafe { Thread32Next(snapshot.as_raw_handle(), &mut entry) };
        }
        Err(io::Error::other("Could not locate suspended runner thread"))
    }

    pub(super) fn contain_and_resume(mut child: Child) -> io::Result<(Child, OwnedHandle)> {
        let result = create_kill_on_close_job(&child).and_then(|job| {
            resume_primary_thread(child.id())?;
            Ok(job)
        });
        match result {
            Ok(job) => Ok((child, job)),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                Err(error)
            }
        }
    }

    pub(super) fn terminate_job(job: &OwnedHandle) {
        unsafe { TerminateJobObject(job.as_raw_handle(), 1) };
    }

    pub(super) fn taskkill(pid: u32) {
        let Some(root) = std::env::var_os("SystemRoot").map(PathBuf::from) else {
            return;
        };
        if !root.is_absolute() {
            return;
        }
        let Ok(mut kill) = Command::new(root.join("System32").join("taskkill.exe"))
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        else {
            return;
        };
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if !matches!(kill.try_wait(), Ok(None)) {
                return;
            }
            thread::sleep(PIPE_POLL);
        }
        let _ = kill.kill();
        let _ = kill.wait();
    }

    pub(super) fn readable_bytes(pipe: RawHandle) -> io::Result<usize> {
        let mut available = 0;
        let success = unsafe {
            PeekNamedPipe(
                pipe,
                std::ptr::null_mut(),
                0,
                std::ptr::null_mut(),
                &mut available,
                std::ptr::null_mut(),
            )
        };
        if success == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(available as usize)
    }

    pub(super) fn cancel_synchronous_io(thread: RawHandle) {
        unsafe { CancelSynchronousIo(thread) };
    }
}
