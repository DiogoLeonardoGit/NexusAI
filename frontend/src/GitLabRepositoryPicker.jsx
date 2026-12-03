import { useEffect, useState } from "react";
import { api } from "./api";
import Select from "./Select";

export const REPOSITORIES_CHANGED = "gitlab-repositories-changed";
export const LOCAL_SOURCE_ID = "local";

function validateRepositories(value) {
  if (!value || (!Array.isArray(value.repositories) && typeof value.enabled !== "boolean")) {
    throw new Error("Não foi possível carregar a lista de repositórios GitLab.");
  }
  const repositories = value.repositories || (value.project_path && value.base_url ? [{ id: value.id || 1, name: value.project_path, ...value }] : []);
  const selected_ids = value.selected_ids === undefined ? value.selected_repository_ids ?? null : value.selected_ids;
  if (selected_ids !== null && !Array.isArray(selected_ids)) throw new Error("Seleção de repositórios inválida.");
  return { repositories, selected_ids };
}

/** Broadcast acknowledged selection changes so every mounted view uses the same repositories. */
export function publishRepositories(value) {
  window.dispatchEvent(new CustomEvent(REPOSITORIES_CHANGED, { detail: validateRepositories(value) }));
}

export function useGitLabRepositories(onError) {
  const [data, setData] = useState({ repositories: [], selected_ids: null });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    api("/gitlab/", { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted) { setData(validateRepositories(value)); setError(""); }
    }).catch((failure) => { if (!controller.signal.aborted) setError(failure.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    const changed = (event) => { controller.abort(); setData(event.detail); setError(""); setLoading(false); };
    window.addEventListener(REPOSITORIES_CHANGED, changed);
    return () => { controller.abort(); window.removeEventListener(REPOSITORIES_CHANGED, changed); };
  }, []);
  const save = async (selected_ids) => {
    if (saving || loading) return;
    setSaving(true);
    try {
      const value = await api("/gitlab/repositories/", { method: "PATCH", body: JSON.stringify({ selected_ids }) });
      setData(validateRepositories(value)); setError(""); publishRepositories(value);
    } catch (failure) { setError(failure.message); onError?.(failure.message); }
    finally { setSaving(false); }
  };
  return { ...data, loading, saving, error, save };
}

export default function GitLabRepositoryPicker({ onError }) {
  const state = useGitLabRepositories(onError);
  const all = state.selected_ids === null;
  return <div className="gitlab-repository-picker"><label>Origem das tarefas
    <Select aria-label="Origem das tarefas visíveis" value={all ? "all" : state.selected_ids.length === 1 ? String(state.selected_ids[0]) : "multiple"} disabled={state.loading || state.saving}
      onChange={(event) => state.save(event.target.value === "all" ? null : [event.target.value === LOCAL_SOURCE_ID ? LOCAL_SOURCE_ID : Number(event.target.value)])}>
      <option value="all">Todos</option><option value={LOCAL_SOURCE_ID}>Locais</option>
      {state.selected_ids?.length !== 1 && !all && <option value="multiple" disabled>{state.selected_ids?.length ? "Várias origens (seleção anterior)" : "Nenhuma origem"}</option>}
      {state.repositories.map((repository) => <option key={repository.id} value={repository.id}>{repository.name}</option>)}
    </Select>
  </label>{state.error && <small role="alert">{state.error}</small>}</div>;
}
