import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "../..");
function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

test("发布用 DEX 与 helper 源码校验清单一致", () => {
  run(process.execPath, ["scripts/build-app-signature-helper.mjs", "--check"]);
});

test("CRLF checkout 不误报，源码内容变化和 DEX 损坏仍阻断构建", () => {
  const temp = mkdtempSync(join(tmpdir(), "testbench-signature-crlf-"));
  try {
    mkdirSync(join(temp, "scripts"));
    cpSync(join(root, "android-helper"), join(temp, "android-helper"), { recursive: true });
    const checker = join(temp, "scripts/build-app-signature-helper.mjs");
    cpSync(join(root, "scripts/build-app-signature-helper.mjs"), checker);
    const source = join(temp, "android-helper/src/com/testbench/signature/Main.java");
    const crlf = readFileSync(source, "utf8").replace(/\r?\n/g, "\r\n");
    writeFileSync(source, crlf);
    const check = () => spawnSync(process.execPath, [checker, "--check"], { encoding: "utf8", timeout: 10000 });
    assert.equal(check().status, 0, "Windows 换行不应使源码校验失败");
    writeFileSync(source, crlf + "// changed source\r\n");
    assert.notEqual(check().status, 0, "真实源码变更必须失败");
    writeFileSync(source, crlf);
    const dex = join(temp, "android-helper/app-signature.dex");
    const bytes = readFileSync(dex);
    bytes[bytes.length - 1] ^= 1;
    writeFileSync(dex, bytes);
    assert.notEqual(check().status, 0, "DEX 字节损坏必须失败");
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
});

test("真实 Java helper 仅选择当前证书，兼容旧版，并严格校验所有证书", () => {
  const temp = mkdtempSync(join(tmpdir(), "testbench-signature-java-test-"));
  const files = {
    "android/content/pm/Signature.java": `package android.content.pm; public class Signature {
      private final byte[] data; public Signature(byte[] data) { this.data=data; }
      public byte[] toByteArray() { return data; }
    }`,
    "android/content/pm/SigningInfo.java": `package android.content.pm; public class SigningInfo {
      public Signature[] current; public Signature[] past;
      public Signature[] getApkContentsSigners() { return current; }
      public Signature[] getSigningCertificateHistory() { throw new AssertionError("历史证书不可读取为当前证书"); }
    }`,
    "android/content/pm/PackageInfo.java": `package android.content.pm; public class PackageInfo {
      public SigningInfo signingInfo; public Signature[] signatures;
    }`,
    "android/content/pm/PackageManager.java": `package android.content.pm; public class PackageManager {
      public static final int GET_SIGNING_CERTIFICATES=0x08000000, GET_SIGNATURES=64;
    }`,
    "android/os/Build.java": `package android.os; public class Build { public static class VERSION { public static int SDK_INT=30; } }`,
    "org/json/JSONArray.java": `package org.json; public class JSONArray { public JSONArray(Object o) {} }`,
    "org/json/JSONObject.java": `package org.json; public class JSONObject { public JSONObject put(String k, Object v) { return this; } }`,
    "com/testbench/signature/MainTest.java": `package com.testbench.signature;
      import android.content.pm.*; import java.util.Arrays;
      public class MainTest {
        interface Throwing { void run() throws Exception; }
        static void fails(Throwing fn) throws Exception {
          try { fn.run(); } catch (IllegalStateException expected) { return; }
          throw new AssertionError("必须失败，不能返回空值或部分证书");
        }
        public static void main(String[] args) throws Exception {
          Signature old = new Signature("abc".getBytes("UTF-8"));
          Signature current = new Signature("def".getBytes("UTF-8"));
          String a="ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
          String b="cb8379ac2098aa165029e3938a51da0bcecfc008fd6795f401178647f96c5b34";
          PackageInfo info = new PackageInfo(); info.signatures=new Signature[]{old};
          info.signingInfo=new SigningInfo(); info.signingInfo.current=new Signature[]{current};
          info.signingInfo.past=new Signature[]{old,current};
          if (!Arrays.equals(Main.fingerprints(Main.currentSigners(info,30)),new String[]{b})) throw new AssertionError("轮换后只能输出当前证书");
          if (!Arrays.equals(Main.fingerprints(Main.currentSigners(info,27)),new String[]{a})) throw new AssertionError("旧系统签名分支失败");
          if (!Arrays.equals(Main.fingerprints(new Signature[]{current,old,current}),new String[]{a,b})) throw new AssertionError("多签名去重排序失败");
          info.signingInfo=null; fails(() -> Main.currentSigners(info,28));
          fails(() -> Main.fingerprints(null)); fails(() -> Main.fingerprints(new Signature[]{}));
          fails(() -> Main.fingerprints(new Signature[]{old,null}));
          fails(() -> Main.fingerprints(new Signature[]{old,new Signature(new byte[]{})}));
          fails(() -> Main.fingerprints(new Signature[]{new Signature(null)}));
          System.out.println("SIGNATURE_HELPER_TESTS_PASSED");
        }
      }`,
  };
  try {
    const paths = [];
    for (const [relative, content] of Object.entries(files)) {
      const file = join(temp, relative);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
      paths.push(file);
    }
    const javaBin = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin") : "";
    run(join(javaBin, "javac"), ["-encoding", "UTF-8", "--release", "8", "-d", temp, ...paths, join(root, "android-helper/src/com/testbench/signature/Main.java")]);
    assert.match(run(join(javaBin, "java"), ["-cp", temp, "com.testbench.signature.MainTest"]), /SIGNATURE_HELPER_TESTS_PASSED/);
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
});
