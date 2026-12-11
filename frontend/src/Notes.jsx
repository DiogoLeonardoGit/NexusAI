import { formatDateTime } from "./dates";
import ActionButton from "./ActionButton";
import { confirmAction } from "./ConfirmationDialog";
import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import Select from "./Select";
import MarkdownEditor from "./MarkdownEditor";
import GitLabCommentBody from "./GitLabCommentBody";

const emptyNote = (meeting) => ({ title: "", body: "", session: meeting?.id ?? "", series: null, project: meeting?.project ?? "" });

// The preference belongs to this installation, just like the task tab order.
function readNoteOrder() {
  try {
    const value = JSON.parse(localStorage.getItem("noteOrder") || "[]");
    return Array.isArray(value) ? [...new Set(value.filter((id) => Number.isInteger(id) && id > 0))] : [];
  } catch (error) {
    console.error("Não foi possível ler a ordem das notas.", error);
    return [];
  }
}

// One catalogue for existing meeting notes and independent personal notes.
export default function Notes({ notes, sessions, projects, refresh, onError, onOpenSource, targetId, OrganizationMenu, onSaved, onDeleted, meeting: scopeMeeting = null }) {
  const [kind, setKind] = useState("personal"), [query, setQuery] = useState("");
  const [project, setProject] = useState("");
  const [scope, setScope] = useState("series");
  const seriesId = scopeMeeting?.series;
  useEffect(() => { if (!seriesId && scope === "global") setScope("series"); }, [seriesId, scope]);
  const [order, setOrder] = useState(readNoteOrder), [dropTarget, setDropTarget] = useState(null);
  const draggedNote = useRef(null);
  const [draft, setDraft] = useState(null), [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const locked = busy || uploading;
  const [deletingId, setDeletingId] = useState(null);
  const [highlight, setHighlight] = useState(targetId);
  const target = useRef(null);
  const scrolledTarget = useRef(null);
  useEffect(() => {
    if (!targetId) return;
    setKind("all"); setQuery(""); setProject(""); setHighlight(targetId);
  }, [targetId]);
  // A background refresh must not repeatedly move the reader back to a saved note.
  useEffect(() => {
    if (!highlight || !target.current || scrolledTarget.current === highlight) return;
    scrolledTarget.current = highlight;
    target.current.scrollIntoView?.({ behavior: "smooth", block: "center" });
  }, [highlight, notes]);
  const ranks = new Map(order.map((id, index) => [id, index]));
  const ordered = [...notes].sort((a, b) => (ranks.get(a.id) ?? order.length) - (ranks.get(b.id) ?? order.length));
  const visible = ordered.filter((note) => {
    const meeting = sessions.find((item) => item.id === note.session);
    const shared = seriesId && note.series === seriesId;
    const inScope = !scopeMeeting || (scope === "global" ? shared : scope === "occurrence" ? !note.series && note.session === scopeMeeting.id : shared || (!note.series && note.session === scopeMeeting.id));
    return inScope &&
      (Boolean(scopeMeeting) || kind === "all" || (kind === "meeting" ? Boolean(note.session || note.series) : !note.session && !note.series)) &&
      (Boolean(scopeMeeting) || !project || String(note.project ?? meeting?.project) === project) &&
      `${note.title} ${note.body}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  });
  // Reorder only visible slots: hidden notes keep their relative positions.
  const moveNote = (source, destination) => {
    if (locked || draft || source === destination) return;
    const ids = visible.map((note) => note.id);
    const from = ids.indexOf(source), to = ids.indexOf(destination);
    if (from < 0 || to < 0) return;
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    const visibleIds = new Set(ids);
    let index = 0;
    // A meeting supplies only its own notes; retain saved positions belonging to other meetings.
    const allIds = [...order, ...ordered.map((note) => note.id).filter((id) => !order.includes(id))];
    const next = allIds.map((id) => visibleIds.has(id) ? ids[index++] : id);
    try { localStorage.setItem("noteOrder", JSON.stringify(next)); setOrder(next); }
    catch (error) { onError(`Não foi possível guardar a ordem das notas: ${error.message}`); }
  };
  // Save through the existing notes API; meeting links remain optional.
  const save = async (event) => {
    event.preventDefault();
    if (locked || !draft?.body.trim()) return;
    setBusy(true);
    try {
      const saved = await api(`/notes/${draft.id ? `${draft.id}/` : ""}`, {
        method: draft.id ? "PATCH" : "POST",
        body: JSON.stringify({ title: draft.title.trim(), body: draft.body.trim(),
          session: draft.series ? null : draft.session ? Number(draft.session) : null, series: draft.series || null, project: draft.project ? Number(draft.project) : null }),
      });
      onSaved?.(saved);
      setDraft(null); setKind("all"); setQuery(""); setProject(""); setHighlight(saved.id);
      if (scopeMeeting && saved.series && scope === "occurrence") setScope("series");
      if (onSaved) Promise.resolve(refresh()).catch((error) => onError(error.message));
      else await refresh();
    } catch (error) { onError(error.message); }
    finally { setBusy(false); }
  };
  // Confirm permanent deletion through the existing API, then refresh all note views.
  const deleteNote = async (note) => {
    if (locked || !(await confirmAction(`Eliminar a nota “${note.title || (note.series ? "Nota global" : note.session ? "Nota de reunião" : "Nota pessoal") }”? ${note.series ? "A nota será removida de todas as reuniões da série. " : ""}Esta ação não pode ser anulada.`))) return;
    setBusy(true); setDeletingId(note.id);
    try {
      await api(`/notes/${note.id}/`, { method: "DELETE" });
      onDeleted?.(note.id);
      if (draft?.id === note.id) setDraft(null);
      if (highlight === note.id) { setHighlight(null); scrolledTarget.current = null; }
      if (onDeleted) Promise.resolve(refresh()).catch((error) => onError(error.message));
      else await refresh();
    } catch (error) { onError(error.message); }
    finally { setBusy(false); setDeletingId(null); }
  };
  // Creation and inline editing share the same optional associations.
  const associationSessions = scopeMeeting && !sessions.some((item) => item.id === scopeMeeting.id) ? [scopeMeeting, ...sessions] : sessions;
  const draftSeries = draft?.series || associationSessions.find((item) => item.id === Number(draft?.session))?.series || (draft?.session === scopeMeeting?.id ? seriesId : null);
  // Keep the chosen occurrence visible in the draft; shared notes are still saved with session=null.
  const draftMeetingId = draft?.session || (draft?.series && scopeMeeting?.series === draft.series ? scopeMeeting.id : null) || draft?.source_meeting_id ||
    (draft?.series ? associationSessions.find((item) => item.series === draft.series)?.id : null) || "";
  const associationFields = draft && <div className="notes-filters notes-associations">
        <label>Reunião<Select aria-label="Reunião da nota" disabled={locked || Boolean(draft.series)} value={draftMeetingId} onChange={(event) => setDraft({ ...draft, session: event.target.value, source_meeting_id: Number(event.target.value) || null, series: null })}>
          <option value="">{draft.series ? draft.series_title || "Série de reuniões" : "Sem reunião — nota pessoal"}</option>
          {draftMeetingId && !associationSessions.some((item) => item.id === Number(draftMeetingId)) && <option value={draftMeetingId}>Reunião da série</option>}
          {associationSessions.map((item) => <option key={item.id} value={item.id}>{item.title || "Reunião sem título"}</option>)}
        </Select></label>
        <label>Projeto<Select disabled={locked} value={draft.project || ""} onChange={(event) => setDraft({ ...draft, project: event.target.value })}><option value="">{!draft.series && draft.session ? "Da reunião" : "Sem projeto"}</option>{projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></label>
        {draftSeries && <label>Âmbito da nota<Select aria-label="Âmbito da nota" disabled={locked} value={draft.series ? "series" : "occurrence"} onChange={(event) => setDraft({ ...draft, source_meeting_id: Number(draftMeetingId) || null, session: draftMeetingId, series: event.target.value === "series" ? draftSeries : null })}><option value="occurrence">Apenas desta reunião</option><option value="series">Global — toda a série</option></Select></label>}
        {draft.series && <p className="note-series-notice">Esta nota é global à série. Editar ou eliminar afeta todas as reuniões da série.</p>}
      </div>;
  const editor = draft && !draft.id && <form className="card note-editor" onSubmit={save}>
      <h3>Nova nota</h3>
      <label>Título <small>(opcional)</small><input maxLength={240} disabled={locked} value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })}/></label>
      <div className="note-content-field"><span>Conteúdo</span><MarkdownEditor aria-label="Conteúdo da nota" required disabled={locked} value={draft.body} onChange={(event) => setDraft((current) => ({ ...current, body: event.target.value }))} onError={onError} onUploadingChange={setUploading} rows={6}/></div>
      {associationFields}
      <div className="form-actions"><ActionButton className="primary-action" disabled={locked || !draft.body.trim()}>{busy && deletingId === null ? "A guardar…" : "Guardar nota"}</ActionButton><ActionButton type="button" className="secondary-action" disabled={locked} onClick={() => setDraft(null)}>Cancelar</ActionButton></div>
    </form>;
  return <div className={`notes-workspace ${scopeMeeting ? "meeting-notes" : ""}`}>
    <div className="notes-toolbar">{scopeMeeting ? <nav className="section-tabs" aria-label="Notas da reunião">{[["global", "Apenas globais"], ["occurrence", "Apenas desta reunião"], ["series", "Globais + desta reunião"]].map(([value, label]) => <ActionButton type="button" key={value} disabled={locked || (value === "global" && !seriesId)} className={scope === value ? "active" : ""} aria-pressed={scope === value} onClick={() => setScope(value)}>{label}</ActionButton>)}</nav> : <nav className="section-tabs" aria-label="Origem das notas">{[["all", "Todas"], ["meeting", "De reuniões"], ["personal", "Pessoais"]].map(([value, label]) => <ActionButton type="button" key={value} disabled={locked} className={kind === value ? "active" : ""} aria-pressed={kind === value} onClick={() => setKind(value)}>{label}</ActionButton>)}</nav>}<ActionButton type="button" className="primary-action" disabled={locked} onClick={() => setDraft({ ...emptyNote(scopeMeeting), ...(scopeMeeting && scope === "global" && seriesId ? { series: seriesId } : {}) })}>Nova nota</ActionButton></div>
    <div className="notes-filters">
      <label>Pesquisar<input type="search" value={query} placeholder="Título ou conteúdo…" onChange={(event) => setQuery(event.target.value)}/></label>
      {!scopeMeeting && <label>Projeto<Select value={project} onChange={(event) => setProject(event.target.value)}><option value="">Todos</option>{projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></label>}
    </div>
    {draft && !draft.id && editor}
    <div className="card-list">{visible.map((note) => {
      const meeting = sessions.find((item) => item.id === note.session);
      const isEditing = draft?.id === note.id;
      // Keep the card layout during editing, with submission handled by the existing save flow.
      const Content = isEditing ? "form" : "div";
      return <article id={`note-${note.id}`} className={`card note-card ${dropTarget === note.id ? "note-drop-target" : ""} ${highlight === note.id ? "highlighted-segment" : ""}`} key={note.id} ref={highlight === note.id ? target : null}
        onDragOver={(event) => { if (draggedNote.current == null || locked || draft) return; event.preventDefault(); event.dataTransfer.dropEffect = "move"; setDropTarget(note.id); }}
        onDrop={(event) => { event.preventDefault(); moveNote(draggedNote.current, note.id); draggedNote.current = null; setDropTarget(null); }}>
        <Content className={isEditing ? "note-inline-editor" : "note-content"} onSubmit={isEditing ? save : undefined}>
        <div className="projects-heading"><ActionButton type="button" className="note-drag-handle" aria-label={`Ordenar nota ${note.title || "sem título"}`} title="Arrastar para ordenar; usar as setas para mover" disabled={locked || Boolean(draft)} draggable={!locked && !draft}
          onDragStart={(event) => { draggedNote.current = note.id; event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", String(note.id)); }}
          onDragEnd={() => { draggedNote.current = null; setDropTarget(null); }}
          onKeyDown={(event) => { const offset = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0; if (!offset) return; event.preventDefault(); const destination = visible[visible.findIndex((item) => item.id === note.id) + offset]; if (destination) moveNote(note.id, destination.id); }}>⠿</ActionButton>
          {isEditing ? <input className="note-title-input" aria-label="Título da nota" maxLength={240} disabled={locked} value={draft.title} placeholder={note.series ? "Nota global" : note.session ? "Nota de reunião" : "Nota pessoal"} onChange={(event) => setDraft({ ...draft, title: event.target.value })}/> : <h3>{note.title || (note.series ? "Nota global" : note.session ? "Nota de reunião" : "Nota pessoal")}</h3>}
          <div className="form-actions">{isEditing ? <><ActionButton type="submit" className="text-button" disabled={locked || !draft.body.trim()}>{busy ? "A guardar…" : "Concluir"}</ActionButton><ActionButton type="button" className="text-button secondary-text" disabled={locked} onClick={() => setDraft(null)}>Cancelar</ActionButton></> : <><ActionButton type="button" className="text-button" disabled={locked} onClick={() => setDraft({ ...note, title: note.title || "" })}>Editar</ActionButton><ActionButton type="button" className="text-button danger" disabled={locked} onClick={() => deleteNote(note)}>{deletingId === note.id ? "A eliminar…" : "Eliminar"}</ActionButton></>}</div></div>
        {isEditing ? <MarkdownEditor className="note-content-editor" aria-label="Conteúdo da nota" required disabled={locked} value={draft.body} onChange={(event) => setDraft((current) => ({ ...current, body: event.target.value }))} onError={onError} onUploadingChange={setUploading}/> : <GitLabCommentBody className="note-body note-markdown" localImagesOnly text={note.body}/>}
        {isEditing ? associationFields : <div className="note-meta"><small>{note.series ? `Global · ${note.series_title || "Série de reuniões"}` : note.session ? meeting?.title || "Nota de reunião" : "Nota pessoal"} · {formatDateTime(note.updated_at)}</small>
          {note.source_meeting_id && !scopeMeeting && <ActionButton type="button" className="text-button" onClick={() => onOpenSource({ kind: "note", object_id: note.id, meeting_id: note.source_meeting_id })}>Ver na reunião</ActionButton>}
          <OrganizationMenu item={note} sessions={note.series ? undefined : sessions} projects={projects} onSave={async (changes) => {
            try { const saved = await api(`/notes/${note.id}/`, { method: "PATCH", body: JSON.stringify(changes) }); onSaved?.(saved); if (onSaved) Promise.resolve(refresh()).catch((error) => onError(error.message)); else await refresh(); }
            catch (error) { onError(error.message); }
          }}/>
        </div>}
        </Content>
      </article>;
    })}</div>
    {!visible.length && <div className="empty">Não há notas para mostrar.</div>}
  </div>;
}
