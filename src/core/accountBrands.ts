export interface AccountBrandMapping {
  teamId: number;
  accountLabel: string;
  brand: string;
}

export type EffectiveAccountBrandMapping = AccountBrandMapping & {
  source: "local" | "remote";
};

export const UNITY_TEAM_ID = 1;
export const DEFAULT_ACCOUNT_BRAND_MAPPINGS: AccountBrandMapping[] = [
  ["lucky", "foundation"], ["fortuna", "foundation"], ["Pop", "sinoauto"],
  ["FunTech", "funtech"], ["Joy", "uinjoy"], ["mnnj", "mnnjventures"],
  ["watermelon", "funny"], ["VelVet", "velvet"], ["Forever", "forever"],
].map(([accountLabel, brand]) => ({ teamId: UNITY_TEAM_ID, accountLabel, brand }));

export function accountBrandKey(teamId: number, label: string): string {
  return `${teamId}:${label.trim().toLowerCase()}`;
}

export function backdoorForBrand(brand: string): string {
  return `com.${brand}.unity.productdebugger.ProductSettingsActivity`;
}

export function parseAccountBrandMappings(value: unknown): AccountBrandMapping[] {
  if (!Array.isArray(value)) throw new Error("账号与品牌映射必须是数组");
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const row = entry as Partial<AccountBrandMapping> | null;
    if (!row || !Number.isSafeInteger(row.teamId) || row.teamId! <= 0
      || typeof row.accountLabel !== "string" || !row.accountLabel.trim()
      || typeof row.brand !== "string" || !/^[a-z][a-z0-9_]*$/.test(row.brand)) {
      throw new Error(`账号与品牌映射第 ${index + 1} 项格式无效：需要团队、账号标签和合法小写品牌`);
    }
    const mapping = { teamId: row.teamId!, accountLabel: row.accountLabel.trim(), brand: row.brand };
    const key = accountBrandKey(mapping.teamId, mapping.accountLabel);
    if (seen.has(key)) throw new Error(`同一团队的账号标签不能重复：${mapping.accountLabel}`);
    seen.add(key);
    return mapping;
  });
}

/** Invalid new preference data must not reset unrelated existing preferences. */
export function readLocalBrandMappings(value: unknown): AccountBrandMapping[] {
  try { return value === undefined ? [] : parseAccountBrandMappings(value); }
  catch { return []; }
}

export function readHiddenBrandKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const keys: string[] = [];
  for (const key of value) {
    if (typeof key !== "string") continue;
    const match = /^([1-9]\d*):(.+)$/.exec(key);
    if (match && Number.isSafeInteger(Number(match[1])) && match[2].trim()) keys.push(accountBrandKey(Number(match[1]), match[2]));
  }
  return [...new Set(keys)];
}

export function mergeAccountBrandMappings(
  remote: AccountBrandMapping[], local: AccountBrandMapping[], hidden: string[],
): EffectiveAccountBrandMapping[] {
  const removed = new Set(hidden);
  const rows = new Map<string, EffectiveAccountBrandMapping>();
  for (const [source, mappings] of [["remote", remote], ["local", local]] as const) {
    for (const mapping of mappings) {
      const key = accountBrandKey(mapping.teamId, mapping.accountLabel);
      if (!removed.has(key)) rows.set(key, { ...mapping, source });
    }
  }
  return [...rows.values()].sort((a, b) => a.teamId - b.teamId || a.accountLabel.localeCompare(b.accountLabel));
}

/** A local value or tombstone both take priority over imported preference data. */
export function mergeImportedBrandConfig(
  local: { accountBrandMappings?: AccountBrandMapping[]; removedAccountBrandKeys?: string[] },
  imported: { accountBrandMappings?: AccountBrandMapping[]; removedAccountBrandKeys?: string[] },
) {
  const localMappings = local.accountBrandMappings ?? [];
  const localHidden = local.removedAccountBrandKeys ?? [];
  const localKeys = new Set([...localHidden, ...localMappings.map((m) => accountBrandKey(m.teamId, m.accountLabel))]);
  const importedHidden = (imported.removedAccountBrandKeys ?? []).filter((key) => !localKeys.has(key));
  const importedMappings = (imported.accountBrandMappings ?? []).filter((m) => !localKeys.has(accountBrandKey(m.teamId, m.accountLabel)));
  return {
    accountBrandMappings: [...localMappings, ...importedMappings],
    removedAccountBrandKeys: [...new Set([...localHidden, ...importedHidden])],
  };
}
