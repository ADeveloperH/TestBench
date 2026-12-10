import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  accountBrandKey, backdoorForBrand, parseAccountBrandMappings, UNITY_TEAM_ID,
  type AccountBrandMapping, type EffectiveAccountBrandMapping,
} from "../../core/accountBrands";
import type { BrandMappingIssue } from "../appCatalog/model";

interface Props {
  mappings: EffectiveAccountBrandMapping[];
  issues: BrandMappingIssue[];
  onSave: (mapping: AccountBrandMapping, previousKey?: string) => void;
  onRemove: (key: string) => void;
}

export function AccountBrandManager({ mappings, issues, onSave, onRemove }: Props) {
  const [label, setLabel] = useState("");
  const [brand, setBrand] = useState("");
  const [teamId, setTeamId] = useState(UNITY_TEAM_ID);
  const [editing, setEditing] = useState<string | undefined>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [deleting, setDeleting] = useState<EffectiveAccountBrandMapping | null>(null);
  const brandInput = useRef<HTMLInputElement>(null);
  const cancelDelete = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!deleting) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelDelete.current?.focus();
    return () => { previous?.focus(); };
  }, [deleting]);

  const reset = () => { setLabel(""); setBrand(""); setEditing(undefined); setTeamId(UNITY_TEAM_ID); setError(""); };
  const save = () => {
    try {
      const normalizedBrand = brand.trim().toLowerCase();
      if (!label.trim()) throw new Error("请输入账号标签 label");
      if (!normalizedBrand) throw new Error("请输入脱敏品牌");
      if (!/^[a-z][a-z0-9_]*$/.test(normalizedBrand)) throw new Error("品牌只能使用小写字母、数字、下划线且以字母开头");
      const [mapping] = parseAccountBrandMappings([{ teamId, accountLabel: label, brand: normalizedBrand }]);
      const key = accountBrandKey(teamId, mapping.accountLabel);
      if (mappings.some((m) => accountBrandKey(m.teamId, m.accountLabel) === key && key !== editing)) {
        throw new Error("该团队的账号标签已存在，请编辑现有映射");
      }
      onSave(mapping, editing);
      setNotice(`已保存账号 ${mapping.accountLabel} 的品牌映射，关联应用已更新`);
      reset();
    } catch (reason) { setError(String(reason).replace(/^Error: /, "")); }
  };

  return <section className="manage-section account-brand-section">
    <div className="manage-section-heading">
      <h2>账号与品牌映射</h2>
      <p>按发布账号 label 匹配品牌，自动生成应用后门；本地配置优先于远程配置。</p>
    </div>
    {issues.length > 0 && <div className="brand-mapping-warning" role="status">
      <h3>有 {issues.length} 项账号映射需要配置</h3>
      <p>以下提示会保留至配置完成。应用目录可在“通用 → 刷新配置”同步。</p>
      <ul>{issues.map((issue) => <li key={issue.key}>
        <div className="brand-warning-heading">
          <strong>{issue.accountLabel || "账号信息缺失"}</strong>
          <span>{issue.message}</span>
          {issue.reason === "missing" && <button onClick={() => {
            setLabel(issue.accountLabel); setTeamId(issue.teamId); setBrand(""); setEditing(undefined); setError(""); setNotice("");
            brandInput.current?.focus();
          }}>添加映射</button>}
        </div>
        <div className="brand-warning-apps">{issue.apps.map((app) => <span key={app.package}>{app.name}（{app.package}）</span>)}</div>
      </li>)}</ul>
    </div>}

    <div className="brand-mapping-form">
      <div className="brand-form-heading"><h3>{editing ? "编辑映射" : "添加映射"}</h3><span>{teamId === UNITY_TEAM_ID ? "Unity" : `团队 ${teamId}`} · Android</span></div>
      <div className="brand-form-fields">
        <label><span>账号标签 label</span><input aria-label="账号标签 label" value={label} placeholder="例如 FunTech" onChange={(e) => setLabel(e.target.value)} /></label>
        <label><span>脱敏品牌</span><input ref={brandInput} aria-label="脱敏品牌" value={brand} placeholder="例如 funtech" onChange={(e) => setBrand(e.target.value)} /></label>
        <div className="brand-form-actions"><button className="primary" onClick={save}>{editing ? "保存映射" : "添加映射"}</button>{editing && <button onClick={reset}>取消编辑</button>}</div>
      </div>
      <p className="brand-backdoor-preview">后门预览：<code>{brand.trim() ? backdoorForBrand(brand.trim().toLowerCase()) : "填写品牌后自动生成"}</code></p>
      {error && <p className="brand-mapping-error" role="alert">{error}</p>}
      {notice && <p className="brand-mapping-notice" role="status">{notice}</p>}
    </div>

    <ul className="manage-list brand-mapping-list">{mappings.map((mapping) => {
      const key = accountBrandKey(mapping.teamId, mapping.accountLabel);
      return <li className="brand-mapping-row" key={key}>
        <div className="brand-mapping-identity"><strong>{mapping.accountLabel}</strong><span>→ {mapping.brand}</span><small>{mapping.teamId === UNITY_TEAM_ID ? "Unity" : `团队 ${mapping.teamId}`}</small><span className="manage-badge">{mapping.source === "local" ? "本地" : "远程 / 内置"}</span></div>
        <div className="brand-row-actions"><button onClick={() => {
          setLabel(mapping.accountLabel); setBrand(mapping.brand); setTeamId(mapping.teamId); setEditing(key); setError(""); setNotice("");
          brandInput.current?.focus();
        }}>编辑</button><button className="danger" onClick={() => setDeleting(mapping)}>删除</button></div>
        <code className="brand-mapping-backdoor">{backdoorForBrand(mapping.brand)}</code>
      </li>;
    })}</ul>
    {!mappings.length && <p className="brand-mapping-notice">暂无映射，可添加发布账号与品牌的对应关系。</p>}

    {deleting && createPortal(<div className="save-description-backdrop" onMouseDown={(e) => { if (e.currentTarget === e.target) setDeleting(null); }}>
      <div className="save-description-dialog brand-delete-dialog" role="dialog" aria-modal="true" aria-labelledby="brand-delete-title"
        onKeyDown={(e) => {
          if (e.key === "Escape") { e.preventDefault(); setDeleting(null); }
          if (e.key === "Tab") {
            const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>("button");
            const target = e.shiftKey ? buttons[0] : buttons[buttons.length - 1];
            if (document.activeElement === target) { e.preventDefault(); (e.shiftKey ? buttons[buttons.length - 1] : buttons[0]).focus(); }
          }
        }}>
        <h3 id="brand-delete-title">删除账号品牌映射</h3>
        <p>确认删除账号“{deleting.accountLabel}”对应的品牌“{deleting.brand}”？关联应用将重新检查品牌配置，远程刷新不会恢复这条映射。</p>
        <div className="save-description-actions"><button ref={cancelDelete} onClick={() => setDeleting(null)}>取消</button><button className="danger" onClick={() => {
          onRemove(accountBrandKey(deleting.teamId, deleting.accountLabel));
          setNotice(`已删除账号 ${deleting.accountLabel} 的映射，可重新添加恢复`);
          if (editing === accountBrandKey(deleting.teamId, deleting.accountLabel)) reset();
          setDeleting(null);
        }}>确认删除</button></div>
      </div>
    </div>, document.body)}
  </section>;
}
