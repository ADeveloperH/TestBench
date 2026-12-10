import type { AppInfo } from "../../core/apps";
import {
  accountBrandKey, backdoorForBrand, UNITY_TEAM_ID,
  type EffectiveAccountBrandMapping,
} from "../../core/accountBrands";

export interface CatalogAccount { id: number; label: string }
export interface CatalogApp {
  teamId: number;
  teamName: string;
  package: string;
  name: string;
  accounts: CatalogAccount[];
}

export interface BrandMappingIssue {
  key: string;
  teamId: number;
  accountLabel: string;
  reason: "missing" | "conflict" | "no-account";
  message: string;
  apps: { name: string; package: string }[];
}

export function parseCatalogResponse(value: unknown): CatalogApp[] {
  if (!Array.isArray(value)) throw new Error("应用目录必须返回 JSON 数组");
  const apps: CatalogApp[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object") throw new Error("应用目录包含无效记录");
    const row = item as Record<string, unknown>;
    if (typeof row.platform !== "string" || !Number.isSafeInteger(row.team_id) || (row.team_id as number) <= 0) {
      throw new Error("应用目录缺少有效的团队或平台身份");
    }
    if (row.platform !== "ANDROID" || row.team_id !== UNITY_TEAM_ID) continue;
    if (typeof row.package_name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(row.package_name)) {
      throw new Error("Unity 应用目录包含无效包名");
    }
    if (!Array.isArray(row.account_details)) throw new Error(`应用 ${row.package_name} 缺少账号数组`);
    const accountsById = new Map<number, CatalogAccount>();
    for (const entry of row.account_details) {
      const account = entry as Record<string, unknown> | null;
      if (!account || !Number.isSafeInteger(account.id) || (account.id as number) <= 0
        || account.team_id !== row.team_id || account.platform !== "ANDROID"
        || typeof account.label !== "string" || !account.label.trim()) {
        throw new Error(`应用 ${row.package_name} 的账号身份无效`);
      }
      const id = account.id as number, label = account.label.trim();
      const existing = accountsById.get(id);
      if (existing && existing.label !== label) throw new Error(`应用 ${row.package_name} 的同一账号存在标签冲突`);
      accountsById.set(id, { id, label });
    }
    if (seen.has(row.package_name)) throw new Error(`应用目录存在重复身份：${row.package_name}`);
    seen.add(row.package_name);
    apps.push({
      teamId: UNITY_TEAM_ID, teamName: typeof row.team_name === "string" ? row.team_name : "Unity",
      package: row.package_name, name: typeof row.display_name === "string" && row.display_name.trim() ? row.display_name.trim() : row.package_name,
      accounts: [...accountsById.values()],
    });
  }
  return apps;
}

export function mergeCatalogSnapshot(previous: CatalogApp[], incoming: CatalogApp[]): CatalogApp[] {
  const apps = new Map(previous.map((app) => [app.package, app]));
  for (const app of incoming) apps.set(app.package, app);
  return [...apps.values()];
}

export function deriveCatalogState(options: {
  builtins: AppInfo[];
  catalog: CatalogApp[];
  localApps: AppInfo[];
  hiddenPackages: string[];
  order: string[];
  backdoorOverrides: Record<string, string>;
  mappings: EffectiveAccountBrandMapping[];
}) {
  const mappings = new Map(options.mappings.map((m) => [accountBrandKey(m.teamId, m.accountLabel), m.brand]));
  const apps = new Map(options.builtins.map((app) => [app.package, { ...app }]));
  const issues = new Map<string, BrandMappingIssue>();
  const backdoorErrors: Record<string, string> = {};
  const catalogPackages = new Set<string>();
  const note = (app: CatalogApp, label: string, reason: BrandMappingIssue["reason"], message: string) => {
    const key = reason === "missing" ? accountBrandKey(app.teamId, label) : `${reason}:${app.package}`;
    const issue = issues.get(key) ?? { key, teamId: app.teamId, accountLabel: label, reason, message, apps: [] };
    if (!issue.apps.some((a) => a.package === app.package)) issue.apps.push({ name: app.name, package: app.package });
    issues.set(key, issue);
  };
  for (const app of options.catalog) {
    catalogPackages.add(app.package);
    const fallback = apps.get(app.package);
    const brands = new Set<string>();
    let incomplete = false;
    if (!app.accounts.length) {
      incomplete = true;
      note(app, "", "no-account", "目录未返回发布账号，请在通用页刷新配置或检查目录资料");
    }
    for (const account of app.accounts) {
      const brand = mappings.get(accountBrandKey(app.teamId, account.label));
      if (brand) brands.add(brand);
      else {
        incomplete = true;
        note(app, account.label, "missing", `账号 ${account.label} 尚未配置品牌映射`);
      }
    }
    if (brands.size > 1) {
      incomplete = true;
      note(app, app.accounts.map((a) => a.label).join(", "), "conflict", "多个发布账号对应不同品牌，请核对映射或为应用单独指定后门");
    }
    const backdoor = !incomplete && brands.size === 1 ? backdoorForBrand([...brands][0]) : fallback?.backdoor;
    apps.set(app.package, { ...fallback, name: app.name, package: app.package, ...(backdoor ? { backdoor } : {}) });
    if (!backdoor) backdoorErrors[app.package] = "该应用尚无可用后门，请到设置 → 账号与品牌映射补充配置";
  }
  for (const app of options.localApps) {
    const inherited = apps.get(app.package);
    apps.set(app.package, { ...inherited, ...app, backdoor: app.backdoor || inherited?.backdoor });
    if (app.backdoor) delete backdoorErrors[app.package];
  }
  for (const [pkg, backdoor] of Object.entries(options.backdoorOverrides)) {
    const app = apps.get(pkg);
    if (app && backdoor) { apps.set(pkg, { ...app, backdoor }); delete backdoorErrors[pkg]; }
  }
  for (const issue of issues.values()) {
    issue.apps = issue.apps.map((app) => ({ ...app, name: apps.get(app.package)?.name ?? app.name }));
  }
  const localPackages = new Set(options.localApps.map((app) => app.package));
  const hidden = new Set(options.hiddenPackages);
  const order = new Map(options.order.map((pkg, index) => [pkg, index]));
  const effectiveApps = [...apps.values()].filter((a) => !hidden.has(a.package) || localPackages.has(a.package))
    .sort((a, b) => (order.get(a.package) ?? Infinity) - (order.get(b.package) ?? Infinity) || a.name.localeCompare(b.name, "zh"));
  return { apps: effectiveApps, issues: [...issues.values()], catalogPackages, backdoorErrors };
}
