import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getBuiltins, subscribeBuiltins } from "../../core/builtinRegistry";
import { hydrateRemoteConfigCache, refreshRemoteConfig } from "../../core/remoteConfig";
import { mergeAccountBrandMappings } from "../../core/accountBrands";
import type { Prefs } from "../settings/usePrefs";
import { deriveCatalogState } from "./model";
import { CatalogSync } from "./sync";

export function useAppCatalog(prefs: Prefs) {
  const [service] = useState(() => new CatalogSync({
    storage: localStorage,
    fetchCatalog: () => invoke("fetch_team_app_catalog"),
    refreshConfig: () => refreshRemoteConfig(true),
    now: Date.now,
  }));
  const sync = useSyncExternalStore(service.subscribe, service.getSnapshot);
  const builtins = useSyncExternalStore(subscribeBuiltins, getBuiltins);

  useEffect(() => {
    hydrateRemoteConfigCache();
    const startup = window.setTimeout(() => { void service.refresh(); }, 0);
    const check = () => { void service.refreshIfDue(); };
    const visible = () => { if (document.visibilityState === "visible") check(); };
    // A short check interval also catches a suspended laptop after it wakes.
    const timer = window.setInterval(check, 60 * 1000);
    window.addEventListener("focus", check);
    window.addEventListener("online", check);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.clearTimeout(startup);
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
      window.removeEventListener("online", check);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [service]);

  const mappings = useMemo(() => mergeAccountBrandMappings(
    builtins.accountBrandMappings, prefs.accountBrandMappings, prefs.removedAccountBrandKeys,
  ), [builtins.accountBrandMappings, prefs.accountBrandMappings, prefs.removedAccountBrandKeys]);
  const view = useMemo(() => deriveCatalogState({
    builtins: builtins.apps, catalog: sync.apps, localApps: prefs.addedApps,
    hiddenPackages: prefs.removedPackages, order: prefs.appOrder,
    backdoorOverrides: prefs.backdoorOverrides, mappings,
  }), [builtins.apps, sync.apps, prefs.addedApps, prefs.removedPackages, prefs.appOrder, prefs.backdoorOverrides, mappings]);
  return { ...view, mappings, sync, refresh: service.refresh };
}

export type AppCatalogState = ReturnType<typeof useAppCatalog>;
