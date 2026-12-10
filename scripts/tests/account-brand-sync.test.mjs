import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite"))("esbuild");
const bundle = await build({
  stdin: { contents: 'export * from "./src/core/accountBrands"; export * from "./src/features/appCatalog/model"; export * from "./src/features/appCatalog/sync"; export * from "./src/features/settings/config"; export * from "./src/core/remoteConfig"; export * from "./src/core/builtinRegistry";', resolveDir: fileURLToPath(new URL("../../", import.meta.url)) },
  bundle: true, write: false, format: "esm", platform: "node", define: { "import.meta.env.DEV": "false" },
});
const m = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
const mapping = (label, brand, teamId = 1) => ({ teamId, accountLabel: label, brand });
const account = (label, id = 1) => ({ id, team_id: 1, label, display_name: "This display name must not drive matching", platform: "ANDROID" });
const raw = (pkg = "com.test.game", labels = ["FunTech"], more = {}) => ({
  team_id: 1, team_name: "Unity", platform: "ANDROID", package_name: pkg, display_name: "Game",
  account_details: labels.map((label, index) => account(label, index + 1)), app_token: "do-not-cache", ...more,
});
const catalog = (...rows) => m.parseCatalogResponse(rows);
const derive = (apps, extra = {}) => m.deriveCatalogState({
  builtins: [], catalog: apps, localApps: [], hiddenPackages: [], order: [], backdoorOverrides: {},
  mappings: m.mergeAccountBrandMappings(m.DEFAULT_ACCOUNT_BRAND_MAPPINGS, [], []), ...extra,
});
const storage = () => {
  const values = new Map();
  return { values, getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
};
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

test("目录只接受 Unity Android，使用账号 label，丢弃 token 和无关数据", () => {
  const result = catalog(raw(), raw("com.other.app", [], { team_id: 3 }), raw("com.ios.app", [], { platform: "IOS" }));
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].accounts, [{ id: 1, label: "FunTech" }]);
  assert.equal(JSON.stringify(result).includes("do-not-cache"), false);
  assert.equal(derive(result).apps[0].backdoor, m.backdoorForBrand("funtech"));
  const forever = derive(catalog(raw("com.crazy.fruit.slice", ["Forever"])));
  assert.equal(forever.apps[0].backdoor, "com.forever.unity.productdebugger.ProductSettingsActivity");
  assert.equal(forever.issues.length, 0);
  assert.throws(() => m.parseCatalogResponse({ apps: [] }));
  assert.throws(() => m.parseCatalogResponse([{}]));
  assert.throws(() => catalog(raw("bad;name")));
  assert.throws(() => catalog(raw(), raw()));
  assert.throws(() => catalog(raw("com.bad.account", [], { account_details: [account("", 1)] })));
  assert.equal(catalog(raw("com.same.account", [], { account_details: [account("FunTech"), account("FunTech")] }))[0].accounts.length, 1);
  assert.equal(catalog(raw("com.name.fallback", [], { display_name: "" }))[0].name, "com.name.fallback");
});

test("映射按团队和规范化 label 去重，严格校验品牌", () => {
  assert.equal(m.accountBrandKey(1, " FunTech "), "1:funtech");
  assert.notEqual(m.accountBrandKey(1, "a"), m.accountBrandKey(2, "a"));
  assert.throws(() => m.parseAccountBrandMappings([mapping("a", "foundation"), mapping(" A ", "funtech")]));
  for (const brand of ["", "Foo", "x.y", "a-b", "a;id", "1brand"]) assert.throws(() => m.parseAccountBrandMappings([mapping("a", brand)]));
  assert.deepEqual(m.readLocalBrandMappings([{ broken: true }]), []);
  assert.equal(m.parseAccountBrandMappings([mapping(" a ", "valid_brand")])[0].accountLabel, "a");
  assert.deepEqual(m.readHiddenBrandKeys(["1: FunTech ", "1:funtech", "bad", false]), ["1:funtech"]);
});

test("本地映射覆盖远程；本地删除持续生效，重新添加后可恢复", () => {
  const remote = [mapping("FunTech", "funtech"), mapping("new", "newbrand")];
  const local = [mapping(" funtech ", "custom")];
  assert.equal(m.mergeAccountBrandMappings(remote, local, [])[0].brand, "custom");
  assert.equal(m.mergeAccountBrandMappings(remote, local, ["1:funtech"]).length, 1);
  assert.equal(m.mergeAccountBrandMappings(remote, [], ["1:funtech"])[0].accountLabel, "new");
  assert.equal(m.mergeAccountBrandMappings(remote, local, []).find((a) => a.brand === "custom").source, "local");
});

test("未匹配账号持续聚合关联应用，本地配置后提醒消失且后门立即更新", () => {
  const apps = catalog(raw("com.one.game", ["UnmappedAccount"]), raw("com.two.game", ["UnmappedAccount"]));
  const before = derive(apps);
  assert.equal(before.issues.length, 1);
  assert.equal(before.issues[0].apps.length, 2);
  assert.ok(before.backdoorErrors["com.one.game"]);
  assert.equal(before.apps[0].backdoor, undefined, "未知新应用不得使用默认 foundation");
  const renamed = derive(apps, { localApps: [{ name: "本地应用名称", package: "com.one.game" }] });
  assert.equal(renamed.issues[0].apps.find((app) => app.package === "com.one.game").name, "本地应用名称");
  const after = derive(apps, { mappings: m.mergeAccountBrandMappings([], [mapping("unmappedaccount", "custom")], []) });
  assert.equal(after.issues.length, 0);
  assert.equal(Object.keys(after.backdoorErrors).length, 0);
  assert.equal(after.apps[0].backdoor, m.backdoorForBrand("custom"));
  const changed = derive(catalog(raw()), { builtins: [{ name: "Old", package: "com.test.game", backdoor: m.backdoorForBrand("foundation") }], mappings: m.mergeAccountBrandMappings([], [mapping("funtech", "custom")], []) });
  assert.equal(changed.apps[0].backdoor, m.backdoorForBrand("custom"));
});

test("多账号同品牌可用；部分未匹配、品牌冲突和缺少账号均不猜测", () => {
  assert.equal(derive(catalog(raw("com.same.game", ["lucky", "fortuna"]))).apps[0].backdoor, m.backdoorForBrand("foundation"));
  const conflict = derive(catalog(raw("com.conflict.game", ["lucky", "FunTech"])));
  assert.equal(conflict.issues[0].reason, "conflict");
  assert.ok(conflict.backdoorErrors["com.conflict.game"]);
  assert.equal(derive(catalog(raw("com.empty.game", []))).issues[0].reason, "no-account");
  const partial = derive(catalog(raw("com.partial.game", ["lucky", "unknown"])));
  assert.ok(partial.backdoorErrors["com.partial.game"]);
});

test("手动名称、后门、排序和隐藏优先，目录缺项与空数组不删除已有记录", () => {
  const initial = catalog(raw("com.old.game"), raw("com.test.game"));
  const next = m.mergeCatalogSnapshot(initial, catalog(raw("com.test.game", ["Joy"], { display_name: "New name" })));
  assert.equal(next.length, 2);
  assert.deepEqual(m.mergeCatalogSnapshot(next, []), next);
  const result = derive(next, { localApps: [{ name: "Local name", package: "com.test.game", backdoor: "com.custom.Entry" }], hiddenPackages: ["com.old.game"], order: ["com.test.game"] });
  assert.equal(result.apps.length, 1);
  assert.equal(result.apps[0].name, "Local name");
  assert.equal(result.apps[0].backdoor, "com.custom.Entry");
  const override = derive(catalog(raw("com.test.game", ["unknown"])), { backdoorOverrides: { "com.test.game": "com.override.Entry" } });
  assert.equal(override.apps[0].backdoor, "com.override.Entry");
  assert.equal(Object.keys(override.backdoorErrors).length, 0);
  assert.equal(override.issues.length, 1, "单应用覆盖不伪造已配置的账号映射");
});

test("version 2 导入导出兼容旧配置，本地映射和删除优先于导入值", () => {
  const old = m.parseImportConfig(JSON.stringify({ version: 2, prefs: {}, testCases: [], savedFilters: [] }));
  assert.deepEqual(old.prefs.accountBrandMappings, []);
  assert.deepEqual(old.prefs.removedAccountBrandKeys, []);
  const local = { accountBrandMappings: [mapping("a", "local")], removedAccountBrandKeys: ["1:b"] };
  const imported = { accountBrandMappings: [mapping("a", "remote"), mapping("b", "remote"), mapping("c", "remote")], removedAccountBrandKeys: ["1:a", "1:d"] };
  const merged = m.mergeImportedBrandConfig(local, imported);
  assert.deepEqual(merged.accountBrandMappings, [mapping("a", "local"), mapping("c", "remote")]);
  assert.deepEqual(merged.removedAccountBrandKeys, ["1:b", "1:d"]);
  const exported = m.buildExportConfig({ ...old.prefs, ...merged }, [], []);
  assert.equal(exported.version, 2);
  assert.deepEqual(m.parseImportConfig(JSON.stringify(exported)).prefs.accountBrandMappings, merged.accountBrandMappings);
  assert.throws(() => m.validateRemoteConfig({ schemaVersion: 1, accountBrandMappings: [mapping("a", "a"), mapping(" A ", "b")] }));
  assert.deepEqual(m.validateRemoteConfig({ schemaVersion: 1, accountBrandMappings: [] }).accountBrandMappings, []);
});

test("手动/自动同时刷新共用请求，等两项完成后才应用目录", async () => {
  const config = deferred(), api = deferred();
  let configCalls = 0, apiCalls = 0;
  const service = new m.CatalogSync({ storage: storage(), now: () => 100000,
    refreshConfig: () => { configCalls++; return config.promise; }, fetchCatalog: () => { apiCalls++; return api.promise; } });
  const first = service.refresh();
  assert.equal(service.refresh(), first);
  await Promise.resolve(); await Promise.resolve();
  api.resolve([raw()]);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(service.getSnapshot().apps.length, 0);
  assert.equal(service.getSnapshot().syncing, true);
  config.resolve({ source: "remote", detail: "ok" });
  await first;
  assert.equal(service.getSnapshot().apps.length, 1);
  assert.equal(configCalls, 1); assert.equal(apiCalls, 1);
});

test("部分失败保留上次目录、成功的映射时间；缓存重启后仍可重算提醒", async () => {
  const saved = storage();
  let failed = false, now = 100000;
  const service = new m.CatalogSync({ storage: saved, now: () => now,
    refreshConfig: async () => ({ source: failed ? "cache" : "remote", detail: "network offline" }),
    fetchCatalog: async () => { if (failed) throw new Error("HTTP 503"); return [raw("com.unknown.game", ["UnmappedAccount"])]; } });
  await service.refresh(); failed = true; now += 1000;
  await service.refresh();
  assert.equal(service.getSnapshot().apps.length, 1);
  assert.equal(service.getSnapshot().lastCatalogAt, 100000);
  assert.equal(service.getSnapshot().lastConfigAt, 100000);
  assert.equal(service.getSnapshot().warnings.length, 2);
  const restarted = new m.CatalogSync({ storage: saved, now: () => now, refreshConfig: async () => ({ source: "remote", detail: "ok" }), fetchCatalog: async () => [] });
  assert.equal(derive(restarted.getSnapshot().apps).issues[0].accountLabel, "UnmappedAccount");
  await restarted.refresh();
  assert.equal(restarted.getSnapshot().apps.length, 1, "服务返回空数组不应清空旧目录");
  assert.equal(saved.values.get(m.CATALOG_CACHE_KEY).includes("do-not-cache"), false);
});

test("30 分钟刷新与网络/前台恢复共用到期判断，失败自动重试不刷屏", async () => {
  let now = 100000, calls = 0, failed = false;
  const service = new m.CatalogSync({ storage: storage(), now: () => now,
    refreshConfig: async () => ({ source: failed ? "cache" : "remote", detail: "offline" }),
    fetchCatalog: async () => { calls++; if (failed) throw new Error("offline"); return []; } });
  await service.refresh();
  now += m.CATALOG_REFRESH_MS - 1;
  assert.equal(service.refreshIfDue(), null);
  now++;
  await service.refreshIfDue(); assert.equal(calls, 2);
  failed = true; now += m.CATALOG_REFRESH_MS;
  await service.refreshIfDue(); assert.equal(calls, 3);
  now += m.AUTO_RETRY_GAP_MS - 1;
  assert.equal(service.refreshIfDue(), null);
  now++;
  await service.refreshIfDue(); assert.equal(calls, 4);
  await service.refresh(); assert.equal(calls, 5, "主动刷新跳过自动重试间隔");
});

test("损坏缓存和存储写入失败不会破坏有效应用或阻止同步生效", async () => {
  const saved = storage(); saved.setItem(m.CATALOG_CACHE_KEY, "broken");
  const service = new m.CatalogSync({ storage: { getItem: saved.getItem, setItem: () => { throw new Error("quota"); } }, now: () => 100000,
    refreshConfig: async () => ({ source: "remote", detail: "ok" }), fetchCatalog: async () => [raw()] });
  assert.ok(service.getSnapshot().warnings[0].includes("缓存损坏"));
  await service.refresh();
  assert.equal(service.getSnapshot().apps.length, 1);
  assert.ok(service.getSnapshot().warnings[0].includes("无法保存"));
});

test("远程刷新失败且存储不可用时，保留本次会话已生效映射", async () => {
  const originalFetch = globalThis.fetch, originalStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => null, setItem: () => { throw new Error("quota"); } };
  globalThis.fetch = async () => { throw new Error("offline"); };
  try {
    m.applyRemoteConfigDirect({ schemaVersion: 1, accountBrandMappings: [mapping("a", "keep")] });
    const before = m.getBuiltins();
    const status = await m.refreshRemoteConfig(true);
    assert.equal(status.source, "cache");
    assert.equal(m.getBuiltins(), before);
    assert.equal(m.getBuiltins().accountBrandMappings[0].brand, "keep");
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.localStorage = originalStorage;
    m.resetBuiltinsToCode();
  }
});
