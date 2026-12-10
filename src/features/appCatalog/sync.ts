import { mergeCatalogSnapshot, parseCatalogResponse, type CatalogApp } from "./model";

export const CATALOG_CACHE_KEY = "unity-app-catalog-cache-v1";
export const CATALOG_REFRESH_MS = 30 * 60 * 1000;
export const AUTO_RETRY_GAP_MS = 60 * 1000;

export interface CatalogSyncSnapshot {
  apps: CatalogApp[];
  syncing: boolean;
  lastCatalogAt: number;
  lastConfigAt: number;
  lastAttemptAt: number;
  message: string;
  warnings: string[];
}

interface Dependencies {
  storage: Pick<Storage, "getItem" | "setItem">;
  fetchCatalog: () => Promise<unknown>;
  refreshConfig: () => Promise<{ source: string; detail: string }>;
  now: () => number;
}

function readCache(storage: Dependencies["storage"]): Partial<CatalogSyncSnapshot> {
  try {
    const raw = storage.getItem(CATALOG_CACHE_KEY);
    if (!raw) return {};
    const cached = JSON.parse(raw);
    if (cached.schemaVersion !== 1 || !Array.isArray(cached.apps)) throw new Error("缓存版本无效");
    return {
      apps: parseCatalogResponse(cached.apps),
      lastCatalogAt: Number.isFinite(cached.lastCatalogAt) ? cached.lastCatalogAt : 0,
      lastConfigAt: Number.isFinite(cached.lastConfigAt) ? cached.lastConfigAt : 0,
    };
  } catch {
    return { warnings: ["应用目录缓存损坏，将重新同步；已有应用配置继续保留"] };
  }
}

function cacheRows(apps: CatalogApp[]) {
  return apps.map((app) => ({
    platform: "ANDROID", team_id: app.teamId, team_name: app.teamName,
    package_name: app.package, display_name: app.name,
    account_details: app.accounts.map((a) => ({ ...a, team_id: app.teamId, platform: "ANDROID" })),
  }));
}

/** One shared transaction for manual/automatic refresh, independent of active tab. */
export class CatalogSync {
  private state: CatalogSyncSnapshot;
  private listeners = new Set<() => void>();
  private inFlight: Promise<CatalogSyncSnapshot> | null = null;

  constructor(private deps: Dependencies) {
    this.state = {
      apps: [], syncing: false, lastCatalogAt: 0, lastConfigAt: 0, lastAttemptAt: 0,
      message: "尚未同步应用目录", warnings: [], ...readCache(deps.storage),
    };
    if (this.state.lastCatalogAt) this.state.message = "已加载应用目录缓存，等待后台同步";
  }

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private update(next: CatalogSyncSnapshot) {
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  refreshIfDue = (): Promise<CatalogSyncSnapshot> | null => {
    const now = this.deps.now();
    const oldest = Math.min(this.state.lastCatalogAt, this.state.lastConfigAt);
    if (oldest && now - oldest < CATALOG_REFRESH_MS) return null;
    if (this.state.lastAttemptAt && now - this.state.lastAttemptAt < AUTO_RETRY_GAP_MS) return null;
    return this.refresh();
  };

  refresh = (): Promise<CatalogSyncSnapshot> => {
    if (this.inFlight) return this.inFlight;
    this.inFlight = Promise.resolve().then(async () => {
      this.update({ ...this.state, syncing: true, lastAttemptAt: this.deps.now(), message: "正在同步应用目录与远程配置…" });
      const [config, catalog] = await Promise.allSettled([
        Promise.resolve().then(this.deps.refreshConfig),
        Promise.resolve().then(this.deps.fetchCatalog).then(parseCatalogResponse),
      ]);
      const next = { ...this.state, syncing: false, warnings: [] as string[] };
      const now = this.deps.now();
      if (config.status === "fulfilled" && config.value.source === "remote") next.lastConfigAt = now;
      else next.warnings.push(`远程配置：${config.status === "fulfilled" ? config.value.detail : String(config.reason)}`);
      if (catalog.status === "fulfilled") {
        next.apps = mergeCatalogSnapshot(this.state.apps, catalog.value);
        next.lastCatalogAt = now;
      } else next.warnings.push(`应用目录：${String(catalog.reason)}`);
      next.message = next.warnings.length
        ? "同步未全部完成，失败部分保留上次数据"
        : `同步完成，Unity Android 目录 ${next.apps.length} 个应用`;
      try {
        this.deps.storage.setItem(CATALOG_CACHE_KEY, JSON.stringify({
          schemaVersion: 1, apps: cacheRows(next.apps), lastCatalogAt: next.lastCatalogAt, lastConfigAt: next.lastConfigAt,
        }));
      } catch {
        next.warnings.push("无法保存目录缓存，当前结果仍已生效；重启后需重新同步");
      }
      this.update(next);
      return next;
    }).finally(() => { this.inFlight = null; });
    return this.inFlight;
  };
}
