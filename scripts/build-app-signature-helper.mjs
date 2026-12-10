#!/usr/bin/env node
// Only maintainers need a JDK/Android SDK to regenerate the embedded helper.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const folder = join(root, "android-helper");
const source = join(folder, "src/com/testbench/signature/Main.java");
const dex = join(folder, "app-signature.dex");
const manifest = join(folder, "manifest.json");
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const sourceSha = () => createHash("sha256").update(readFileSync(source, "utf8").replace(/\r\n/g, "\n")).digest("hex");

if (process.argv.includes("--check")) {
  const recorded = JSON.parse(readFileSync(manifest, "utf8"));
  if (recorded.sourceSha256 !== sourceSha() || recorded.dexSha256 !== sha(dex)
    || !readFileSync(dex).subarray(0, 8).equals(Buffer.from("dex\n035\0"))) {
    throw new Error("签名 helper 已过期或损坏，请执行 node scripts/build-app-signature-helper.mjs 重新生成");
  }
  console.log("签名 helper 源码/DEX 校验通过");
  process.exit(0);
}

const sdk = process.env.ANDROID_SDK_ROOT || process.env.ANDROID_HOME
  || [join(homedir(), "Library/Android/sdk"), join(homedir(), "AppData/Local/Android/Sdk"), join(homedir(), "Android/Sdk")].find(existsSync);
if (!sdk) throw new Error("请设置 ANDROID_SDK_ROOT（需要 Android SDK platforms 与 build-tools）");
const newest = (dir) => readdirSync(dir).sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
const platform = process.env.SIGNATURE_ANDROID_PLATFORM || newest(join(sdk, "platforms"));
const buildTools = process.env.SIGNATURE_BUILD_TOOLS || newest(join(sdk, "build-tools"));
const androidJar = join(sdk, "platforms", platform, "android.jar");
const javaBin = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin") : "";
const temp = mkdtempSync(join(tmpdir(), "testbench-signature-build-"));
function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error || result.status !== 0) throw new Error(`helper 编译失败：${result.error?.message || command}`);
}
try {
  mkdirSync(join(temp, "classes"));
  mkdirSync(join(temp, "dex"));
  run(join(javaBin, "javac"), ["-encoding", "UTF-8", "--release", "8", "-cp", androidJar, "-d", join(temp, "classes"), source]);
  const d8 = join(sdk, "build-tools", buildTools, "lib", "d8.jar");
  run(join(javaBin, "java"), ["-cp", d8, "com.android.tools.r8.D8", "--release", "--min-api", "23", "--lib", androidJar, "--output", join(temp, "dex"), join(temp, "classes/com/testbench/signature/Main.class")]);
  writeFileSync(dex, readFileSync(join(temp, "dex/classes.dex")));
  writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, minApi: 23, platform, buildTools, sourceSha256: sourceSha(), dexSha256: sha(dex) }, null, 2) + "\n");
  console.log("已重新生成签名 helper 与校验清单");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
