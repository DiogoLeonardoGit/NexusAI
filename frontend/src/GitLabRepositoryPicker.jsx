import { useEffect, useState } from "react";
import { api } from "./api";
import MultiSelect from "./MultiSelect";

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
  const options = [{ id: LOCAL_SOURCE_ID, name: "Locais" }, ...state.repositories];
  return <div className="gitlab-repository-picker"><div className="gitlab-repository-field"><span>Origem das tarefas</span>
    <MultiSelect label="Origem das tarefas visíveis" options={options} value={all ? options.map((option) => option.id) : state.selected_ids}
      disabled={state.loading || state.saving} onChange={state.save} onSelectAll={() => state.save(null)}
      selectionSummary={all ? "Todos" : undefined} placeholder="Nenhuma origem" searchLabel="Pesquisar origens" noResultsMessage="Nenhuma origem encontrada."/>
  </div>{state.error && <small role="alert">{state.error}</small>}</div>;
}
