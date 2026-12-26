use serde::Serialize;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CpuSnapshot {
    pub cores: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_percent: Option<f64>,
    pub load_avg: Vec<f64>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MemorySnapshot {
    pub total_bytes: u64,
    pub free_bytes: u64,
    pub used_bytes: u64,
    pub usage_percent: f64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DiskSnapshot {
    pub total_bytes: u64,
    pub free_bytes: u64,
    pub used_bytes: u64,
    pub usage_percent: f64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SystemResourceSnapshot {
    pub cpu: CpuSnapshot,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory: Option<MemorySnapshot>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk: Option<DiskSnapshot>,
    pub updated_at: String,
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn format_iso_timestamp_utc() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let total_secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant's civil-from-days algorithm (UTC Gregorian calendar).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn collect_load_avg() -> Vec<f64> {
    #[cfg(unix)]
    {
        let mut load = [0.0f64; 3];
        let count = unsafe { libc::getloadavg(load.as_mut_ptr(), 3) };
        if count > 0 {
            return load[..count as usize]
                .iter()
                .map(|v| (v * 100.0).round() / 100.0)
                .collect();
        }
    }
    Vec::new()
}

#[cfg(target_os = "macos")]
fn collect_memory() -> Option<MemorySnapshot> {
    let memsize_out = std::process::Command::new("sysctl")
        .args(["-n", "hw.memsize"])
        .output()
        .ok()?;
    if !memsize_out.status.success() {
        return None;
    }
    let total_bytes: u64 = String::from_utf8_lossy(&memsize_out.stdout)
        .trim()
        .parse()
        .ok()?;
    if total_bytes == 0 {
        return None;
    }

    let vm_out = std::process::Command::new("vm_stat").output().ok()?;
    if !vm_out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&vm_out.stdout);
    let mut page_size: u64 = 4096;
    let mut free_pages: u64 = 0;
    let mut inactive_pages: u64 = 0;
    let mut speculative_pages: u64 = 0;

    for line in text.lines() {
        if let Some(rest) = line.split("page size of ").nth(1) {
            if let Some(num) = rest.split_whitespace().next() {
                if let Ok(parsed) = num.parse::<u64>() {
                    if parsed > 0 {
                        page_size = parsed;
                    }
                }
            }
            continue;
        }
        let parse_pages = |prefix: &str| -> Option<u64> {
            line.strip_prefix(prefix)?
                .trim()
                .trim_end_matches('.')
                .parse::<u64>()
                .ok()
        };
        if let Some(v) = parse_pages("Pages free:") {
            free_pages = v;
        } else if let Some(v) = parse_pages("Pages inactive:") {
            inactive_pages = v;
        } else if let Some(v) = parse_pages("Pages speculative:") {
            speculative_pages = v;
        }
    }

    let available_bytes = free_pages
        .saturating_add(inactive_pages)
        .saturating_add(speculative_pages)
        .saturating_mul(page_size)
        .min(total_bytes);
    let used_bytes = total_bytes.saturating_sub(available_bytes);
    let usage_percent = round1((used_bytes as f64 / total_bytes as f64) * 100.0);

    Some(MemorySnapshot {
        total_bytes,
        free_bytes: available_bytes,
        used_bytes,
        usage_percent,
    })
}

#[cfg(target_os = "linux")]
fn collect_memory() -> Option<MemorySnapshot> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    let mut total_kb: Option<u64> = None;
    let mut available_kb: Option<u64> = None;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            total_kb = rest.split_whitespace().next().and_then(|v| v.parse().ok());
        } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
            available_kb = rest.split_whitespace().next().and_then(|v| v.parse().ok());
        }
    }
    let total_bytes = total_kb?.saturating_mul(1024);
    if total_bytes == 0 {
        return None;
    }
    let free_bytes = available_kb.unwrap_or(0).saturating_mul(1024).min(total_bytes);
    let used_bytes = total_bytes.saturating_sub(free_bytes);
    let usage_percent = round1((used_bytes as f64 / total_bytes as f64) * 100.0);
    Some(MemorySnapshot {
        total_bytes,
        free_bytes,
        used_bytes,
        usage_percent,
    })
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn collect_memory() -> Option<MemorySnapshot> {
    None
}

#[cfg(unix)]
fn collect_disk() -> Option<DiskSnapshot> {
    let root = std::ffi::CString::new("/").ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(root.as_ptr(), &mut stat) };
    if rc != 0 {
        return None;
    }
    let block_size = if stat.f_frsize > 0 {
        stat.f_frsize as u64
    } else {
        stat.f_bsize as u64
    };
    let total_bytes = (stat.f_blocks as u64).saturating_mul(block_size);
    if total_bytes == 0 {
        return None;
    }
    let free_bytes = (stat.f_bavail as u64)
        .saturating_mul(block_size)
        .min(total_bytes);
    let used_bytes = total_bytes.saturating_sub(free_bytes);
    let usage_percent = round1((used_bytes as f64 / total_bytes as f64) * 100.0);
    Some(DiskSnapshot {
        total_bytes,
        free_bytes,
        used_bytes,
        usage_percent,
    })
}

#[cfg(not(unix))]
fn collect_disk() -> Option<DiskSnapshot> {
    None
}

#[tauri::command]
pub fn collect_system_resources() -> SystemResourceSnapshot {
    let cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    let load_avg = collect_load_avg();
    let usage_percent = load_avg
        .first()
        .map(|load_1m| round1(((*load_1m / cores as f64) * 100.0).clamp(0.0, 100.0)));

    SystemResourceSnapshot {
        cpu: CpuSnapshot {
            cores,
            usage_percent,
            load_avg,
        },
        memory: collect_memory(),
        disk: collect_disk(),
        updated_at: format_iso_timestamp_utc(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collect_system_resources_returns_valid_snapshot() {
        let snap = collect_system_resources();
        assert!(snap.cpu.cores >= 1);
        assert!(snap.updated_at.ends_with('Z'));
        if let Some(usage) = snap.cpu.usage_percent {
            assert!((0.0..=100.0).contains(&usage));
        }
        if let Some(mem) = snap.memory {
            assert!(mem.total_bytes >= mem.used_bytes);
            assert!((0.0..=100.0).contains(&mem.usage_percent));
        }
        if let Some(disk) = snap.disk {
            assert!(disk.total_bytes >= disk.used_bytes);
            assert!((0.0..=100.0).contains(&disk.usage_percent));
        }
    }
}
