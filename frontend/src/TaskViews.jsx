import ActionButton from "./ActionButton";
import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import MultiSelect from "./MultiSelect";
import Select from "./Select";
import GitLabRepositoryPicker from "./GitLabRepositoryPicker";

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
  if (view.status === "done" && task.status !== "done") return false;
  if (view.status === "open" && ["done", "cancelled"].includes(task.status)) return false;
  if (view.owner && view.owner !== "all" && task.owner !== view.owner) return false;
  if ((view.include || []).some((id) => !task.tags?.includes(id))) return false;
  if ((view.exclude || []).some((id) => task.tags?.includes(id))) return false;
  if (view.kind === "label" && !task.tags?.includes(view.tag)) return false;
  if (view.kind === "unassigned" && views.some((item) => item.kind === "label" && task.tags?.includes(item.tag))) return false;
  return true;
}

/** Share preferences across task lists and Settings without rewriting existing sections. */
export function useTaskPreferences(onError) {
  const [value, setValue] = useState(null), [loading, setLoading] = useState(true), [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true); setLoadError("");
    api("/settings/task_preferences/").then((item) => { if (active) setValue(item.value); })
      .catch((error) => { if (active && error.status !== 404) { setLoadError(error.message); onError(error.message); } })
      .finally(() => { if (active) setLoading(false); });
    const update = (event) => setValue(event.detail);
    window.addEventListener("task-preferences", update);
    return () => { active = false; window.removeEventListener("task-preferences", update); };
  }, [onError, revision]);
  // Only broadcast acknowledged writes so failed saves leave the last valid configuration intact.
  const save = async (next) => {
    if (pending.current || loading || loadError) return false;
    pending.current = true; setSaving(true);
    try {
      // Retire the former destination preference when settings are next saved.
      const settings = { ...next };
      delete settings.defaultView;
      await api("/settings/upsert/", { method: "POST", body: JSON.stringify({ key: "task_preferences", value: settings }) });
      setValue(settings); window.dispatchEvent(new CustomEvent("task-preferences", { detail: settings })); return true;
    } catch (error) { onError(error.message); return false; }
    finally { pending.current = false; setSaving(false); }
  };
  return { value, save, loading, saving, loadError, retry: () => setRevision((value) => value + 1) };
}

/** Edit both columns and quick filters using the same supported task criteria. */
export default function TaskViewSettings({ preferences, sections = [], tags = [], onError }) {
  const current = preferences.value || {};
  const [draft, setDraft] = useState(null);
  const config = draft || { ...current, views: current.views || initialViews(sections), filters: current.filters || DEFAULT_FILTERS };
  useEffect(() => { setDraft(null); }, [preferences.value]);
  const change = (changes) => setDraft({ ...config, ...changes });
  const update = (key, id, changes) => change({ [key]: config[key].map((item) => item.id === id ? { ...item, ...changes } : item) });
  // Ordering is explicit and works equally for former special views and label columns.
  const move = (key, index, delta) => {
    const items = [...config[key]], target = index + delta;
    if (target < 0 || target >= items.length) return;
    [items[index], items[target]] = [items[target], items[index]]; change({ [key]: items });
  };
  return <section className="task-view-settings"><h3>Vistas e filtros de tarefas</h3>
    <GitLabRepositoryPicker onError={onError}/>
    {preferences.loading ? <p role="status">A carregar configurações…</p> : preferences.loadError ? <p role="alert">{preferences.loadError} <ActionButton type="button" onClick={preferences.retry}>Tentar novamente</ActionButton></p> : <>
      <label>Etiquetas predefinidas para novas tarefas<MultiSelect label="Etiquetas predefinidas para novas tarefas" options={tags} value={config.defaultTags || []} onChange={(defaultTags) => change({ defaultTags })}/></label>
      <label>Excluir etiquetas globalmente<MultiSelect label="Tags excluídas globalmente" options={tags} value={config.excludedTags || []} onChange={(excludedTags) => change({ excludedTags })}/></label>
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
  </section>;
}
