#!/usr/bin/env node
// Explicit opt-in real-device acceptance. Installs only uniquely named temporary
// no-code fixtures; never launches them, and uninstalls them in finally.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const serial = process.env.TESTBENCH_SIGNATURE_SERIAL;
if (!serial) throw new Error("必须显式设置 TESTBENCH_SIGNATURE_SERIAL，禁止自动选择设备");
const root = resolve(import.meta.dirname, "../..");
const sdk = process.env.ANDROID_SDK_ROOT || process.env.ANDROID_HOME || join(homedir(), "Library/Android/sdk");
const tools = join(sdk, "build-tools", process.env.SIGNATURE_BUILD_TOOLS || "35.0.1");
const adb = join(sdk, "platform-tools", process.platform === "win32" ? "adb.exe" : "adb");
const apksigner = join(tools, process.platform === "win32" ? "apksigner.bat" : "apksigner");
const aapt = join(tools, process.platform === "win32" ? "aapt.exe" : "aapt");
const keytool = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin/keytool") : "keytool";
const temp = mkdtempSync(join(tmpdir(), "testbench-signature-acceptance-"));
const installed = [];
function run(command, args, extra = {}) {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", timeout: 120000, ...extra });
  if (result.error || result.status !== 0) throw new Error(`${command} failed: ${result.error?.message || result.stderr || result.stdout}`);
  return (result.stdout || "").trim();
}
const device = (...args) => run(adb, ["-s", serial, ...args]);
try {
  const sdkVersion = Number(device("shell", "getprop", "ro.build.version.sdk"));
  const user = device("shell", "am", "get-current-user");
  assert.equal(user, "0", "fixture 安装验收仅支持显式选择的 owner 用户");
  assert.ok(sdkVersion >= 28, "轮换验收需要 Android API 28+");
  const certificates = [];
  for (const name of ["old", "new"]) {
    const store = join(temp, `${name}.jks`);
    run(keytool, ["-genkeypair", "-keystore", store, "-storetype", "JKS", "-storepass", "testbench-fixture", "-keypass", "testbench-fixture", "-alias", name, "-keyalg", "RSA", "-keysize", "2048", "-validity", "2", "-dname", `CN=TestBench temporary ${name}`]);
    const cert = join(temp, `${name}.der`);
    run(keytool, ["-exportcert", "-keystore", store, "-storepass", "testbench-fixture", "-alias", name, "-file", cert]);
    certificates.push(createHash("sha256").update(readFileSync(cert)).digest("hex"));
  }
  const key = (name) => ["--ks", join(temp, `${name}.jks`), "--ks-key-alias", name, "--ks-pass", "pass:testbench-fixture", "--key-pass", "pass:testbench-fixture"];
  const lineage = join(temp, "lineage");
  run(apksigner, ["rotate", "--out", lineage, "--old-signer", ...key("old"), "--new-signer", ...key("new")]);
  const prefix = `com.testbench.signaturecheck.t${Date.now()}`;
  const cases = [];
  for (const kind of ["single", "multiple", "rotated"]) {
    const packageName = `${prefix}.${kind}`;
    mkdirSync(join(temp, kind));
    const manifest = join(temp, kind, "AndroidManifest.xml");
    const unsigned = join(temp, `${kind}-unsigned.apk`);
    const signed = join(temp, `${kind}.apk`);
    writeFileSync(manifest, `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${packageName}" android:versionCode="1"><uses-sdk android:minSdkVersion="23" android:targetSdkVersion="28"/><application android:hasCode="false" android:label="TestBench temporary signature fixture"/></manifest>`);
    run(aapt, ["package", "-f", "-M", manifest, "-I", join(sdk, "platforms/android-28/android.jar"), "-F", unsigned]);
    let args = ["sign", ...key("old")];
    if (kind !== "single") args.push("--next-signer", ...key("new"));
    if (kind === "multiple") args.push("--v3-signing-enabled", "false", "--v4-signing-enabled", "false");
    if (kind === "rotated") args.push("--lineage", lineage, "--rotation-min-sdk-version", "28");
    args.push("--out", signed, unsigned);
    run(apksigner, args);
    const verify = run(apksigner, ["verify", "--min-sdk-version", String(sdkVersion), "--max-sdk-version", String(sdkVersion), "--print-certs", signed]);
    const reported = [...verify.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([a-f0-9]{64})$/gm)].map((match) => match[1]);
    const expected = kind === "multiple" ? [...certificates].sort() : [certificates[kind === "rotated" ? 1 : 0]];
    assert.deepEqual([...new Set(reported)].sort(), expected, `${kind}: independent apksigner check`);
    // Record before attempting install so even a partially reported install is cleaned up.
    installed.push(packageName);
    assert.match(device("install", "--user", user, signed), /Success/);
    cases.push({ package: packageName, sha256: expected.join(",") });
  }
  // A real pre-existing app provides a comparison outside our generated fixtures.
  const source = device("shell", "pm", "path", "com.android.settings").split(/\r?\n/).find((line) => line.endsWith("/base.apk"))
    || device("shell", "pm", "path", "com.android.settings").split(/\r?\n/)[0];
  const apk = join(temp, "settings.apk");
  device("pull", source.replace(/^package:/, ""), apk);
  assert.ok(existsSync(apk));
  const verify = run(apksigner, ["verify", "--min-sdk-version", String(sdkVersion), "--max-sdk-version", String(sdkVersion), "--print-certs", apk]);
  const expected = [...new Set([...verify.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([a-f0-9]{64})$/gm)].map((match) => match[1]))].sort();
  assert.ok(expected.length);
  cases.push({ package: "com.android.settings", sha256: expected.join(",") });
  const caseFile = join(temp, "cases.json");
  writeFileSync(caseFile, JSON.stringify(cases));
  run("cargo", ["test", "--manifest-path", "src-tauri/Cargo.toml", "connected_device_certificate_fixtures", "--", "--ignored", "--nocapture"], {
    env: { ...process.env, TESTBENCH_SIGNATURE_SERIAL: serial, TESTBENCH_SIGNATURE_CASES: caseFile }, stdio: "inherit",
  });
  console.log(`真机验收通过：Android API ${sdkVersion}，单证书、多证书、轮换证书、系统应用独立比对、未安装应用和用户切换保护`);
} finally {
  for (const packageName of installed) {
    const result = spawnSync(adb, ["-s", serial, "uninstall", packageName], { encoding: "utf8", timeout: 15000 });
    if (result.status !== 0 || !result.stdout.includes("Success")) {
      console.error(`临时测试应用清理失败：${packageName}: ${result.stderr || result.stdout}`);
      process.exitCode = 1;
    }
  }
  rmSync(temp, { recursive: true, force: true });
}
