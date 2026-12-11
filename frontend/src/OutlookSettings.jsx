import { formatDateTime } from "./dates";
import ActionButton from "./ActionButton";
import MaskedSettingInput from "./MaskedSettingInput";
import { useEffect, useRef, useState } from "react";

/** Match the integration heading style with a decorative Outlook icon. */
function OutlookHeading({ title = "Calendário Outlook" }) {
  return <div className="outlook-settings-brand"><h3>{title}</h3><span className="outlook-brand-icon" aria-hidden="true">
    <svg className="outlook-icon" viewBox="0 0 32 32" focusable="false">
      <rect x="12" y="2" width="18" height="24" rx="2" fill="#0078d4"/>
      <path fill="#28a8ea" d="M12 7h9v8h-9z"/><path fill="#50d9ff" d="M21 7h9v8h-9z"/>
      <path fill="#1490df" d="M12 15h9v8h-9z"/><path fill="#0078d4" d="M21 15h9v8h-9z"/>
      <path fill="#0078d4" d="M8 13h23v15a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2z"/>
      <path fill="#28a8ea" d="m8 13 11.5 9L31 13v15a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2z"/>
      <rect x="1" y="8" width="17" height="20" rx="2" fill="#106ebe"/>
      <ellipse cx="9.5" cy="18" rx="4" ry="5.5" fill="none" stroke="#fff" strokeWidth="2.3"/>
    </svg>
  </span></div>;
}

export default function OutlookSettings({ onError }) {
  const [status, setStatus] = useState(null);
  const [clientId, setClientId] = useState("");
  const [tenant, setTenant] = useState("common");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const actionVersion = useRef(0);
  useEffect(() => {
    let active = true;
    let initialized = false;
    const load = () => window.notetaker?.outlookStatus().then((value) => {
      if (!active) return;
      setStatus(value);
      if (!initialized) { setClientId(value.client_id); setTenant(value.tenant); initialized = true; }
    }).catch((error) => { if (active) onError(error.message); });
    load();
    const timer = setInterval(load, 5000);
    return () => { active = false; clearInterval(timer); };
  }, []);
  const run = async (action, operation, message) => {
    const version = ++actionVersion.current;
    setBusy(action); setNotice("");
    try {
      const result = await operation();
      const current = await window.notetaker.outlookStatus();
      if (version === actionVersion.current) { setStatus(current); setNotice(result?.disabled ? "" : message); }
    } catch (error) {
      if (version === actionVersion.current) { onError(error.message); setStatus(await window.notetaker.outlookStatus()); }
    } finally { if (version === actionVersion.current) setBusy(""); }
  };
  if (!window.notetaker?.outlookStatus) return <article className="card outlook-settings"><OutlookHeading title="Outlook"/><p>A ligação ao Outlook está disponível na aplicação de desktop.</p></article>;
  const changed = clientId.trim() !== status?.client_id || tenant.trim() !== status?.tenant;
  return <article className="card outlook-settings" aria-busy={Boolean(busy) || Boolean(status?.busy)}>
    <div className="gitlab-settings-heading"><OutlookHeading/><div className="gitlab-settings-badges"><span className={`gitlab-connection-badge ${status?.enabled ? "is-enabled" : ""}`}><i aria-hidden="true"/>{status?.enabled ? "Sincronização ativa" : "Sincronização desativada"}</span><span className="gitlab-mode-badge">Só leitura</span></div></div>
    <dl className="gitlab-connection-details integration-connection-details">
      <div><dt>Conta</dt><dd><strong>{status?.connected ? status.name : "Nenhuma conta ligada"}</strong><span>Conta autorizada no Outlook</span></dd></div>
      <div><dt>Última sincronização</dt><dd><strong>{status?.last_sync_at ? formatDateTime(status.last_sync_at) : "Ainda não realizada"}</strong><span>{status?.enabled ? "Atualização a cada 60 segundos" : "Liga a conta para sincronizar o calendário"}</span></dd></div>
    </dl>
    <p>Acesso apenas de leitura ao Outlook. As reuniões preparadas e as notas são guardadas nesta aplicação.</p>
    <p>Recebe até dois avisos configuráveis por reunião. Por predefinição, 5 minutos antes e à hora de início, com a aplicação aberta, mesmo minimizada.</p>
    <details className="integration-configuration"><summary>Configurações</summary>
    <form onSubmit={(event) => { event.preventDefault(); run("configure", () => window.notetaker.configureOutlook({ client_id: clientId.trim(), tenant: tenant.trim() }), "Configuração guardada. Podes ligar a conta."); }}>
      <MaskedSettingInput label="Client ID" value={clientId} onChange={(event) => setClientId(event.target.value)} disabled={Boolean(busy) || !status} placeholder="ID da aplicação Microsoft Entra" required/>
      <MaskedSettingInput label="Tenant ID" value={tenant} onChange={(event) => setTenant(event.target.value)} disabled={Boolean(busy) || !status} placeholder="common ou Tenant ID" required/>
      <p>Guardar uma nova configuração desliga a conta atual.</p>
      <ActionButton type="submit" className="secondary-action" disabled={!status || Boolean(busy) || status.busy || !changed}>Guardar configuração</ActionButton>
    </form>
    </details>
    {status?.error && <p role="alert">{status.error}</p>}
    {notice && <p role="status">{notice}</p>}
    <details className="integration-configuration"><summary>Como configurar a ligação</summary>
      <p>No Microsoft Entra, regista uma aplicação com os tipos de conta que pretendes permitir. Adiciona a plataforma “Mobile and desktop applications” com o URI de redirecionamento <code>http://localhost/callback</code>.</p>
      <p>Nas permissões delegadas do Microsoft Graph, adiciona <code>User.Read</code> e <code>Calendars.ReadBasic</code>. A ligação pede também <code>offline_access</code> para renovar a sessão. Usa o Client ID e, para uma organização específica, o Tenant ID. Não é necessário criar um client secret.</p>
      <p>A organização pode exigir aprovação de um administrador. A integração consulta o calendário principal e não altera eventos no Outlook.</p>
    </details>
    <div className="integration-footer">
      {status?.connected ? <><ActionButton type="button" className="secondary-action" disabled={!status.enabled || Boolean(busy) || status.busy} onClick={() => run("sync", () => window.notetaker.syncOutlook(), "Calendário atualizado.")}>Forçar sincronização</ActionButton><ActionButton type="button" className="secondary-action" disabled={Boolean(busy) && busy !== "sync"} onClick={() => run("disconnect", () => window.notetaker.setOutlookEnabled(false), "Sincronização desativada e conta desligada. As reuniões e notas foram preservadas.")}>Desativar sincronização</ActionButton></> : <ActionButton type="button" className="primary-action" disabled={!status?.client_id || changed || Boolean(busy) || status?.busy} onClick={() => run("connect", () => window.notetaker.connectOutlook(), "Conta ligada e calendário sincronizado.")}>{busy === "connect" ? "A aguardar autorização no browser…" : "Ligar conta Outlook"}</ActionButton>}
      {busy === "connect" && <ActionButton type="button" className="secondary-action" onClick={() => window.notetaker.cancelOutlookLogin().catch((error) => onError(error.message))}>Cancelar ligação</ActionButton>}
    </div>
  </article>;
}
