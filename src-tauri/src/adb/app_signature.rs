//! Current-user package discovery and current signing-certificate fingerprints.
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Read;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use super::adb_command;

const HELPER: &[u8] = include_bytes!("../../../android-helper/app-signature.dex");
const OUTPUT_LIMIT: usize = 256 * 1024;
static NEXT_TASK: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledSignatureApps {
    pub device: String,
    pub user_id: u32,
    pub packages: Vec<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSignature {
    pub device: String,
    pub package: String,
    pub user_id: u32,
    pub sdk: u32,
    pub fingerprints: Vec<String>,
    pub sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HelperEvent {
    schema_version: u32,
    event: String,
    package: Option<String>,
    user_id: Option<u32>,
    sdk: Option<u32>,
    fingerprints: Option<Vec<String>>,
    error: Option<String>,
}

#[derive(Clone, Default)]
pub struct SignatureController {
    running: Arc<AtomicU64>,
    cancelled: Arc<AtomicBool>,
}

struct TaskGuard(Arc<AtomicU64>);
impl Drop for TaskGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl SignatureController {
    fn begin(&self, device: &str) -> Result<TaskGuard, String> {
        if device.trim().is_empty() {
            return Err("请先连接并选择设备".into());
        }
        self.running.fetch_add(1, Ordering::SeqCst);
        let guard = TaskGuard(self.running.clone());
        if self.cancelled.load(Ordering::SeqCst) {
            return Err("应用正在退出或更新，签名查询已取消".into());
        }
        Ok(guard)
    }

    /// Called before update/exit. Every in-flight adb checks cancellation and
    /// kills/waits its child; the short cleanup command gets its own deadline.
    pub fn stop(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        let deadline = Instant::now() + Duration::from_secs(4);
        while self.running.load(Ordering::SeqCst) != 0 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
    }

    fn adb(&self, device: &str, args: &[&str], stage: &str) -> Result<String, String> {
        let mut cmd = adb_command();
        cmd.arg("-s").arg(device).args(args);
        let output = capture(&mut cmd, &self.cancelled, Duration::from_secs(15))
            .map_err(|e| format!("{stage}失败：{e}"))?;
        if !output.status.success() {
            return Err(format!("{stage}失败：{}", output_detail(&output)));
        }
        String::from_utf8(output.stdout).map_err(|_| format!("{stage}失败：设备返回了无效 UTF-8"))
    }

    fn current_user(&self, device: &str) -> Result<u32, String> {
        let output = self.adb(
            device,
            &["shell", "am", "get-current-user"],
            "读取 Android 用户",
        )?;
        output
            .trim()
            .parse()
            .map_err(|_| format!("无法识别当前 Android 用户：{}", output.trim()))
    }

    fn check_user(&self, device: &str, expected: u32) -> Result<(), String> {
        if self.current_user(device)? != expected {
            return Err("设备的 Android 用户已切换，请刷新应用列表后重试".into());
        }
        Ok(())
    }

    pub fn list_apps(&self, device: &str) -> Result<InstalledSignatureApps, String> {
        let _task = self.begin(device)?;
        let user_id = self.current_user(device)?;
        let user = user_id.to_string();
        let output = self.adb(
            device,
            &["shell", "pm", "list", "packages", "--user", &user],
            "扫描已安装应用",
        )?;
        let packages = parse_packages(&output)?;
        self.check_user(device, user_id)?;
        Ok(InstalledSignatureApps {
            device: device.into(),
            user_id,
            packages,
        })
    }

    pub fn read(&self, device: &str, package: &str, user_id: u32) -> Result<AppSignature, String> {
        if !valid_package(package) {
            return Err("应用包名格式无效".into());
        }
        let _task = self.begin(device)?;
        self.check_user(device, user_id)?;
        let nonce = NEXT_TASK.fetch_add(1, Ordering::SeqCst);
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_nanos();
        let name = format!("testbench-signature-{}-{stamp}-{nonce}", std::process::id());
        let local = std::env::temp_dir().join(&name);
        fs::create_dir(&local).map_err(|e| format!("无法创建签名查询临时目录：{e}"))?;
        let _local_guard = TempDir(local.clone());
        let file = local.join("helper.dex");
        fs::write(&file, HELPER).map_err(|e| format!("无法写入签名读取 helper：{e}"))?;
        let remote = format!("/data/local/tmp/{name}.dex");
        let result = (|| {
            self.adb(
                device,
                &[
                    "push",
                    file.to_str().ok_or("临时路径不是有效 Unicode")?,
                    &remote,
                ],
                "传输签名读取 helper",
            )?;
            self.adb(
                device,
                &["shell", "chmod", "444", &remote],
                "准备签名读取 helper",
            )?;
            let classpath = format!("CLASSPATH={remote}");
            let user = user_id.to_string();
            let mut cmd = adb_command();
            cmd.args([
                "-s",
                device,
                "shell",
                &classpath,
                "app_process",
                "/",
                "com.testbench.signature.Main",
                package,
                &user,
                &remote,
            ]);
            let output = capture(&mut cmd, &self.cancelled, Duration::from_secs(15))
                .map_err(|e| format!("读取签名证书失败：{e}"))?;
            let result = parse_signature(&output, device, package, user_id)?;
            self.check_user(device, user_id)?;
            Ok(result)
        })();
        // The helper also unlinks itself as soon as it starts. Cleanup still
        // runs after a failed push/start, with cancellation independent of work.
        let mut cleanup = adb_command();
        cleanup.args(["-s", device, "shell", "rm", "-f", &remote]);
        match capture(
            &mut cleanup,
            &AtomicBool::new(false),
            Duration::from_secs(2),
        ) {
            Ok(output) if output.status.success() => {}
            other => log::warn!(
                "签名查询临时文件清理未完成：device={device} path={remote} detail={other:?}"
            ),
        }
        result
    }
}

struct TempDir(std::path::PathBuf);
impl Drop for TempDir {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.0) {
            log::warn!("签名查询本机临时目录清理失败：{error}");
        }
    }
}

fn valid_package(package: &str) -> bool {
    !package.is_empty()
        && package.len() <= 255
        && package.split('.').all(|part| {
            let mut chars = part.chars();
            matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
                && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
}

fn parse_packages(output: &str) -> Result<Vec<String>, String> {
    let mut packages = Vec::new();
    for line in output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        let package = line
            .strip_prefix("package:")
            .filter(|p| valid_package(p))
            .ok_or_else(|| format!("扫描已安装应用失败：无法识别设备返回：{line}"))?;
        packages.push(package.to_string());
    }
    packages.sort();
    packages.dedup();
    Ok(packages)
}

fn parse_signature(
    output: &Output,
    device: &str,
    package: &str,
    user_id: u32,
) -> Result<AppSignature, String> {
    let text =
        std::str::from_utf8(&output.stdout).map_err(|_| "签名读取 helper 返回了无效 UTF-8")?;
    let event: HelperEvent = serde_json::from_str(text.trim())
        .map_err(|_| format!("签名读取 helper 未返回有效结果：{}", output_detail(output)))?;
    if event.schema_version != 1 {
        return Err("签名读取 helper 协议版本不兼容".into());
    }
    if event.event == "fatal" {
        return Err(format!(
            "读取签名证书失败：{}",
            event.error.unwrap_or_else(|| "系统未提供错误详情".into())
        ));
    }
    if !output.status.success() || event.event != "completed" {
        return Err(format!(
            "签名读取 helper 未正常完成：{}",
            output_detail(output)
        ));
    }
    if event.package.as_deref() != Some(package) || event.user_id != Some(user_id) {
        return Err("签名结果与目标应用或 Android 用户不一致，请重新读取".into());
    }
    let sdk = event
        .sdk
        .filter(|sdk| *sdk >= 23)
        .ok_or("签名结果缺少受支持的 Android SDK 版本")?;
    let mut fingerprints = event
        .fingerprints
        .filter(|v| !v.is_empty())
        .ok_or("系统未返回当前签名证书")?;
    if fingerprints.iter().any(|v| {
        v.len() != 64
            || !v
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    }) {
        return Err("签名证书 SHA-256 格式无效，应为 64 位小写十六进制".into());
    }
    fingerprints.sort();
    fingerprints.dedup();
    let sha256 = fingerprints.join(",");
    Ok(AppSignature {
        device: device.into(),
        package: package.into(),
        user_id,
        sdk,
        fingerprints,
        sha256,
    })
}

fn output_detail(output: &Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let text = if stderr.trim().is_empty() {
        stdout.trim()
    } else {
        stderr.trim()
    };
    if text.is_empty() {
        format!("子进程退出码 {:?}，没有返回详情", output.status.code())
    } else {
        text.chars().take(2000).collect()
    }
}

fn drain(mut reader: impl Read) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    let mut buf = [0u8; 8192];
    let mut overflow = false;
    loop {
        let count = reader.read(&mut buf).map_err(|e| e.to_string())?;
        if count == 0 {
            break;
        }
        let remaining = OUTPUT_LIMIT.saturating_sub(bytes.len());
        bytes.extend_from_slice(&buf[..count.min(remaining)]);
        overflow |= count > remaining;
    }
    if overflow {
        Err("子进程输出超过 256 KiB 限制".into())
    } else {
        Ok(bytes)
    }
}

fn drain_stderr(mut reader: impl Read) -> Result<Vec<u8>, String> {
    const TAIL_LIMIT: usize = 64 * 1024;
    let mut tail = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        let count = reader.read(&mut buf).map_err(|e| e.to_string())?;
        if count == 0 {
            break;
        }
        tail.extend_from_slice(&buf[..count]);
        if tail.len() > TAIL_LIMIT {
            tail.drain(..tail.len() - TAIL_LIMIT);
        }
    }
    Ok(tail)
}

/// Drain both streams concurrently, bound memory, and always kill/reap a timed
/// out or cancelled adb child. No wait_with_output after an undrained stderr.
fn capture(cmd: &mut Command, cancelled: &AtomicBool, timeout: Duration) -> Result<Output, String> {
    if cancelled.load(Ordering::SeqCst) {
        return Err("查询已取消".into());
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法执行 adb：{e}"))?;
    let stdout = child.stdout.take().ok_or("无法读取 adb stdout")?;
    let stderr = child.stderr.take().ok_or("无法读取 adb stderr")?;
    let out_reader = thread::spawn(move || drain(stdout));
    let err_reader = thread::spawn(move || drain_stderr(stderr));
    let started = Instant::now();
    let status = loop {
        if cancelled.load(Ordering::SeqCst) || started.elapsed() >= timeout {
            let reason = if cancelled.load(Ordering::SeqCst) {
                "查询已取消"
            } else {
                "设备命令超时，请检查设备连接后重试"
            };
            let _ = child.kill();
            let _ = child.wait();
            break Err(reason.to_string());
        }
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) => thread::sleep(Duration::from_millis(20)),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                break Err(format!("无法等待 adb：{error}"));
            }
        }
    };
    let stdout = out_reader.join().map_err(|_| "adb stdout 读取线程异常")?;
    let stderr = err_reader.join().map_err(|_| "adb stderr 读取线程异常")?;
    Ok(Output {
        status: status?,
        stdout: stdout?,
        stderr: stderr?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::ExitStatus;

    #[test]
    #[ignore = "requires an explicitly selected adb device and prepared certificate fixtures"]
    fn connected_device_certificate_fixtures() {
        let serial = std::env::var("TESTBENCH_SIGNATURE_SERIAL").expect("explicit device serial");
        let cases: Vec<serde_json::Value> = serde_json::from_str(
            &fs::read_to_string(std::env::var("TESTBENCH_SIGNATURE_CASES").expect("fixture file"))
                .unwrap(),
        )
        .unwrap();
        let controller = SignatureController::default();
        let apps = controller.list_apps(&serial).unwrap();
        for case in cases {
            let package = case["package"].as_str().unwrap();
            assert!(apps.packages.iter().any(|p| p == package));
            let result = controller.read(&serial, package, apps.user_id).unwrap();
            assert_eq!(result.sha256, case["sha256"].as_str().unwrap(), "{package}");
            println!(
                "DEVICE_SIGNATURE_PASSED {} {}",
                result.package, result.sha256
            );
        }
        let error = controller
            .read(
                &serial,
                "com.testbench.signaturecheck.not_installed",
                apps.user_id,
            )
            .unwrap_err();
        assert!(
            error.contains("未安装") || error.contains("不可见"),
            "{error}"
        );
        assert!(controller
            .read(&serial, "com.android.settings", apps.user_id + 1000)
            .unwrap_err()
            .contains("用户已切换"));
    }

    fn output(json: serde_json::Value, success: bool) -> Output {
        #[cfg(unix)]
        let status = {
            use std::os::unix::process::ExitStatusExt;
            ExitStatus::from_raw(if success { 0 } else { 256 })
        };
        #[cfg(windows)]
        let status = {
            use std::os::windows::process::ExitStatusExt;
            ExitStatus::from_raw(if success { 0 } else { 1 })
        };
        Output {
            status,
            stdout: json.to_string().into_bytes(),
            stderr: vec![],
        }
    }

    fn completed(fingerprints: serde_json::Value) -> serde_json::Value {
        serde_json::json!({"schemaVersion":1,"event":"completed","package":"test.app","userId":10,"sdk":30,"fingerprints":fingerprints})
    }

    #[test]
    fn validates_and_normalizes_current_fingerprints() {
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        let result = parse_signature(
            &output(completed(serde_json::json!([b, a, b])), true),
            "serial",
            "test.app",
            10,
        )
        .unwrap();
        assert_eq!(result.sha256, format!("{a},{b}"));
        assert_eq!(result.fingerprints.len(), 2);
        assert_eq!(
            parse_signature(
                &output(completed(serde_json::json!([a])), true),
                "serial",
                "test.app",
                10
            )
            .unwrap()
            .sha256,
            a
        );
    }

    #[test]
    fn rejects_empty_partial_invalid_and_wrong_identity() {
        for invalid in [
            serde_json::json!([]),
            serde_json::json!(["a".repeat(64), "x"]),
            serde_json::json!(["A".repeat(64)]),
            serde_json::json!(["aa:".repeat(32)]),
            serde_json::Value::Null,
        ] {
            assert!(
                parse_signature(&output(completed(invalid), true), "s", "test.app", 10).is_err()
            );
        }
        let valid = output(completed(serde_json::json!(["a".repeat(64)])), true);
        assert!(parse_signature(&valid, "s", "other.app", 10).is_err());
        assert!(parse_signature(&valid, "s", "test.app", 0).is_err());
        assert!(parse_signature(
            &output(completed(serde_json::json!(["a".repeat(64)])), false),
            "s",
            "test.app",
            10
        )
        .is_err());
        let fatal = output(
            serde_json::json!({"schemaVersion":1,"event":"fatal","error":"SecurityException: permission denied"}),
            false,
        );
        assert!(parse_signature(&fatal, "s", "test.app", 10)
            .unwrap_err()
            .contains("permission denied"));
    }

    #[test]
    fn rejects_malformed_incompatible_or_incomplete_protocol() {
        for field in ["schemaVersion", "event", "sdk", "package", "userId"] {
            let mut event = completed(serde_json::json!(["a".repeat(64)]));
            event.as_object_mut().unwrap().remove(field);
            assert!(parse_signature(&output(event, true), "s", "test.app", 10).is_err());
        }
        for (field, value) in [
            ("schemaVersion", serde_json::json!(2)),
            ("event", serde_json::json!("progress")),
            ("sdk", serde_json::json!(0)),
        ] {
            let mut event = completed(serde_json::json!(["a".repeat(64)]));
            event[field] = value;
            assert!(parse_signature(&output(event, true), "s", "test.app", 10).is_err());
        }
        let mut raw = output(serde_json::json!({}), true);
        raw.stdout = b"not json".to_vec();
        assert!(parse_signature(&raw, "s", "test.app", 10).is_err());
        raw.stdout = vec![255];
        assert!(parse_signature(&raw, "s", "test.app", 10)
            .unwrap_err()
            .contains("UTF-8"));
        assert!(drain(std::io::Cursor::new(vec![0; OUTPUT_LIMIT + 1])).is_err());
    }

    #[test]
    fn shutdown_cancels_all_tasks_and_rejects_new_work() {
        let controller = SignatureController::default();
        assert!(controller.begin("").is_err());
        let first = controller.begin("device-a").unwrap();
        let second = controller.begin("device-b").unwrap();
        assert_eq!(controller.running.load(Ordering::SeqCst), 2);
        drop(first);
        drop(second);
        controller.stop();
        assert!(controller.begin("device-c").is_err());
        assert_eq!(controller.running.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn installed_packages_support_system_package_and_reject_shell_input() {
        assert_eq!(
            parse_packages("package:z.app\r\npackage:android\npackage:z.app\n").unwrap(),
            ["android", "z.app"]
        );
        assert!(parse_packages("Error: user not found").is_err());
        for package in ["a;id", "a b", "a..b", "a/xx", "", "a.$(id)", "a\nb"] {
            assert!(!valid_package(package));
        }
    }

    #[cfg(unix)]
    #[test]
    fn process_timeout_cancellation_and_large_stderr_do_not_hang() {
        let mut slow = Command::new("sh");
        slow.args(["-c", "exec sleep 5"]);
        let started = Instant::now();
        assert!(capture(
            &mut slow,
            &AtomicBool::new(false),
            Duration::from_millis(60)
        )
        .unwrap_err()
        .contains("超时"));
        assert!(started.elapsed() < Duration::from_secs(2));
        let mut command = Command::new("sh");
        command.args(["-c", "printf result; head -c 100000 /dev/zero >&2"]);
        let result = capture(
            &mut command,
            &AtomicBool::new(false),
            Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(result.stdout, b"result");
        assert_eq!(result.stderr.len(), 64 * 1024);
        assert!(
            capture(&mut command, &AtomicBool::new(true), Duration::from_secs(2))
                .unwrap_err()
                .contains("取消")
        );
        let cancelled = Arc::new(AtomicBool::new(false));
        let signal = cancelled.clone();
        let stopper = thread::spawn(move || {
            thread::sleep(Duration::from_millis(60));
            signal.store(true, Ordering::SeqCst);
        });
        let mut active = Command::new("sh");
        active.args(["-c", "exec sleep 5"]);
        let started = Instant::now();
        assert!(capture(&mut active, &cancelled, Duration::from_secs(3))
            .unwrap_err()
            .contains("取消"));
        stopper.join().unwrap();
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
