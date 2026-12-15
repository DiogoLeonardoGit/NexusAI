import ActionButton from "./ActionButton";
import { confirmAction } from "./ConfirmationDialog";
import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import MultiSelect from "./MultiSelect";
import Select from "./Select";
import { LOCAL_SOURCE_ID } from "./GitLabRepositoryPicker";

const EMPTY_PREFERENCES = {};
let preferencesRequest;

/** Deduplicate concurrent mounts without caching settings between reads. */
function loadTaskPreferences() {
  if (!preferencesRequest) {
    const request = api("/settings/task_preferences/");
    preferencesRequest = request;
    const clear = () => { if (preferencesRequest === request) preferencesRequest = null; };
    request.then(clear, clear);
  }
  return preferencesRequest;
}

function applyPreferenceUpdate(current, detail) {
  if (detail.kind === "grouping") return { ...current, groupByLabel: detail.value };
  if (detail.repositoryId === LOCAL_SOURCE_ID) return { ...current, value: detail.value };
  return { ...current, repositories: { ...current.repositories, [detail.repositoryId]: detail.value } };
}

export const DEFAULT_FILTERS = [
  { id: "todo", name: "A fazer", status: "open", owner: "all" },
  { id: "mine", name: "Minhas tarefas", status: "open", owner: "self" },
  { id: "others", name: "Pendentes de outros intervenientes", status: "open", owner: "other" },
  { id: "done", name: "Concluídas", status: "done", owner: "all" },
  { id: "all", name: "Todas", status: "all", owner: "all" },
];

/** Give existing label views and initial status views the same editable representation. */
export function initialViews(sections) {
  return [{ id: "unassigned", name: "Sem etiqueta de vista", kind: "unassigned", status: "open" },
    ...sections.map((section) => ({ ...section, kind: "label", status: "open" })),
    { id: "done", name: "Concluídas", kind: "status", status: "done" }];
}

/** Match explicit view criteria; column status takes precedence over the quick filter. */
export function matchesView(task, view, views = []) {
  if (view.members) return view.members.some((member) => matchesView(task, member, views));
  if (view.repositoryIds && !view.repositoryIds.includes(task.gitlab_repository_id ?? null)) return false;
  if (Object.hasOwn(view, "repositoryId") && (task.gitlab_repository_id ?? null) !== view.repositoryId) return false;
  if (view.status === "done" && task.status !== "done") return false;
  if (view.status === "open" && ["done", "cancelled"].includes(task.status)) return false;
  if (view.owner && view.owner !== "all" && task.owner !== view.owner) return false;
  if ((view.include || []).some((id) => !task.tags?.includes(id))) return false;
  if ((view.exclude || []).some((id) => task.tags?.includes(id))) return false;
  if (view.kind === "label" && !task.tags?.includes(view.tag)) return false;
  if (view.kind === "unassigned" && views.some((item) => (item.members || [item]).some((member) => member.repositoryId === (view.repositoryIds ? task.gitlab_repository_id ?? null : view.repositoryId) && member.kind === "label" && task.tags?.includes(member.tag)))) return false;
  return true;
}

/** Share preferences across task lists and Settings without rewriting existing sections. */
export function useTaskPreferences(onError, repositoryId = null) {
  const [data, setData] = useState({ value: null, legacy: null, repositories: {}, groupByLabel: false }), [loading, setLoading] = useState(true), [saving, setSaving] = useState(false);
  const [savingGrouping, setSavingGrouping] = useState(false);
  const pending = useRef(false);
  const pendingGrouping = useRef(false);
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    const acknowledged = [];
    setLoading(true); setLoadError("");
    loadTaskPreferences().then((item) => {
      // Reapply writes acknowledged while this older read was in flight.
      if (active) setData(acknowledged.reduce(applyPreferenceUpdate, { value: item.value || null, legacy: item.legacy || item.value || null, repositories: item.repositories || {}, groupByLabel: item.group_by_label === true }));
    })
      .catch((error) => { if (active && error.status !== 404) { setLoadError(error.message); onError(error.message); } })
      .finally(() => { if (active) setLoading(false); });
    const update = (event) => {
      acknowledged.push(event.detail);
      setData((current) => applyPreferenceUpdate(current, event.detail));
    };
    window.addEventListener("task-preferences", update);
    return () => { active = false; window.removeEventListener("task-preferences", update); };
  }, [onError, revision]);
  // Only broadcast acknowledged writes so failed saves leave the last valid configuration intact.
  const save = async (next) => {
    if (repositoryId === null || pending.current || loading || loadError) return false;
    pending.current = true; setSaving(true);
    try {
      // Retire the former destination preference when settings are next saved.
      const settings = { ...next };
      delete settings.defaultView;
      await api("/settings/upsert/", { method: "POST", body: JSON.stringify({ key: `task_preferences_${repositoryId}`, value: settings }) });
      preferencesRequest = null;
      window.dispatchEvent(new CustomEvent("task-preferences", { detail: { repositoryId, value: settings } })); return true;
    } catch (error) { onError(error.message); return false; }
    finally { pending.current = false; setSaving(false); }
  };
  // Grouping is a presentation preference shared by all currently selected origins.
  const setGroupByLabel = async (value) => {
    if (pendingGrouping.current || loading || loadError) return;
    pendingGrouping.current = true; setSavingGrouping(true);
    try {
      await api("/settings/upsert/", { method: "POST", body: JSON.stringify({ key: "task_group_by_label", value }) });
      preferencesRequest = null;
      window.dispatchEvent(new CustomEvent("task-preferences", { detail: { kind: "grouping", value } }));
    } catch (error) { onError(error.message); }
    finally { pendingGrouping.current = false; setSavingGrouping(false); }
  };
  const forRepository = (id) => id == null || id === LOCAL_SOURCE_ID ? data.value || EMPTY_PREFERENCES : data.repositories[id] || data.legacy || EMPTY_PREFERENCES;
  return { value: forRepository(repositoryId), forRepository, repositoryId, save, loading, saving, loadError, groupByLabel: data.groupByLabel, setGroupByLabel, savingGrouping, retry: () => setRevision((value) => value + 1) };
}

/** Combine independently configured repositories without sharing label criteria across them. */
export function combinedTaskViews(preferences, repositories, selectedIds, sections, tasks = []) {
  const selected = repositories.filter((item) => selectedIds == null || selectedIds.includes(item.id));
  const includeLocal = selectedIds == null || selectedIds.includes(LOCAL_SOURCE_ID);
  const sources = [...selected.map((item) => ({ id: item.id, name: item.name })), ...(includeLocal && (tasks.some((task) => task.gitlab_repository_id == null) || selectedIds?.includes(LOCAL_SOURCE_ID) || !repositories.length) ? [{ id: null, name: "Locais" }] : [])];
  return sources.flatMap((source) => (preferences.forRepository(source.id).views || initialViews(sections)).map((view) => ({
    ...view, id: `${source.id ?? "local"}:${view.id}`, sourceId: view.id, repositoryId: source.id,
    name: selectedIds?.length === 1 || !repositories.length ? view.name : `${source.name} · ${view.name}`,
  })));
}

/** Merge only label views; each member retains its origin and filter criteria. */
export function groupTaskViewsByLabel(views, tags) {
  const labels = new Map(tags.map((tag) => [tag.id, tag]));
  const groups = new Map(), result = [];
  for (const view of views) {
    if (view.kind !== "label") { result.push(view); continue; }
    let group = groups.get(view.tag);
    if (!group) {
      group = { ...view, id: `label-group:${view.tag}`, name: labels.get(view.tag)?.name || view.name, members: [], collapsed: false };
      delete group.repositoryId;
      delete group.sourceId;
      groups.set(view.tag, group); result.push(group);
    }
    group.members.push(view);
  }
  return result;
}

/** Merge equivalent custom filters while retaining their configured source scope. */
export function combinedTaskFilters(preferences, repositories, selectedIds) {
  const sources = [...repositories.filter((item) => selectedIds == null || selectedIds.includes(item.id)), ...(selectedIds == null || selectedIds.includes(LOCAL_SOURCE_ID) ? [{ id: null, name: "Locais" }] : [])];
  const groups = new Map();
  for (const repository of sources) {
    for (const item of preferences.forRepository(repository.id).filters || DEFAULT_FILTERS) {
      if (DEFAULT_FILTERS.some((original) => JSON.stringify(original) === JSON.stringify(item))) continue;
      // Tag order and omitted default criteria do not change filter semantics.
      const key = JSON.stringify([item.name, item.status || "all", item.owner || "all", item.kind || "status",
        item.kind === "label" ? item.tag : null, [...new Set(item.include || [])].sort((a, b) => a - b), [...new Set(item.exclude || [])].sort((a, b) => a - b)]);
      if (!groups.has(key)) groups.set(key, { name: item.name, filters: [] });
      groups.get(key).filters.push({ ...item, id: `${repository.id}:${item.id}`, repositoryId: repository.id, name: `${repository.name} · ${item.name}` });
    }
  }
  const filters = [...groups].map(([key, group]) => {
    // Keep common criteria at the top level so column status overrides still work.
    if (group.filters.length === 1) return group.filters[0];
    const filter = { ...group.filters[0], id: `filter-group:${key}`, name: group.name, repositoryIds: [...new Set(group.filters.map((item) => item.repositoryId))] };
    delete filter.repositoryId;
    return filter;
  });
  return [...DEFAULT_FILTERS, ...filters];
}

/** Reuse local label endpoints and controls while protecting GitLab-owned labels. */
function LocalTagManager({ tags, refresh, onError }) {
  const [draft, setDraft] = useState({ name: "", color: "#6699cc" });
  const [busy, setBusy] = useState(false);
  const save = async (event) => {
    event.preventDefault();
    if (busy || !draft.name.trim()) return;
    setBusy(true);
    try {
      await api(`/tags/${draft.id ? `${draft.id}/` : ""}`, { method: draft.id ? "PATCH" : "POST", body: JSON.stringify({ name: draft.name.trim(), color: draft.color }) });
      setDraft({ name: "", color: "#6699cc" });
      await refresh();
    } catch (error) { onError(error.message); }
    finally { setBusy(false); }
  };
  const remove = async (tag) => {
    if (busy || tag.is_gitlab || !(await confirmAction(`Eliminar a etiqueta “${tag.name}”? As associações e a sua vista serão removidas. As tarefas, reuniões e notas serão mantidas.`))) return;
    setBusy(true);
    try {
      await api(`/tags/${tag.id}/`, { method: "DELETE" });
      if (draft.id === tag.id) setDraft({ name: "", color: "#6699cc" });
      await refresh();
    } catch (error) { onError(error.message); }
    finally { setBusy(false); }
  };
  return <details className="local-tag-management"><summary>Gerir etiquetas locais</summary>
    <p>As etiquetas geridas pelo GitLab podem ser usadas nas tarefas locais, mas são editadas no GitLab.</p>
    <form className="local-tag-form" onSubmit={save}>
      <label>Nome da etiqueta<input required maxLength={80} disabled={busy} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })}/></label>
      <label>Cor<input type="color" disabled={busy} value={draft.color} onChange={(event) => setDraft({ ...draft, color: event.target.value })}/></label>
      <ActionButton type="submit" disabled={busy || !draft.name.trim()}>{draft.id ? "Guardar etiqueta" : "Criar etiqueta"}</ActionButton>
      {draft.id && <ActionButton type="button" className="secondary-action" disabled={busy} onClick={() => setDraft({ name: "", color: "#6699cc" })}>Cancelar edição</ActionButton>}
    </form>
    <div className="tag-management">{tags.filter((tag) => !tag.is_gitlab).map((tag) => <div className="tag-management-item" key={tag.id}>
      <ActionButton type="button" className="tag-pill" disabled={busy} onClick={() => setDraft({ id: tag.id, name: tag.name, color: tag.color || "#6699cc" })}>{tag.name}<span aria-hidden="true">✎</span><span className="sr-only">Editar etiqueta</span></ActionButton>
      <ActionButton type="button" className="text-button danger" aria-label={`Eliminar etiqueta ${tag.name}`} disabled={busy} onClick={() => remove(tag)}>Eliminar</ActionButton>
    </div>)}</div>
  </details>;
}

/** Edit both columns and quick filters using the same supported task criteria. */
function TaskViewSettings({ preferences, sections = [], tags = [], repository, refresh, onError }) {
  const current = preferences.value || {};
  const [draft, setDraft] = useState(null);
  const config = draft || { ...current, views: current.views || initialViews(sections), filters: current.filters || DEFAULT_FILTERS };
  useEffect(() => { setDraft(null); }, [preferences.value, preferences.repositoryId]);
  const change = (changes) => setDraft({ ...config, ...changes });
  const update = (key, id, changes) => change({ [key]: config[key].map((item) => item.id === id ? { ...item, ...changes } : item) });
  // Ordering is explicit and works equally for former special views and label columns.
  const move = (key, index, delta) => {
    const items = [...config[key]], target = index + delta;
    if (target < 0 || target >= items.length) return;
    [items[index], items[target]] = [items[target], items[index]]; change({ [key]: items });
  };
  return <section className="task-view-settings"><h3>Vistas e filtros de tarefas</h3>
    <label className="task-label-grouping"><input type="checkbox" className="task-selection" checked={preferences.groupByLabel} disabled={preferences.loading || preferences.savingGrouping || Boolean(preferences.loadError)} onChange={(event) => preferences.setGroupByLabel(event.target.checked)}/><span><strong>Agrupar por label</strong><small>Agrupar tarefas das origens selecionadas pela etiqueta atribuída. Os filtros de cada origem são mantidos.</small></span></label>
    {!repository ? <p role="status">Seleciona apenas uma origem para configurar: Locais ou um repositório.</p> : <>
    {repository.local && <LocalTagManager tags={tags} refresh={refresh} onError={onError}/>}
    {preferences.loading ? <p role="status">A carregar configurações…</p> : preferences.loadError ? <p role="alert">{preferences.loadError} <ActionButton type="button" onClick={preferences.retry}>Tentar novamente</ActionButton></p> : <>
      <label>Etiquetas predefinidas para novas tarefas<MultiSelect label="Etiquetas predefinidas para novas tarefas" options={tags} value={config.defaultTags || []} onChange={(defaultTags) => change({ defaultTags })}/></label>
      <label>Excluir etiquetas nesta origem<MultiSelect label="Etiquetas excluídas nesta origem" options={tags} value={config.excludedTags || []} onChange={(excludedTags) => change({ excludedTags })}/></label>
      {[["views", "Vistas / colunas"], ["filters", "Botões de filtro"]].map(([key, title]) => <details key={key}><summary>{title}</summary>
        {config[key].map((item, index) => <div className="task-view-rule" key={item.id}>
          <input aria-label={`Nome: ${item.name}`} value={item.name} maxLength={120} onChange={(event) => update(key, item.id, { name: event.target.value })}/>
          <div className="item-actions"><ActionButton type="button" disabled={!index} onClick={() => move(key, index, -1)} aria-label={`Subir ${item.name}`}>↑</ActionButton><ActionButton type="button" disabled={index === config[key].length - 1} onClick={() => move(key, index, 1)} aria-label={`Descer ${item.name}`}>↓</ActionButton><ActionButton type="button" onClick={() => change({ [key]: config[key].filter((entry) => entry.id !== item.id) })}>Remover vista</ActionButton></div>
          {key === "views" && <label>Tipo<Select value={item.kind || "label"} onChange={(event) => update(key, item.id, { kind: event.target.value })}><option value="label">Etiqueta</option><option value="status">Critérios</option><option value="unassigned">Sem etiqueta de vista</option></Select></label>}
          {key === "views" && item.kind === "label" && <label>Etiqueta<Select value={item.tag || ""} onChange={(event) => update(key, item.id, { tag: Number(event.target.value) })}><option value="">Selecionar…</option>{tags.map((tag) => <option key={tag.id} value={tag.id}>{tag.name}</option>)}</Select></label>}
          <label>Estado<Select value={item.status || "all"} onChange={(event) => update(key, item.id, { status: event.target.value })}><option value="all">Todos</option><option value="open">Por concluir</option><option value="done">Concluídas</option></Select></label>
          <label>Responsável<Select value={item.owner || "all"} onChange={(event) => update(key, item.id, { owner: event.target.value })}><option value="all">Todos</option><option value="self">Eu</option><option value="other">Outros</option><option value="unknown">Sem responsável</option></Select></label>
          <label>Incluir etiquetas<MultiSelect label={`Incluir tags em ${item.name}`} options={tags} value={item.include || []} onChange={(include) => update(key, item.id, { include })}/></label>
          <label>Excluir etiquetas<MultiSelect label={`Excluir tags em ${item.name}`} options={tags} value={item.exclude || []} onChange={(exclude) => update(key, item.id, { exclude })}/></label>
        </div>)}
        <ActionButton type="button" onClick={() => change({ [key]: [...config[key], { id: `custom-${crypto.randomUUID()}`, name: "Nova vista", kind: "status", status: "open", owner: "all" }] })}>Adicionar {key === "views" ? "vista" : "filtro"}</ActionButton>
      </details>)}
      <ActionButton type="button" disabled={!draft || preferences.saving || [...config.views, ...config.filters].some((item) => !item.name.trim() || (item.kind === "label" && !item.tag))} onClick={async () => { if (await preferences.save(config)) setDraft(null); }}>{preferences.saving && <span className="spinner"/>}Guardar vistas e filtros</ActionButton>
    </>}
    </>}
  </section>;
}

/** Configuration selection is independent of the visible task origins. */
export default function TaskConfiguration({ repositories = [], sections, tags, refresh, onError }) {
  const [origin, setOrigin] = useState(LOCAL_SOURCE_ID);
  const repository = origin === LOCAL_SOURCE_ID ? { id: LOCAL_SOURCE_ID, name: "Locais", local: true } : repositories.find((item) => item.id === Number(origin));
  const preferences = useTaskPreferences(onError, repository?.id ?? null);
  useEffect(() => { if (!repository) setOrigin(LOCAL_SOURCE_ID); }, [repository]);
  return <div className="task-origin-configuration">
    <label>Repositório a configurar<Select aria-label="Origem a configurar" value={origin} onChange={(event) => setOrigin(event.target.value)}>
      <option value={LOCAL_SOURCE_ID}>Locais</option>{repositories.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
    </Select></label>
    {repository && <p className="repository-scope-notice">Estas configurações aplicam-se apenas {repository.local ? "às tarefas locais" : "ao repositório selecionado"}: <strong>{repository.name}</strong>.</p>}
    <TaskViewSettings key={repository?.id ?? "none"} repository={repository} preferences={preferences} sections={sections} tags={repository?.available_tag_ids ? tags.filter((tag) => repository.available_tag_ids.includes(tag.id)) : tags} refresh={refresh} onError={onError}/>
  </div>;
}
