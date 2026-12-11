import { formatDateTime } from "./dates";
import ActionButton from "./ActionButton";
import MaskedSettingInput from "./MaskedSettingInput";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { api } from "./api";
import MultiSelect from "./MultiSelect";
import Select from "./Select";
import { publishRepositories, useGitLabRepositories } from "./GitLabRepositoryPicker";

const STATUS_CATEGORIES = [["pending", "Pendentes"], ["conflicts", "Conflitos"], ["hidden", "Ocultas"], ["inactive", "Sem atribuição / acesso"]];
const FIELD_LABELS = { title: "Título", description: "Descrição", state: "Estado", labels: "Etiquetas", due_date: "Prazo", milestone_id: "Milestone", estimate_seconds: "Estimativa", start_date: "Data de início" };

// Keep time entries separate because an uncertain delivery must not be retried blindly.
function timeEntryDescription(entry, showPending = true) {
  const hours = Math.floor(entry.duration_seconds / 3600);
  const minutes = Math.floor(entry.duration_seconds % 3600 / 60);
  const seconds = entry.duration_seconds % 60;
  const duration = [hours && `${hours} h`, minutes && `${minutes} min`, seconds && `${seconds} s`].filter(Boolean).join(" ") || "0 min";
  if (!showPending && entry.sync_state === "pending") return duration;
  return `${duration} · ${entry.sync_state === "pending" ? "Por enviar" : "Envio por confirmar"}`;
}

export function GitLabIcon() {
  return <svg className="gitlab-icon" viewBox="0 0 24 24" role="img" aria-label="Origem GitLab"><path fill="#e24329" d="m12 22 4.4-13H7.6z"/><path fill="#fc6d26" d="M12 22 2 9h5.6zm0 0L22 9h-5.6z"/><path fill="#fca326" d="M2 9 4.2 2 7.6 9zm20 0L19.8 2 16.4 9zM2 9l-1 4 11 9zm20 0 1 4-11 9z"/></svg>;
}

export function LocalToGitLabIcon() {
  return <span className="local-to-gitlab-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M3 4h18v12H3zM8 20h8M12 16v4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"/></svg><svg viewBox="0 0 24 24"><path d="M3 12h17m-6-6 6 6-6 6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg><GitLabIcon/></span>;
}

export default function GitLabSettings({ onError, refresh }) {
  const repositoryState = useGitLabRepositories(onError);
  const [repositoryId, setRepositoryId] = useState(1);
  const [newRepository, setNewRepository] = useState("");
  const [addingRepository, setAddingRepository] = useState(false);
  const [repositoriesOpen, setRepositoriesOpen] = useState(false);
  const [serverUrl, setServerUrl] = useState(null);
  const repositoryQuery = repositoryId === 1 ? "" : `?repository_id=${repositoryId}`;
  const loadRequest = useRef(0);
  const [config, setConfig] = useState(null), [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [draft, setDraft] = useState(null), [token, setToken] = useState("");
  const [tokenPreview, setTokenPreview] = useState("");
  const [savedMessage, setSavedMessage] = useState("");
  const [labelCatalogue, setLabelCatalogue] = useState({ connection: "", labels: [] });
  const [labelsLoading, setLabelsLoading] = useState(false), [labelsError, setLabelsError] = useState("");
  const [category, setCategory] = useState(null), [detailsRetry, setDetailsRetry] = useState(0);
  const [details, setDetails] = useState({ category: null, loading: false, results: [], error: "" });
  const panelId = useId(), statButtons = useRef({});
  // The primary row can remain only as global configuration after it is unlinked.
  useEffect(() => {
    if (repositoryState.loading || !repositoryState.repositories.length || repositoryState.repositories.some((item) => item.id === repositoryId)) return;
    setDraft(null); setConfig(null); setCategory(null); setRepositoryId(repositoryState.repositories[0].id);
  }, [repositoryState.loading, repositoryState.repositories, repositoryId]);
  // Refresh the open category alongside the counters; cancel stale requests on switches.
  useEffect(() => {
    if (!category || !config || (category === "pending" && config.read_only)) return;
    const controller = new AbortController();
    let cancelled = false;
    setDetails((previous) => ({ category, loading: true, error: "", results: previous.category === category ? previous.results : [] }));
    api(`/gitlab/tasks/?category=${category}${repositoryId === 1 ? "" : `&repository_id=${repositoryId}`}`, { signal: controller.signal }).then((result) => {
      if (!cancelled) setDetails({ category, loading: false, results: result.results, error: "" });
    }).catch((error) => {
      if (!cancelled) setDetails({ category, loading: false, results: [], error: error.message });
    });
    return () => { cancelled = true; controller.abort(); };
  }, [category, config, detailsRetry, repositoryId]);
  // A permission change hides the pending category without discarding queued edits.
  useEffect(() => {
    if (config?.read_only && category === "pending") setCategory(null);
  }, [config?.read_only, category]);
  const closeDetails = () => { setCategory(null); statButtons.current[category]?.focus(); };
  const openIssue = async (url) => {
    try {
      if (window.notetaker?.openGitLab) await window.notetaker.openGitLab(url);
      else window.open(url, "_blank", "noopener,noreferrer");
    } catch (error) { onError(error.message); }
  };
  // Keep a failed request distinct from the initial loading state.
  const load = useCallback(async () => {
    const version = ++loadRequest.current;
    try {
      const [result, preview] = await Promise.all([api(`/gitlab/${repositoryQuery}`), window.notetaker?.gitLabTokenPreview?.() || Promise.resolve("")]);
      if (version !== loadRequest.current) return;
      if (!result || typeof result.base_url !== "string") throw new Error("Configuração GitLab inválida.");
      setConfig(result);
      setTokenPreview(preview);
      setServerUrl((previous) => previous ?? result.base_url);
      setDraft((previous) => previous || { base_url: result.base_url || "", project_path: result.project_path || "",
        primary_labels: result.primary_labels || [], start_label: result.start_label || "" });
      setLoadError("");
    } catch (error) {
      if (version !== loadRequest.current) return;
      setLoadError(error.message);
      throw error;
    }
  }, [repositoryQuery]);
  useEffect(() => {
    load().catch((error) => onError(error.message));
    const timer = setInterval(() => load().catch((error) => onError(error.message)), 10000);
    return () => { clearInterval(timer); loadRequest.current += 1; };
  }, [load, onError]);
  useEffect(() => {
    if (!config?.has_token || !config.base_url || !repositoryState.repositories.some((item) => item.id === repositoryId)) return;
    const controller = new AbortController();
    let cancelled = false;
    setLabelsLoading(true); setLabelsError("");
    api(`/gitlab/labels/?repository_id=${repositoryId}`, { signal: controller.signal }).then((labels) => {
      if (!Array.isArray(labels)) throw new Error("Lista de etiquetas inválida.");
      if (!cancelled) setLabelCatalogue({ connection: `${config.base_url}/${config.project_path}`, labels });
    }).catch((error) => { if (!cancelled) setLabelsError(error.message); })
      .finally(() => { if (!cancelled) setLabelsLoading(false); });
    return () => { cancelled = true; controller.abort(); };
  }, [config?.base_url, config?.project_path, config?.has_token, repositoryId, repositoryState.repositories]);
  const run = async (operation) => {
    if (busy) return;
    setBusy(true);
    try {
      await operation();
      await load();
      refresh(["gitlab", "tasks", "tags", "task-sections"]).catch((error) => onError(error.message));
    }
    catch (error) { onError(error.message); }
    finally { setBusy(false); }
  };
  // Retry only the failed read; leave synchronization and remote writes untouched.
  const retryLoad = async () => {
    if (busy) return;
    setBusy(true);
    try { await load(); }
    catch (error) { onError(error.message); }
    finally { setBusy(false); }
  };
  if (!config) return <article className="card gitlab-settings">{loadError ? <><p role="alert">Não foi possível carregar a integração GitLab: {loadError}</p><ActionButton type="button" disabled={busy} onClick={retryLoad}>Tentar novamente</ActionButton></> : "A carregar integração GitLab…"}</article>;
  const connectionKey = `${draft.base_url.trim().replace(/\/$/, "")}/${draft.project_path.trim()}`;
  const connectionComplete = Boolean(draft.base_url.trim() && draft.project_path.trim() && (config.has_token || token.trim()));
  const projectLabels = labelCatalogue.connection === connectionKey ? labelCatalogue.labels : [];
  const labelOptions = [...projectLabels, ...[...draft.primary_labels, draft.start_label].filter(Boolean)
    .filter((name) => !projectLabels.some((label) => label.name === name))
    .filter((name, index, names) => names.indexOf(name) === index).map((name) => ({ id: name, name }))];
  const saveToken = async (value) => {
    if (window.notetaker?.saveGitLabToken) await window.notetaker.saveGitLabToken(value);
    else await api("/gitlab/credentials/", { method: "POST", body: JSON.stringify({ token: value }) });
    setToken("");
    setSavedMessage(value ? "Token guardado." : "Token removido.");
  };
  const testConnection = async () => {
    if (busy || !connectionComplete) return;
    setBusy(true); setSavedMessage(""); setLabelsError("");
    try {
      const result = await api("/gitlab/check/", { method: "POST", body: JSON.stringify({
        repository_id: repositoryId, base_url: draft.base_url.trim(), project_path: draft.project_path.trim(),
        ...(!config.has_token ? { token: token.trim() } : {}),
      }) });
      setLabelCatalogue({ connection: connectionKey, labels: result.labels });
      setSavedMessage(`Conexão confirmada: ${result.username} · ${result.project_path}.`);
    } catch (error) { onError(error.message); }
    finally { setBusy(false); }
  };
  const listing = details.category === category ? details : { loading: true, results: [], error: "" };
  return <article className="card gitlab-settings" aria-busy={busy}>
    <div className="gitlab-settings-heading">
      <div className="gitlab-settings-brand"><div><h2>GitLab</h2><p>As tuas tarefas, ligadas ao teu projeto.</p></div><span className="gitlab-brand-icon"><GitLabIcon/></span></div>
      <div className="gitlab-settings-badges"><span className={`gitlab-connection-badge ${config.enabled ? "is-enabled" : ""}`}><i aria-hidden="true"/>{config.enabled ? "Sincronização ativa" : "Sincronização desativada"}</span><span className="gitlab-mode-badge">{config.read_only ? "Só leitura" : "Escrita automática"}</span></div>
    </div>

    <dl className="gitlab-connection-details integration-connection-details">
      <div><dt>Conta</dt><dd><strong>{config.username || "Não autenticada"}</strong><span>Conta identificada pelo token GitLab</span></dd></div>
      <div><dt>Última sincronização</dt><dd><strong>{config.last_sync_at ? formatDateTime(config.last_sync_at) : "Ainda não realizada"}</strong><span>{config.enabled ? "Atualização a cada 60 segundos" : "Ativa a ligação para importar tarefas"}</span></dd></div>
    </dl>

    <details className="gitlab-global-settings integration-configuration">
      <summary>Configurações</summary>
      <p>O servidor e o token são partilhados por todos os repositórios vinculados.</p>
      <form className="gitlab-configuration" onSubmit={(event) => {
        event.preventDefault();
        run(async () => {
          const changed = serverUrl.trim() !== config.base_url;
          if (changed) {
            const saved = await api("/gitlab/", { method: "PATCH", body: JSON.stringify({ base_url: serverUrl.trim() }) });
            setServerUrl(saved.base_url);
            setDraft((previous) => previous ? { ...previous, base_url: saved.base_url } : previous);
            if (config.has_token && window.notetaker?.saveGitLabToken) await window.notetaker.saveGitLabToken("");
          }
          if (token.trim()) await saveToken(token.trim());
          setSavedMessage("Configuração global guardada.");
        });
      }}>
        <fieldset disabled={busy}>
          <MaskedSettingInput label="Servidor GitLab" type="url" required value={serverUrl || ""} disabled={busy} placeholder="https://gitlab.example.com" onChange={(event) => { setServerUrl(event.target.value); setSavedMessage(""); }}/>
          <span className={`gitlab-token-state ${config.has_token ? "is-configured" : ""}`}>{config.has_token ? "Token configurado" : "Token por configurar"}</span>
          <MaskedSettingInput label={config.has_token ? "Substituir token pessoal GitLab (opcional)" : "Token pessoal GitLab"} type="password" maxLength={4096} value={token} hasValue={config.has_token} maskedValue={tokenPreview} disabled={busy} onChange={(event) => { setToken(event.target.value); setSavedMessage(""); }}/>
          <div className="gitlab-sync-actions">
            <ActionButton type="submit" className="secondary-action" disabled={busy || !serverUrl?.trim()}>Guardar configuração global</ActionButton>
            {config.has_token && <ActionButton type="button" className="secondary-action" disabled={busy} onClick={() => run(() => saveToken(""))}>Remover token</ActionButton>}
          </div>
          {!config.has_token && !window.notetaker?.saveGitLabToken && <p role="status">No browser, o token fica apenas em memória até o backend reiniciar.</p>}
        </fieldset>
      </form>
    </details>
    <details className="integration-configuration gitlab-repositories-panel" open={repositoriesOpen} onToggle={(event) => setRepositoriesOpen(event.currentTarget.open)}><summary>Repositórios</summary>
    <section className="gitlab-repositories">
      <p>Todos os repositórios vinculados são sincronizados quando a integração está ativa. Os filtros de tarefas alteram apenas a apresentação.</p>
      <div className="gitlab-repository-selector">
      {repositoryState.repositories.length > 0 && <label>Repositório a configurar<Select aria-label="Repositório a configurar" value={repositoryId} disabled={busy} onChange={(event) => {
        setDraft(null); setConfig(null); setCategory(null); setRepositoryId(Number(event.target.value));
      }}>{repositoryState.repositories.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></label>}
      <ActionButton type="button" className="primary-action gitlab-repository-plus" aria-label="Adicionar repositório GitLab" aria-expanded={addingRepository} aria-controls={`${panelId}-add-repository`} disabled={busy} onClick={() => setAddingRepository((value) => !value)}>+</ActionButton>
      </div>
      {addingRepository && <form id={`${panelId}-add-repository`} className="gitlab-repository-add" onSubmit={async (event) => {
        event.preventDefault(); if (busy || !newRepository.trim()) return;
        setBusy(true);
        try {
          const value = await api("/gitlab/repositories/", { method: "POST", body: JSON.stringify({ project_path: newRepository.trim() }) });
          publishRepositories(value); setNewRepository(""); setAddingRepository(false);
          const added = value.repositories.find((item) => item.id === value.attached_id) || value.repositories.at(-1);
          setDraft(null); setConfig(null); setCategory(null); setRepositoryId(added.id);
          if (added.id === repositoryId) await load();
          if (config.enabled) {
            try { await api(`/gitlab/sync/?repository_id=${added.id}`, { method: "POST" }); }
            catch (error) { onError(error.message); }
          }
          refresh(["gitlab", "tasks", "tags", "task-sections"]).catch((error) => onError(error.message));
        } catch (error) { onError(error.message); }
        finally { setBusy(false); }
      }}>
        <label>Adicionar repositório<input value={newRepository} disabled={busy || !config.has_token || !config.base_url} maxLength={500} placeholder="grupo/projeto" onChange={(event) => setNewRepository(event.target.value)}/></label>
        <ActionButton type="submit" className="secondary-action" disabled={busy || !config.has_token || !config.base_url || !newRepository.trim()}>Ligar repositório</ActionButton>
      </form>}
    </section>
    {!repositoryState.repositories.length && !repositoryState.loading && <p>Nenhum repositório vinculado. As tarefas existentes continuam guardadas nesta aplicação.</p>}
    {repositoryState.repositories.some((item) => item.id === repositoryId) && <>
    <section className="gitlab-repository-settings">
    <div className="gitlab-repository-heading"><h3>{config.project_path || "Repositório selecionado"}</h3><ActionButton type="button" className="secondary-action" disabled={busy} onClick={async () => {
      if (busy) return;
      setBusy(true);
      try {
        const value = await api("/gitlab/repositories/", { method: "DELETE", body: JSON.stringify({ repository_id: repositoryId }) });
        publishRepositories(value);
        setCategory(null); setDraft(null); setConfig(null); setRepositoryId(value.repositories[0]?.id || 1);
        setSavedMessage("Repositório desvinculado. As tarefas, notas e tempos foram preservados.");
        if ((value.repositories[0]?.id || 1) === repositoryId) await load();
        refresh(["gitlab", "tasks", "tags", "task-sections"]).catch((error) => onError(error.message));
      } catch (error) { onError(error.message); }
      finally { setBusy(false); }
    }}>Desvincular repositório</ActionButton></div>
    <p className="repository-scope-notice">Estas configurações aplicam-se apenas ao repositório selecionado: <strong>{config.project_path}</strong>.</p>
      <label className="gitlab-write-toggle"><input type="checkbox" checked={!config.read_only} disabled={busy} onChange={(event) => { run(() => api(`/gitlab/?repository_id=${repositoryId}`, { method: "PATCH", body: JSON.stringify({ write_enabled: event.target.checked }) })); }}/><span>Permitir escrita no GitLab<small>As alterações e os tempos são enviados automaticamente. Publicar tarefas locais continua a exigir o botão da tarefa.</small></span></label>
        <div className="gitlab-sync-explanation"><strong>{config.read_only ? "Apenas consulta e importação" : "Envio automático ativo"}</strong><p>{config.read_only ? "Escritas remotas bloqueadas. Podes continuar a editar e registar tempo localmente." : "Título, descrição, estado, etiquetas, estimativas e tempos são enviados a cada sincronização. Tarefas com conflitos ficam pendentes."}</p><small>{config.enabled ? "Consulta automaticamente com a app em execução, incluindo minimizada." : "Enquanto desativada, não são feitos pedidos ao GitLab."}</small></div>


    <form className="gitlab-configuration" onSubmit={(event) => {
      event.preventDefault();
      if (!connectionComplete) return;
      run(async () => {
        const saved = await api(`/gitlab/${repositoryQuery}`, { method: "PATCH", body: JSON.stringify({ project_path: draft.project_path.trim() }) });
        setConfig(saved);
        setDraft({ base_url: saved.base_url || "", project_path: saved.project_path || "",
          primary_labels: saved.primary_labels || [], start_label: saved.start_label || "" });
        publishRepositories(saved);
        setSavedMessage("Configuração do repositório guardada.");
      });
    }}>
      <fieldset disabled={busy}>
        <label>Caminho do projeto<input required maxLength={500} value={draft.project_path} placeholder="grupo/projeto" onChange={(event) => { setDraft({ ...draft, project_path: event.target.value }); setSavedMessage(""); }}/></label>

        <div className="gitlab-sync-actions gitlab-configuration-actions">
          <ActionButton type="button" className="secondary-action" disabled={busy || !connectionComplete} onClick={(event) => { if (event.currentTarget.form.reportValidity()) testConnection(); }}>Testar conexão</ActionButton>
          <ActionButton type="submit" className="secondary-action" disabled={busy || !connectionComplete}>Guardar configuração</ActionButton>
        </div>
      </fieldset>
    </form>

    <details className="integration-configuration gitlab-label-rules">
      <summary>Regras de etiquetas</summary>
      <form className="gitlab-configuration" onSubmit={(event) => {
        event.preventDefault();
        run(async () => {
          const saved = await api(`/gitlab/?repository_id=${repositoryId}`, { method: "PATCH", body: JSON.stringify({ primary_labels: draft.primary_labels, start_label: draft.start_label }) });
          setConfig(saved); publishRepositories(saved);
          setSavedMessage("Regras de etiquetas guardadas para este repositório.");
        });
      }}><fieldset disabled={busy}>

          <label>Exigir uma destas etiquetas ao publicar tarefas<MultiSelect options={labelOptions} value={draft.primary_labels}
            label="Etiquetas exigidas ao publicar tarefas" disabled={busy || labelsLoading || !projectLabels.length}
            emptyMessage={labelsLoading ? "A carregar etiquetas…" : "Conecta o repositório para selecionar etiquetas."}
            onChange={(primary_labels) => { setDraft({ ...draft, primary_labels }); setSavedMessage(""); }}/><small className="integration-field-help">Opcional. Se selecionares etiquetas, cada tarefa publicada deve incluir pelo menos uma delas.</small></label>
          <label>Etiqueta que define a data de início
            <Select aria-label="Etiqueta de data de início" value={draft.start_label} disabled={busy || labelsLoading || !projectLabels.length}
              onChange={(event) => { setDraft({ ...draft, start_label: event.target.value }); setSavedMessage(""); }}>
              <option value="">Nenhuma</option>{labelOptions.map((label) => <option key={label.id} value={label.name}>{label.name}</option>)}
            </Select><small className="integration-field-help">Opcional. Ao atribuir esta etiqueta a uma tarefa, a data de início é preenchida com a data atual.</small>
          </label>
          {labelsError && <p role="alert">Não foi possível carregar as etiquetas: {labelsError}</p>}
        
        <ActionButton type="submit" className="secondary-action" disabled={busy}>Guardar regras de etiquetas</ActionButton>
      </fieldset></form>
    </details>
    </section>
    </>}
    </details>
    {repositoryState.repositories.some((item) => item.id === repositoryId) && <>


    <div className="gitlab-sync-stats" role="group" aria-label="Resumo da sincronização">
      {STATUS_CATEGORIES.filter(([key]) => key !== "pending" || !config.read_only).map(([key, label]) => <ActionButton type="button" key={key} ref={(element) => { statButtons.current[key] = element; }} className={config[key] > 0 ? `has-items stat-${key}` : ""} aria-expanded={category === key} aria-controls={panelId} onClick={() => setCategory(category === key ? null : key)}><strong>{config[key] ?? 0}</strong><span>{label}</span></ActionButton>)}
    </div>
    {category && !(config.read_only && category === "pending") && <section className="gitlab-status-list" id={panelId} aria-labelledby={`${panelId}-title`} aria-busy={listing.loading} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); closeDetails(); } }}>
      <div className="gitlab-status-list-heading"><h3 id={`${panelId}-title`}>{STATUS_CATEGORIES.find(([key]) => key === category)[1]}</h3><ActionButton type="button" className="text-button" onClick={closeDetails}>Fechar lista</ActionButton></div>
      {listing.loading && <p role="status">A atualizar a lista…</p>}
      {listing.error ? <div role="alert"><p>Não foi possível carregar as tarefas: {listing.error}</p><ActionButton type="button" className="secondary-action" onClick={() => setDetailsRetry((value) => value + 1)}>Tentar novamente</ActionButton></div> : <>
        {!listing.loading && !listing.results.length && <p className="empty">Não existem tarefas nesta categoria.</p>}
        {!!listing.results.length && <ul>{listing.results.map((item) => <li key={item.task_id}>
          <div className="gitlab-status-task-heading"><strong>#{item.issue_iid} · {item.title || "Tarefa sem título"}</strong><ActionButton type="button" className="text-button" onClick={() => openIssue(item.web_url)}>Abrir no GitLab</ActionButton></div>
          {!config.read_only && item.pending_fields.length > 0 && <p>Alterações por enviar: {item.pending_fields.map((field) => FIELD_LABELS[field] || field).join(", ")}.</p>}
          {item.conflict_fields.length > 0 && <p>Campos em conflito: {item.conflict_fields.map((field) => FIELD_LABELS[field] || field).join(", ")}.</p>}
          {item.time_entries.filter((entry) => !config.read_only || entry.sync_state !== "pending" || entry.error).map((entry, index) => <p key={index}>Tempo: {timeEntryDescription(entry, !config.read_only)}{entry.error && <span className="gitlab-status-task-error"> · {entry.error}</span>}</p>)}
          {(item.hidden || !item.active) && <p>{[item.hidden && "Oculta nesta app", !item.active && "Sem atribuição / acesso"].filter(Boolean).join(" · ")}</p>}
          {item.hidden && <><ActionButton type="button" className="secondary-action" disabled={busy || listing.loading} onClick={() => run(() => api(`/tasks/${item.task_id}/unhide/`, { method: "POST" }))}>Voltar a mostrar</ActionButton>{!item.active && <p>A tarefa só volta às listas normais quando tiveres novamente atribuição e acesso.</p>}</>}
          {item.error && <p className="gitlab-status-task-error">{item.error}</p>}
        </li>)}</ul>}
      </>}
    </section>}
    {config.error && <div role="alert" className="gitlab-settings-error"><strong>Não foi possível sincronizar</strong><p>{config.error}</p></div>}

    </>}
    {savedMessage && <p role="status">{savedMessage}</p>}
    <div className="integration-footer">
      <ActionButton type="button" className="secondary-action" disabled={busy || !config.enabled || !config.has_token || !repositoryState.repositories.length} onClick={() => run(() => api("/gitlab/sync/", { method: "POST" }))}>Forçar sincronização</ActionButton>
      <ActionButton type="button" className="secondary-action" disabled={busy || (!config.enabled && (!config.has_token || !config.base_url || !repositoryState.repositories.length))} onClick={() => run(() => api("/gitlab/", { method: "PATCH", body: JSON.stringify({ enabled: !config.enabled }) }))}>{config.enabled ? "Desativar sincronização" : "Ativar sincronização"}</ActionButton>
    </div>
  </article>;
}
