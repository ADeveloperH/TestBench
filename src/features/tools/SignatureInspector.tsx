import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import type { AppInfo } from "../../core/apps";
import { Select } from "../../components/Select";

interface InstalledApps {
  device: string;
  userId: number;
  packages: string[];
}

interface AppSignature {
  device: string;
  package: string;
  userId: number;
  sdk: number;
  fingerprints: string[];
  sha256: string;
}

interface Props {
  device: string | null;
  apps: AppInfo[];
}

export function SignatureInspector({ device, apps }: Props) {
  const [installed, setInstalled] = useState<InstalledApps | null>(null);
  const [packageName, setPackageName] = useState("");
  const [loading, setLoading] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const [copyStatus, setCopyStatus] = useState("");
  const [result, setResult] = useState<AppSignature | null>(null);
  const [refresh, setRefresh] = useState(0);
  const generation = useRef(0);
  const names = useMemo(() => new Map(apps.map((app) => [app.package, app.name])), [apps]);

  useEffect(() => {
    const request = ++generation.current;
    setInstalled(null);
    setPackageName("");
    setResult(null);
    setError("");
    setCopyStatus("");
    setReading(false);
    setLoading(!!device);
    // Delay one tick so StrictMode's mount/cleanup probe never dispatches an
    // unnecessary native request. In-flight responses still use generation.
    const timer = window.setTimeout(() => { if (device) {
      invoke<InstalledApps>("signature_installed_apps", { device })
        .then((value) => {
          if (request !== generation.current) return;
          if (value.device !== device) throw new Error("应用列表与当前设备不一致，请刷新重试");
          setInstalled(value);
        })
        .catch((reason) => {
          if (request === generation.current) setError("应用扫描失败：" + String(reason));
        })
        .finally(() => {
          if (request === generation.current) setLoading(false);
        });
    } }, 0);
    return () => { window.clearTimeout(timer); ++generation.current; };
  }, [device, refresh]);

  const changePackage = (value: string) => {
    ++generation.current;
    setPackageName(value);
    setResult(null);
    setReading(false);
    setError("");
    setCopyStatus("");
  };

  const read = async () => {
    if (!device || !installed || !packageName || reading) return;
    const request = ++generation.current;
    setResult(null);
    setError("");
    setCopyStatus("");
    setReading(true);
    try {
      const value = await invoke<AppSignature>("app_signature_sha256", {
        device, package: packageName, userId: installed.userId,
      });
      if (request !== generation.current) return;
      if (value.device !== device || value.package !== packageName || value.userId !== installed.userId) {
        throw new Error("签名结果与当前设备、应用或 Android 用户不一致，请重新读取");
      }
      setResult(value);
    } catch (reason) {
      if (request === generation.current) setError("读取失败：" + String(reason));
    } finally {
      if (request === generation.current) setReading(false);
    }
  };

  const copy = async () => {
    if (!result) return;
    const request = generation.current;
    try {
      await writeText(result.sha256);
      if (request === generation.current) setCopyStatus("已复制指纹");
    } catch (reason) {
      if (request === generation.current) setCopyStatus("复制失败：" + String(reason));
    }
  };

  return (
    <div className="signature-inspector" aria-busy={loading || reading}>
      <div className="signature-heading">
        <div>
          <h4>签名证书 SHA-256</h4>
          <p>选择设备已安装应用，读取当前签名证书指纹。</p>
        </div>
        <button disabled={!device || loading || reading} onClick={() => setRefresh((value) => value + 1)}>刷新应用</button>
      </div>
      <div className="signature-controls">
        <Select
          className="signature-app-select"
          title="签名查询目标应用"
          searchable
          searchPlaceholder="搜索应用名或包名…"
          disabled={!device || loading || !installed || reading}
          value={packageName}
          options={[
            { value: "", label: loading ? "正在扫描已安装应用…" : "选择已安装应用" },
            ...(installed?.packages ?? []).map((pkg) => {
              const name = names.get(pkg);
              const label = name ? `${name}（${pkg}）` : pkg;
              return { value: pkg, label, fullLabel: label };
            }),
          ]}
          onChange={changePackage}
        />
        <button disabled={!device || !packageName || loading || reading} onClick={read}>
          {reading ? "正在读取…" : "读取指纹"}
        </button>
      </div>
      <div className="signature-feedback" aria-live="polite">
        {!device && <span className="signature-hint">请先连接设备。</span>}
        {installed && !packageName && <span className="signature-hint">当前用户 {installed.userId} · 已安装 {installed.packages.length} 个应用</span>}
        {reading && <span className="signature-hint">正在读取当前签名证书…</span>}
        {error && <div className="signature-error" role="alert">{error}</div>}
      </div>
      {result && (
        <div className="signature-result">
          <div className="signature-result-heading">
            <span>{result.fingerprints.length} 个当前证书 · Android API {result.sdk} · 用户 {result.userId}</span>
            <button onClick={copy}>复制指纹</button>
          </div>
          <div className="signature-package">{result.package}</div>
          <pre className="signature-fingerprint" aria-label="签名证书 SHA-256 指纹">{result.sha256}</pre>
          {copyStatus && <div className="signature-copy-status" role="status">{copyStatus}</div>}
        </div>
      )}
    </div>
  );
}
