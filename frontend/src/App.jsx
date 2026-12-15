import { formatDate, formatDateTime } from "./dates";
import ActionButton from "./ActionButton";
import { confirmAction } from "./ConfirmationDialog";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { api, apiText } from "./api";
import AudioTrimEditor, { transcriptionNotice } from "./AudioTrimEditor";
import Select from "./Select";
import MultiSelect from "./MultiSelect";
import GitLabRepositoryPicker, { REPOSITORIES_CHANGED, publishRepositories, LOCAL_SOURCE_ID } from "./GitLabRepositoryPicker";
import DateTimePicker, { DatePicker } from "./DateTimePicker";
import Popup, { useOutsideDismiss } from "./Popup";
import GitLabSettings, { GitLabIcon, LocalToGitLabIcon } from "./GitLabSettings";
import Notes from "./Notes";
import OutlookCalendar, { UpcomingMeetings, OutlookEventInfo, OutlookNotifications, MeetingSeriesPicker } from "./OutlookCalendar";
import OutlookSettings from "./OutlookSettings";
import AIQuestionBar from "./AIQuestionBar";
import GitLabCommentBody from "./GitLabCommentBody";
import MarkdownBody from "./MarkdownBody";
import MarkdownEditor from "./MarkdownEditor";
import TaskViewSettings, { useTaskPreferences, initialViews, matchesView, DEFAULT_FILTERS, combinedTaskViews, combinedTaskFilters, groupTaskViewsByLabel } from "./TaskViews";
import nexusSymbol from "./assets/nexus-symbol.png";
import AISetupGuide, { useAIAvailability } from "./AISetupGuide";
import { moveTaskLabels } from "./taskLabels";
import { startActiveListening, startCapture } from "./capture";


/** Read the packaged application's version, including build-time metadata overrides. */
function AppVersion() {
  const [version, setVersion] = useState("");
  useEffect(() => {
    if (!window.notetaker?.config) return;
    let active = true;
    window.notetaker.config().then((config) => { if (active && typeof config.version === "string") setVersion(config.version); })
      .catch(() => { console.warn("Não foi possível consultar a versão da aplicação."); });
    return () => { active = false; };
  }, []);
  return version ? <small className="sidebar-version">Versão {version}</small> : null;
}

const VIEWS = ["Hoje", "Tarefas", "Projetos", "Reuniões", "Notas", "Pesquisa", "Definições", "Logs"];
const REMINDER_OPTIONS = [[0, "Na hora"], [5, "5 minutos antes"], [15, "15 minutos antes"], [30, "30 minutos antes"], [60, "1 hora antes"], [1440, "1 dia antes"], [2880, "2 dias antes"], [4320, "3 dias antes"], [7200, "5 dias antes"], [10080, "1 semana antes"]];
const REPEAT_OPTIONS = [[5, "5 minutos"], [10, "10 minutos"], [15, "15 minutos"], [30, "30 minutos"], [60, "1 hora"], [120, "2 horas"], [240, "4 horas"], [1440, "1 dia"], [10080, "1 semana"]];

/** Use the chosen advance interval as the initial repeat interval; zero means one delivery only. */
function ReminderRepeat({ value, onChange, defaultMinutes = 15, disabled }) {
  return <div className="reminder-repeat"><label className="reminder-repeat-toggle"><input type="checkbox" className="task-selection" checked={Number(value) > 0} disabled={disabled} onChange={(event) => onChange(event.target.checked ? Number(defaultMinutes) || 15 : 0)}/><span>Tornar o lembrete recorrente (ex: lembrete de 15 minutos antes emitirá alertas de 15 em 15 minutos)</span></label>
    {Number(value) > 0 && <label>Repetir a cada<Select aria-label="Intervalo de repetição do lembrete" disabled={disabled} value={value} onChange={(event) => onChange(Number(event.target.value))}>{!REPEAT_OPTIONS.some(([minutes]) => minutes === Number(value)) && <option value={value}>{value} minutos</option>}{REPEAT_OPTIONS.map(([minutes, label]) => <option key={minutes} value={minutes}>{label}</option>)}</Select></label>}
  </div>;
}

// GitLab uses working days: a month is four weeks, a week five eight-hour days.
const GITLAB_TIME_UNITS = [["mo", 576000], ["w", 144000], ["d", 28800], ["h", 3600], ["m", 60]];

// Preserve seconds in imported totals while displaying larger GitLab units.
function formatTrackedTime(seconds = 0) {
  let remaining = Math.max(0, Math.floor(Number(seconds) || 0));
  const parts = [];
  for (const [unit, size] of [...GITLAB_TIME_UNITS, ["s", 1]]) {
    const amount = Math.floor(remaining / size);
    if (amount) parts.push(`${amount}${unit}`);
    remaining %= size;
  }
  return parts.join(" ") || "0m";
}

// Consume the entire duration, rejecting stray text and totals below minute precision.
function parseGitLabDuration(value) {
  const input = value.trim();
  if (!input || input.length > 256) return null;
  const units = Object.fromEntries(GITLAB_TIME_UNITS);
  let end = 0, seconds = 0;
  for (const match of input.matchAll(/(\d+(?:[.,]\d+)?)\s*(mo|w|d|h|m)/g)) {
    if (input.slice(end, match.index).trim()) return null;
    seconds += Number(match[1].replace(",", ".")) * units[match[2]];
    end = match.index + match[0].length;
  }
  const rounded = Math.round(seconds / 60) * 60;
  return !input.slice(end).trim() && Number.isSafeInteger(rounded) && rounded >= 60 && rounded <= 2147483647 && Math.abs(seconds - rounded) < 0.000001 ? rounded : null;
}

// Explicit date orders override the default; missing deadlines always stay last.
function compareTasks(left, right, order = "default") {
  if (order === "created-asc" || order === "created-desc") {
    const direction = order === "created-asc" ? 1 : -1;
    return direction * (new Date(left.created_at) - new Date(right.created_at)) || right.id - left.id;
  }
  if (left.due_at && !right.due_at) return -1;
  if (!left.due_at && right.due_at) return 1;
  if (left.due_at && right.due_at) {
    const difference = new Date(left.due_at) - new Date(right.due_at);
    if (difference) return order === "due-desc" ? -difference : difference;
  }
  return new Date(right.created_at) - new Date(left.created_at) || right.id - left.id;
}

function Spinner() { return <span className="spinner" aria-hidden="true" />; }

// Assignee conflicts contain identities; show their names instead of raw objects.
function formatTaskConflict(field, value) {
  return field === "assignees" ? (value || []).map((person) => person.name || `#${person.id}`).join(", ") || "Sem responsável" : String(value);
}

// Free-text owners stay local; GitLab choices carry a stable member ID.
function TaskOwnerPicker({ value, onChange, members, disabled, gitlabLinked = false, label = "Responsável da tarefa" }) {
  const selected = gitlabLinked && value.owner === "self" ? "self" : value.gitlab_assignee_id ? `gitlab:${value.gitlab_assignee_id}` : value.owner;
  const people = members.filter((person) => !person.is_self);
  return <label className="task-owner-picker">Responsável<Select aria-label={label} value={selected} disabled={disabled} onChange={(event) => {
    const choice = event.target.value;
    const person = choice.startsWith("gitlab:") ? people.find((item) => item.id === Number(choice.slice(7))) : null;
    onChange(person ? { owner: "other", owner_name: person.name, gitlab_assignee_id: person.id }
      : { owner: choice, owner_name: "", gitlab_assignee_id: null });
  }}><option value="self">Eu</option>{!gitlabLinked && <option value="other">Outro interveniente — escrever nome</option>}<option value="unknown" disabled={gitlabLinked}>Sem responsável</option>
    {selected.startsWith("gitlab:") && !people.some((item) => item.id === value.gitlab_assignee_id) && <option value={selected}>{value.owner_name || `#${value.gitlab_assignee_id}`} (GitLab)</option>}
    {people.map((person) => <option key={person.id} value={`gitlab:${person.id}`}>{person.name} (@{person.username})</option>)}
  </Select>{!gitlabLinked && value.owner === "other" && !value.gitlab_assignee_id && <input aria-label="Nome do responsável" disabled={disabled} maxLength={120} value={value.owner_name} onChange={(event) => onChange({ ...value, owner_name: event.target.value })} placeholder="Nome do responsável" required/>}</label>;
}


function formatTranscriptTime(milliseconds) {
  const seconds = Math.max(0, Math.floor((milliseconds || 0) / 1000));
  return [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60]
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
}

function formatElapsedTime(startedAt) {
  if (!startedAt) return "";
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(startedAt).getTime()) / 1000));
  return [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60]
    .map((value) => String(value).padStart(2, "0"))
    .join(":");
}

function localDateValue(date = new Date()) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 10);
}

function formatCalendarDate(value) {
  return formatDate(value);
}

// Use the user's calendar day, not a UTC date, to classify deadlines.
function deadlineGroup(task, now = new Date()) {
  if (!task.due_at) return "Sem prazo";
  const due = new Date(task.due_at), today = localDateValue(now);
  if (due < now) return "Atrasadas";
  if (localDateValue(due) === today) return "Hoje";
  const limit = new Date(now); limit.setDate(limit.getDate() + 7);
  return localDateValue(due) <= localDateValue(limit) ? "Próximos sete dias" : "Mais tarde";
}

function matchesOrganization(item, project, tag, sessions, meetingProjectOnly = false) {
  const meeting = sessions.find((session) => session.id === item.session);
  const projectId = item.series ? item.project : meetingProjectOnly ? meeting?.project : item.project ?? meeting?.project;
  return (!project || String(projectId) === String(project)) &&
    (!tag || item.tags?.includes(Number(tag)));
}

function OrganizationFields({ item, projects, tags, onSave, showTags = false, sessions, allowProject = true }) {
  const [saving, setSaving] = useState(false);
  const save = async (changes) => {
    if (saving) return;
    setSaving(true);
    try { await onSave(changes); } finally { setSaving(false); }
  };
  return <div className="organization-fields">
    {allowProject && <label>Projeto<Select disabled={saving} value={item.project || ""} onChange={(event) => save({ project: event.target.value ? Number(event.target.value) : null })}>
      <option value="">Sem projeto</option>{projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
    </Select></label>}
    {showTags && <div className="organization-label-field"><span>Etiquetas</span><MultiSelect options={tags} value={item.tags || []} disabled={saving} onChange={(value) => save({ tags: value })}/></div>}
    {sessions && <label>Reunião<Select aria-label="Reunião associada" disabled={saving} value={item.session || ""} onChange={(event) => save({ session: event.target.value ? Number(event.target.value) : null })}>
      <option value="">Sem reunião</option>{sessions.map((session) => <option key={session.id} value={session.id}>{session.title || "Reunião sem título"}</option>)}
    </Select></label>}
  </div>;
}

// Assignment controls sit beside actions, keeping the reading flow clear.
function OrganizationMenu(props) {
  const meeting = props.sessions?.find((item) => item.id === props.item.session);
  const project = props.projects.find((item) => item.id === (props.allowProject === false ? meeting?.project : props.item.project));
  const labels = props.showTags ? props.tags.filter((item) => props.item.tags?.includes(item.id)) : [];
  const heading = props.allowProject === false ? "Reunião e etiquetas" : props.showTags ? "Projeto e etiquetas" : "Projeto";
  return <Popup className="organization-menu"><summary aria-label={`Organizar ${heading.toLocaleLowerCase()}`} title={[project?.name, ...labels.map((item) => item.name)].filter(Boolean).join(" · ") || heading}>Organizar</summary>
    <div className="organization-panel"><h4>{heading}</h4><OrganizationFields {...props}/></div>
  </Popup>;
}

// References reveal their evidence and source links on hover, focus or click.
function ReferenceInfo({ children, label = "Referências" }) {
  const [open, setOpen] = useState(false);
  const id = useId(), root = useRef(null);
  useOutsideDismiss(root, open, () => setOpen(false));
  return <span ref={root} className="reference-info" onMouseEnter={() => setOpen(true)} onMouseLeave={(event) => { if (!event.currentTarget.contains(document.activeElement)) setOpen(false); }}
    onFocus={() => setOpen(true)} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setOpen(false); } }}>
    <ActionButton type="button" className="info-button" aria-label={label} aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(true)}>ⓘ</ActionButton>
    {open && <span id={id} className="reference-panel" role="region" aria-label={label}>{children}</span>}
  </span>;
}

function Projects({ projects, tags, sessions, tasks, notes, summaries, refresh, onError, onOpen, onProjectSaved, onTagSaved, onTagDeleted, taskProps, target }) {
  const [selected, setSelected] = useState(target?.id ?? null), [name, setName] = useState(""), [description, setDescription] = useState(""), [tagName, setTagName] = useState("");
  const [editingProject, setEditingProject] = useState(null), [editingTag, setEditingTag] = useState(null);
  const [busy, setBusy] = useState(""), [formError, setFormError] = useState({}), [success, setSuccess] = useState("");
  const [form, setForm] = useState(null);
  const project = projects.find((item) => item.id === selected);
  // Navigation from a meeting can select another project while this view stays mounted.
  useEffect(() => { if (target) { setSelected(target.id); setForm(null); } }, [target]);
  // Keep returned records visible even if an unrelated dashboard refresh fails.
  const save = async (kind, body, id = null) => {
    if (busy) return null;
    setBusy(kind); setFormError({}); setSuccess("");
    try {
      const item = await api(`/${kind}/${id ? `${id}/` : ""}`, { method: id ? "PATCH" : "POST", body: JSON.stringify(body) });
      if (kind === "projects") onProjectSaved(item); else onTagSaved(item);
      setSuccess(id ? "Alterações guardadas." : kind === "projects" ? "Projeto criado." : "Etiqueta criada.");
      refresh([kind]).catch((error) => onError(error.message));
      return item;
    } catch (error) { setFormError({ [kind]: error.message }); return null; }
    finally { setBusy(""); }
  };
  const projectSessions = sessions.filter((item) => item.project === project?.id);
  const projectTasks = tasks.filter((item) => matchesOrganization(item, project?.id, "", sessions, true));
  const projectNotes = notes.filter((item) => matchesOrganization(item, project?.id, "", sessions));
  // Associated records live inside their meeting; standalone records remain directly navigable.
  const standaloneNotes = projectNotes.filter((note) => !projectSessions.some((meeting) => meeting.id === note.session));
  const projectSubmit = async (event) => {
    event.preventDefault();
    const item = await save("projects", { name: (editingProject ? editingProject.name : name).trim(), description: editingProject ? editingProject.description : description }, editingProject?.id);
    if (item) { setSelected(item.id); setName(""); setDescription(""); setEditingProject(null); setForm(null); }
  };
  const tagSubmit = async (event) => {
    event.preventDefault();
    const item = await save("tags", { name: (editingTag ? editingTag.name : tagName).trim() }, editingTag?.id);
    if (item) { setTagName(""); setEditingTag(null); setForm(null); }
  };
  // Removing a local label also removes its view, never its associated contents.
  const deleteTag = async (tag) => {
    if (busy || tag.is_gitlab || !(await confirmAction(`Eliminar a etiqueta “${tag.name}”? As associações e a sua vista de tarefas serão removidas. As tarefas, reuniões e notas serão mantidas.`))) return;
    setBusy("delete-tag"); setFormError({}); setSuccess("");
    try {
      await api(`/tags/${tag.id}/`, { method: "DELETE" });
      if (editingTag?.id === tag.id) setEditingTag(null);
      onTagDeleted?.(tag.id);
      setSuccess("Etiqueta eliminada.");
      refresh(["tags", "task-sections", "tasks", "sessions", "notes"]).catch((error) => onError(error.message));
    } catch (error) { setFormError({ tags: error.message }); }
    finally { setBusy(""); }
  };
  return <div className="projects-workspace">
    {project && <ActionButton type="button" className="back" onClick={() => { setSelected(null); setForm(null); }}>← Todos os projetos</ActionButton>}
    {!project && <div className="projects-heading"><div><h2>Os teus projetos</h2><p>Reuniões, notas e tarefas organizadas por projeto.</p></div><div className="form-actions"><ActionButton type="button" className="primary-action" disabled={Boolean(busy)} onClick={() => { setEditingProject(null); setForm(form === "project" ? null : "project"); }}>Novo projeto</ActionButton><ActionButton type="button" className="secondary-action" disabled={Boolean(busy)} onClick={() => { setEditingTag(null); setForm(form === "tags" ? null : "tags"); }}>Gerir etiquetas</ActionButton></div></div>}
    {success && <p className="project-success" role="status">{success}</p>}
    {form && <div className="organization-forms">
      {form === "project" && <form className="organization-form" onSubmit={projectSubmit}>
        <h3>{editingProject ? "Editar projeto" : "Novo projeto"}</h3>
        <label>Nome<input required maxLength={120} disabled={Boolean(busy)} value={editingProject ? editingProject.name : name} onChange={(event) => editingProject ? setEditingProject({ ...editingProject, name: event.target.value }) : setName(event.target.value)} placeholder="Ex.: Cliente, produto ou iniciativa"/></label>
        <label>Descrição <small>(opcional)</small><textarea disabled={Boolean(busy)} value={editingProject ? editingProject.description : description} onChange={(event) => editingProject ? setEditingProject({ ...editingProject, description: event.target.value }) : setDescription(event.target.value)} placeholder="O que está a ser desenvolvido?" rows={2}/></label>
        {formError.projects && <p className="field-error" role="alert">{formError.projects}</p>}
        <div className="form-actions"><ActionButton className="primary-action" type="submit" disabled={Boolean(busy) || !(editingProject ? editingProject.name : name).trim()}>{busy === "projects" && <Spinner/>}{editingProject ? "Guardar projeto" : "Criar projeto"}</ActionButton><ActionButton className="secondary-action" type="button" onClick={() => { setEditingProject(null); setForm(null); }}>Cancelar</ActionButton></div>
      </form>}
      {form === "tags" && <div className="organization-form">
        <form onSubmit={tagSubmit}><h3>{editingTag ? "Editar etiqueta" : "Etiquetas"}</h3><p className="muted">Usa etiquetas para ligar assuntos entre projetos.</p>
          <label>Nome<input required maxLength={80} disabled={Boolean(busy)} value={editingTag ? editingTag.name : tagName} onChange={(event) => editingTag ? setEditingTag({ ...editingTag, name: event.target.value }) : setTagName(event.target.value)} placeholder="Ex.: Planeamento"/></label>
          {formError.tags && <p className="field-error" role="alert">{formError.tags}</p>}
          <div className="form-actions"><ActionButton className="primary-action" type="submit" disabled={Boolean(busy) || !(editingTag ? editingTag.name : tagName).trim()}>{busy === "tags" && <Spinner/>}{editingTag ? "Guardar etiqueta" : "Criar etiqueta"}</ActionButton><ActionButton className="secondary-action" type="button" onClick={() => { setEditingTag(null); setForm(null); }}>Cancelar</ActionButton></div>
        </form>
        <div className="tag-management">{tags.map((tag) => <div className="tag-management-item" key={tag.id}><ActionButton type="button" className="tag-pill" disabled={Boolean(busy)} onClick={() => { setEditingTag({ ...tag }); setFormError({}); }}>{tag.name}<span aria-hidden="true">✎</span><span className="sr-only">Editar etiqueta</span></ActionButton><ActionButton type="button" className="text-button danger" aria-label={`Eliminar etiqueta ${tag.name}`} disabled={Boolean(busy) || tag.is_gitlab} title={tag.is_gitlab ? "Etiqueta gerida no GitLab" : "Eliminar etiqueta local"} onClick={() => deleteTag(tag)}>Eliminar</ActionButton></div>)}</div>
      </div>}
    </div>}
    {!project && (projects.length ? <div className="project-grid">{projects.map((item) => <ActionButton type="button" className={`project-tile ${selected === item.id ? "selected" : ""}`} aria-pressed={selected === item.id} key={item.id} onClick={() => setSelected(item.id)}><strong>{item.name}</strong><p>{item.description || "Sem descrição"}</p><small>{sessions.filter((session) => session.project === item.id).length} reuniões · {tasks.filter((task) => matchesOrganization(task, item.id, "", sessions, true)).length} tarefas</small></ActionButton>)}</div> : <div className="project-empty"><strong>A tua próxima reunião pode ter um lugar.</strong><p>Usa “Novo projeto” para começar e associa-lhe reuniões.</p></div>)}
    {project && <section className="project-detail">
      <div className="projects-heading"><div className="project-heading-content"><div className="project-title-row"><h2>{project.name}</h2><ActionButton type="button" className="secondary-action project-edit-button" disabled={Boolean(busy)} onClick={() => { setEditingProject({ ...project }); setFormError({}); setForm("project"); }}>Editar projeto</ActionButton></div><p>{project.description}</p><small>{projectSessions.length} reuniões · {projectTasks.length} tarefas · {projectNotes.length} notas</small></div></div>
      <h3>Reuniões e decisões</h3>
      <div className="card-list">{projectSessions.length ? projectSessions.map((meeting) => <details className="project-meeting-group" key={meeting.id}>
        <summary className="card project-meeting"><strong>{meeting.title || "Reunião sem título"}</strong><small>{formatDate(meeting.started_at)}</small><ActionButton type="button" className="text-button project-open-meeting" onClick={(event) => { event.preventDefault(); event.stopPropagation(); onOpen({ kind: "session", object_id: meeting.id, meeting_id: meeting.id }); }}>Abrir reunião →</ActionButton></summary>
        <div className="project-meeting-content">
          {summaries.filter((summary) => summary.kind === "meeting" && summary.session === meeting.id).map((summary) => <div key={summary.id} role="link" tabIndex={0} className="project-summary-link"
            onClick={() => onOpen({ kind: "summary", object_id: summary.id, meeting_id: meeting.id })}
            onKeyDown={(event) => { if (event.key === "Enter" && event.target === event.currentTarget) onOpen({ kind: "summary", object_id: summary.id, meeting_id: meeting.id }); }}>
            <SummaryCard summary={summary} title="Resumo" onOpenTask={onOpen}/></div>)}
          <h4>Notas</h4><div className="card-list">{notes.filter((note) => note.session === meeting.id).map((note) => <ActionButton type="button" className="card project-content-link" key={note.id} onClick={() => onOpen({ kind: "note", object_id: note.id, meeting_id: meeting.id })}><strong>{note.title || "Nota pessoal"}</strong><p>{note.body}</p></ActionButton>)}</div>
          <h4>Tarefas</h4><TaskList {...taskProps} tasks={projectTasks.filter((task) => task.session === meeting.id || (meeting.series && task.series === meeting.series))} defaultSession={meeting.id} meetingContext={meeting} initialFilter="all"/>
        </div>
      </details>) : <p className="empty">Associa uma reunião a este projeto para consultar as suas decisões aqui.</p>}</div>
      {standaloneNotes.length > 0 && <><h3>Notas sem reunião neste projeto</h3><div className="card-list">{standaloneNotes.map((note) => <ActionButton type="button" className="card project-content-link" key={note.id} onClick={() => onOpen({ kind: "note", object_id: note.id, meeting_id: note.session })}><strong>{note.title || "Nota pessoal"}</strong><p>{note.body}</p></ActionButton>)}</div></>}
    </section>}
  </div>;
}

function TaskCreateButton({ open, onClick, formId = "new-task-form" }) {
  return <ActionButton type="button" className="add-task-button" aria-label="Adicionar tarefa" title={open ? "Fechar formulário" : "Adicionar tarefa"} aria-expanded={open} aria-controls={formId} onClick={onClick}><span aria-hidden="true">+</span></ActionButton>;
}

// Recover a usable preference if a previous local order is missing or malformed.
function readTaskSectionOrder() {
  try {
    const value = JSON.parse(localStorage.getItem("taskSectionOrder") || "[]");
    return Array.isArray(value) ? [...new Set(value.filter((id) => Number.isInteger(id) && id > 0))] : [];
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
}

// Keep the task detail panel usable while respecting the current window width.
function clampTaskDetailWidth(width) {
  const maximum = Math.max(240, Math.min(1200, window.innerWidth - 24));
  const minimum = Math.min(360, maximum);
  return Math.max(minimum, Math.min(maximum, Math.round(Number.isFinite(width) ? width : 720)));
}

// Measure rendered lines so wrapping also counts towards the ten-line preview.
function TaskDescription({ text, taskId, onChecklistChange, checklistDisabled = false, saving = false }) {
  const paragraph = useRef(null);
  const id = useId();
  const [expanded, setExpanded] = useState(false), [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    setExpanded(false);
  }, [taskId, taskId ? null : text]);
  useLayoutEffect(() => {
    const node = paragraph.current;
    const measure = () => {
      const lineHeight = parseFloat(window.getComputedStyle(node).lineHeight);
      setOverflows(node.scrollHeight > lineHeight * 10 + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    // Image loading can grow the content while the collapsed viewport stays fixed.
    observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, [text]);
  return <div className="task-description-preview">
    <div ref={paragraph} id={id} className={`task-description ${expanded ? "" : "is-clamped"}`}><div className="task-description-content">
      {taskId ? <GitLabCommentBody taskId={taskId} text={text} className="gitlab-description-body" onChecklistChange={onChecklistChange} checklistDisabled={checklistDisabled}/> : <MarkdownBody text={text} onChecklistChange={onChecklistChange} checklistDisabled={checklistDisabled}/>}
    </div></div>
    {overflows && <ActionButton type="button" className="text-button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded((value) => !value)}>{expanded ? "Ver menos" : "Ver mais"}</ActionButton>}
    {saving && <small className="checklist-save-status" role="status">A guardar checklist…</small>}
  </div>;
}

// Comments are sent only by this form; drafts remain available after failures.
function GitLabTaskComment({ task, gitlabStatus, onError, disabled, defaultOpen = false }) {
  const [body, setBody] = useState(""), [sending, setSending] = useState(false), [result, setResult] = useState("");
  const [attachments, setAttachments] = useState([]), [draggingFiles, setDraggingFiles] = useState(false);
  const [open, setOpen] = useState(defaultOpen), [comments, setComments] = useState([]);
  const [loadingComments, setLoadingComments] = useState(false), [commentsError, setCommentsError] = useState("");
  const [commentsRevision, setCommentsRevision] = useState(0);
  const fileInput = useRef(null), attachmentSequence = useRef(0);
  const submitting = useRef(false);
  const readReason = task.gitlab.detached ? "Repositório desvinculado. Os dados guardados continuam disponíveis nesta aplicação."
    : !task.gitlab.active || task.gitlab.hidden ? "Esta tarefa não está disponível para comentários."
    : !gitlabStatus?.enabled || !gitlabStatus.has_token ? "Ativa a sincronização e configura o token GitLab." : "";
  const reason = readReason || ((task.gitlab.read_only ?? gitlabStatus.read_only) ? "Ativa a escrita nas definições GitLab para comentar." : "");
  // Fetch only while expanded; discard outdated responses after closing or changing tasks.
  useEffect(() => {
    if (!open || readReason) return;
    const controller = new AbortController();
    setLoadingComments(true); setCommentsError(""); setComments([]);
    api(`/tasks/${task.id}/comments/`, { signal: controller.signal }).then((items) => {
      if (!Array.isArray(items)) throw new Error("Resposta de comentários inválida.");
      if (!controller.signal.aborted) setComments(items);
    }).catch((error) => {
      if (!controller.signal.aborted) setCommentsError(error.message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoadingComments(false);
    });
    return () => controller.abort();
  }, [open, readReason, task.id, commentsRevision]);
  const blocked = sending || disabled || Boolean(reason);
  const isFileDrag = (event) => Array.from(event.dataTransfer?.types || []).includes("Files");
  // Selecting files only changes the draft; remote uploads begin on Enviar.
  const addFiles = (files) => {
    if (submitting.current || disabled || reason) return;
    const additions = Array.from(files).map((file) => ({ id: ++attachmentSequence.current, file, markdown: null }));
    setAttachments((current) => [...current, ...additions]); setResult("");
  };
  // Clipboard images share the attachment draft; plain-text paste stays native.
  const pasteImages = (event) => {
    if (blocked || submitting.current) return;
    const images = Array.from(event.clipboardData?.items || [])
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile()).filter(Boolean);
    if (!images.length) return;
    event.preventDefault();
    addFiles(images);
  };
  const submit = async (event) => {
    event.preventDefault();
    if (submitting.current || disabled || reason || (!body.trim() && !attachments.length)) return;
    submitting.current = true; setSending(true); setDraggingFiles(false); setResult("");
    try {
      const links = [];
      for (const attachment of attachments) {
        let markdown = attachment.markdown;
        if (!markdown) {
          setResult(`A enviar ${attachment.file.name}…`);
          const form = new FormData(); form.append("file", attachment.file);
          const uploaded = await api(`/tasks/${task.id}/comment-uploads/`, { method: "POST", body: form });
          if (typeof uploaded?.markdown !== "string" || !uploaded.markdown.trim()) throw new Error("O GitLab não confirmou o link do ficheiro. Verifica o upload antes de tentar novamente.");
          markdown = uploaded.markdown;
          // Keep acknowledged links if a later upload or the comment fails.
          setAttachments((current) => current.map((item) => item.id === attachment.id ? { ...item, markdown } : item));
        }
        links.push(markdown);
      }
      const comment = [body.trim(), ...links].filter(Boolean).join("\n\n");
      if (comment.length > 100000) throw new Error("O comentário com os anexos excede 100000 caracteres. Reduz o texto ou o número de anexos.");
      setResult("A enviar comentário…");
      await api(`/tasks/${task.id}/comments/`, { method: "POST", body: JSON.stringify({ body: comment }) });
      setBody(""); setAttachments([]); setResult("Comentário enviado para o GitLab.");
      setCommentsRevision((value) => value + 1);
    } catch (error) { setResult(error.message); onError(error.message); }
    finally { submitting.current = false; setSending(false); }
  };
  return <details className="task-comment" open={open} onToggle={(event) => {
    if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
  }}><summary>Comentar no GitLab</summary>
    {open && <section className="gitlab-comment-history" aria-label="Comentários no GitLab" aria-busy={!readReason && loadingComments}>
      {readReason ? <p className="muted">{readReason}</p> : loadingComments ? <p role="status"><Spinner/> A carregar comentários…</p>
        : commentsError ? <div role="alert"><p>{commentsError}</p><ActionButton type="button" className="text-button" onClick={() => setCommentsRevision((value) => value + 1)}>Tentar novamente</ActionButton></div>
          : comments.length ? <ol>{comments.map((comment) => <li key={comment.id}>
            <div className="gitlab-comment-heading"><strong>{comment.author?.name || comment.author?.username || "Utilizador GitLab"}</strong>
              {comment.author?.username && <span>@{comment.author.username}</span>}
              {comment.created_at && <time dateTime={comment.created_at}>{formatDateTime(comment.created_at)}</time>}
            </div><GitLabCommentBody taskId={task.id} text={comment.body}/>
          </li>)}</ol> : <p className="muted">Ainda não existem comentários no GitLab.</p>}
    </section>}
    <form onSubmit={submit}>
      <div className={`comment-dropzone ${draggingFiles ? "is-dragging" : ""}`} onDragEnter={(event) => {
        if (!isFileDrag(event)) return;
        event.preventDefault(); event.stopPropagation(); if (!blocked) setDraggingFiles(true);
      }} onDragOver={(event) => {
        if (!isFileDrag(event)) return;
        event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = blocked ? "none" : "copy";
      }} onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setDraggingFiles(false);
      }} onDrop={(event) => {
        if (!isFileDrag(event) && !event.dataTransfer?.files?.length) return;
        event.preventDefault(); event.stopPropagation(); setDraggingFiles(false); addFiles(event.dataTransfer.files);
      }}>
        <MarkdownEditor aria-label={`Comentário para o GitLab: ${task.title}`} placeholder="Escreve um comentário, cola imagens (Ctrl+V) ou arrasta ficheiros para aqui…" rows={3} maxLength={100000} value={body} disabled={blocked} onPaste={pasteImages} onChange={(event) => { setBody(event.target.value); setResult(""); }}/>
        <div className="comment-attachment-controls"><small>{draggingFiles ? "Larga os ficheiros para anexar" : "Cola imagens na caixa de comentário (Ctrl+V), arrasta ficheiros ou seleciona-os. Serão enviados ao carregar em Enviar."}</small><ActionButton type="button" className="text-button" disabled={blocked} onClick={() => fileInput.current?.click()}>Anexar ficheiros</ActionButton></div>
        <input ref={fileInput} type="file" multiple hidden disabled={blocked} aria-label="Ficheiros para o comentário GitLab" onChange={(event) => { addFiles(event.target.files); event.target.value = ""; }}/>
        {attachments.length > 0 && <ul className="comment-attachments" aria-label="Anexos do comentário">{attachments.map((attachment) => <li key={attachment.id}><span>{attachment.file.name}<small>{attachment.markdown ? "Upload confirmado" : "Por enviar"}</small></span><ActionButton type="button" className="text-button" aria-label={`Remover anexo ${attachment.file.name}`} disabled={blocked} onClick={() => { setAttachments((current) => current.filter((item) => item.id !== attachment.id)); setResult(""); }}>Remover</ActionButton></li>)}</ul>}
      </div>
      {reason && <small>{reason}</small>}
      <ActionButton type="submit" className="primary-action" disabled={blocked || (!body.trim() && !attachments.length)}>{sending && <Spinner/>}{sending ? "A enviar…" : "Enviar"}</ActionButton>
      {result && <small role="status">{result}</small>}
    </form>
  </details>;
}

// Keep a meeting anchor visible while a task belongs to the whole recurring series.
function TaskMeetingFields({ session, series, seriesTitle, sessions, disabled, locked = false, onChange }) {
  const meeting = sessions.find((item) => item.id === Number(session));
  const seriesId = series || meeting?.series;
  return <>
    <label className="new-task-meeting">Reunião<Select aria-label="Reunião da tarefa" disabled={disabled || locked || Boolean(series)} value={session || ""} onChange={(event) => onChange({ anchor: Number(event.target.value) || null, series: null })}>
      <option value="">{series ? seriesTitle || "Série recorrente" : "Sem reunião"}</option>{session && !meeting && <option value={session}>{seriesTitle || "Reunião da série"}</option>}{sessions.map((item) => <option key={item.id} value={item.id}>{item.title || "Reunião sem título"}</option>)}
    </Select></label>
    {seriesId && <label className="task-scope-field">Âmbito da tarefa<Select disabled={disabled || Boolean(series && !session)} value={series ? "global" : "occurrence"} onChange={(event) => onChange({ anchor: Number(session) || null, series: event.target.value === "global" ? seriesId : null })}><option value="occurrence">Apenas desta reunião</option><option value="global">Global — toda a série</option></Select></label>}
    {series && <small className="task-global-notice">Esta tarefa é global à série. Editar, concluir ou eliminar afeta todas as reuniões da série.</small>}
  </>;
}

/** Show four navigation cards; every item opens the full task experience. */
function TodayTaskOverview({ tasks, tags, onOpen, onShowTasks }) {
  const [now, setNow] = useState(() => new Date()), [expanded, setExpanded] = useState({});
  useEffect(() => { const timer = setInterval(() => setNow(new Date()), 60000); return () => clearInterval(timer); }, []);
  const priority = (task) => tags.find((tag) => task.tags?.includes(tag.id) && /^(?:p[01]|(?:priority|prioridade)::\s*(?:critical|high|alta|urgente)|critical|urgente)$/i.test(tag.name.trim()))?.name;
  const pending = tasks.filter((task) => !["done", "cancelled"].includes(task.status));
  const dueOrder = (left, right) => (Date.parse(left.due_at) || Infinity) - (Date.parse(right.due_at) || Infinity) || Number(Boolean(priority(right))) - Number(Boolean(priority(left))) || left.id - right.id;
  const limit = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 8);
  const reminders = pending.map((task) => ({ task, at: new Date(task.reminder_next_at || task.reminder_at) }))
    .filter(({ task, at }) => !task.reminder_silenced_at && ["scheduled", "snoozed", "notified"].includes(task.reminder_status) && (task.reminder_status !== "notified" || task.reminder_repeat_interval_minutes > 0) && at >= now && at < limit).sort((a, b) => a.at - b.at);
  const groups = [
    ["overdue", "Em atraso", pending.filter((task) => deadlineGroup(task, now) === "Atrasadas").sort(dueOrder).map((task) => ({ task }))],
    ["today", "Para hoje", pending.filter((task) => deadlineGroup(task, now) === "Hoje").sort(dueOrder).map((task) => ({ task }))],
    ["priority", "Prioritárias", pending.filter((task) => priority(task)).sort(dueOrder).map((task) => ({ task }))],
    ["reminders", "Lembretes próximos", reminders],
  ];
  return <section className="today-focus" aria-label="O teu foco de hoje">
    <div className="today-focus-heading"><div><p className="eyebrow">O TEU FOCO</p><h2>O que merece atenção</h2></div><ActionButton type="button" className="text-button" onClick={onShowTasks}>Ver todas as tarefas →</ActionButton></div>
    <div className="today-focus-groups">{groups.map(([id, title, items]) => <section key={id} className={`today-focus-group ${id}`}><h3>{title}<small>{items.length}</small></h3>
      {items.length ? <div className="today-task-list">{items.slice(0, expanded[id] ? undefined : 5).map(({ task, at }) => <ActionButton type="button" className="today-task-row" key={task.id} onClick={() => onOpen({ kind: "task", object_id: task.id, fromDashboard: true })}><span className="today-task-copy"><strong>{task.title}</strong><small>{task.gitlab?.project_path || "Local"}{task.series_title ? ` · Global · ${task.series_title}` : ""}</small></span><span className="today-task-meta">{priority(task) && <span className="today-priority-badge">{priority(task)}</span>}<small>{at ? formatDateTime(at) : task.due_at ? formatDateTime(task.due_at) : "Sem prazo"}</small></span><span className="today-task-arrow" aria-hidden="true">→</span></ActionButton>)}</div> : <p className="today-card-empty">{id === "overdue" ? "Sem tarefas em atraso." : id === "today" ? "Sem tarefas com prazo para hoje." : id === "priority" ? "Sem tarefas prioritárias." : "Sem lembretes nos próximos sete dias."}</p>}
      {items.length > 5 && <ActionButton type="button" className="text-button today-more" onClick={() => setExpanded((current) => ({ ...current, [id]: !current[id] }))}>{expanded[id] ? "Mostrar menos" : `Ver os ${items.length} itens`}</ActionButton>}
    </section>)}</div>
  </section>;
}

/** Keep dashboard scope local: catalogue reads and filters never change repository settings. */
function TodayDashboard({ projects, tags, sessions, gitlabStatus, onOpen, onShowTasks, onError }) {
  const [repository, setRepository] = useState("all"), [owner, setOwner] = useState("self"), [project, setProject] = useState(""), [tag, setTag] = useState("");
  const [taskState, setTaskState] = useState({ scope: "", items: [], loading: true, error: "" });
  const [memberState, setMemberState] = useState({ scope: "", items: [], loading: false, error: "" });
  const [retry, setRetry] = useState(0);
  const preferences = useTaskPreferences(onError);
  const repositories = gitlabStatus?.repositories || [];
  const repositoryIds = repositories.map((item) => item.id).sort((a, b) => a - b).join(",");
  useEffect(() => { if (gitlabStatus && repository !== "all" && repository !== LOCAL_SOURCE_ID && !repositories.some((item) => String(item.id) === repository)) { setRepository("all"); setOwner("self"); } }, [repositoryIds, repository, Boolean(gitlabStatus)]);
  useEffect(() => {
    const controller = new AbortController(); let pending = false;
    setTaskState({ scope: repository, items: [], loading: true, error: "" });
    const load = async () => {
      if (pending) return; pending = true;
      try {
        const items = await api(`/tasks/?${new URLSearchParams({ repository_scope: repository })}`, { signal: controller.signal });
        if (!Array.isArray(items)) throw new Error("Lista de tarefas inválida.");
        if (!controller.signal.aborted) setTaskState({ scope: repository, items, loading: false, error: "" });
      } catch (error) { if (!controller.signal.aborted) setTaskState((current) => ({ ...current, loading: false, error: error.message })); }
      finally { pending = false; }
    };
    load(); const timer = setInterval(load, 5000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [repository, repositoryIds, retry]);
  // Union repository catalogues by stable GitLab user ID; never merge different people by name.
  const memberScope = `${repository}:${repositoryIds}:${Boolean(gitlabStatus?.enabled && gitlabStatus?.has_token)}`;
  useEffect(() => {
    const controller = new AbortController();
    const selected = repository === "all" ? repositories : repositories.filter((item) => String(item.id) === repository);
    if (!selected.length || !gitlabStatus?.enabled || !gitlabStatus?.has_token) {
      setMemberState({ scope: memberScope, items: [], loading: false, error: selected.length ? "Liga a sincronização para consultar todos os membros. Os responsáveis das tarefas guardadas continuam disponíveis." : "" }); return;
    }
    setMemberState({ scope: memberScope, items: [], loading: true, error: "" });
    // Bound network catalogue reads so they cannot occupy every local server worker.
    const loadMembers = async () => {
      const results = new Array(selected.length); let next = 0;
      await Promise.all(Array.from({ length: Math.min(2, selected.length) }, async () => {
        while (!controller.signal.aborted && next < selected.length) {
          const index = next++, item = selected[index];
          try {
            const people = await api(`/gitlab/members/?repository_id=${item.id}`, { signal: controller.signal });
            if (!Array.isArray(people)) throw new Error(`Não foi possível consultar os membros de ${item.name}.`);
            results[index] = { status: "fulfilled", value: people };
          } catch (reason) { results[index] = { status: "rejected", reason }; }
        }
      }));
      return results;
    };
    loadMembers().then((results) => {
      if (controller.signal.aborted) return;
      const people = new Map(), errors = [];
      results.forEach((result) => {
        if (result.status === "rejected") { errors.push(result.reason.message); return; }
        result.value.forEach((person) => people.set(person.id, { ...person, is_self: person.is_self || people.get(person.id)?.is_self }));
      });
      setMemberState({ scope: memberScope, items: [...people.values()], loading: false, error: [...new Set(errors)].join(" ") });
    });
    return () => controller.abort();
  }, [memberScope, retry]);
  const tasks = taskState.scope === repository ? taskState.items : [];
  const people = memberState.scope === memberScope ? memberState.items : [];
  const ownerOptions = new Map(people.filter((person) => !person.is_self).map((person) => [`gitlab:${person.id}`, person.username ? `${person.name} (@${person.username})` : person.name]));
  for (const task of tasks) {
    for (const person of task.gitlab?.assignees || []) if (!people.some((item) => item.id === person.id && item.is_self)) ownerOptions.set(`gitlab:${person.id}`, person.username ? `${person.name} (@${person.username})` : person.name);
    if (task.gitlab_assignee_id && !ownerOptions.has(`gitlab:${task.gitlab_assignee_id}`) && !people.some((person) => person.id === task.gitlab_assignee_id && person.is_self)) ownerOptions.set(`gitlab:${task.gitlab_assignee_id}`, task.owner_name || `#${task.gitlab_assignee_id}`);
    if (!task.gitlab && !task.gitlab_assignee_id && task.owner === "other" && task.owner_name) ownerOptions.set(`name:${task.owner_name}`, task.owner_name);
  }
  const filtered = tasks.filter((task) => {
    if (!matchesOrganization(task, project, tag, sessions, true)) return false;
    if ((preferences.forRepository(task.gitlab_repository_id).excludedTags || []).some((id) => task.tags?.includes(id))) return false;
    if (owner === "self") return task.owner === "self";
    if (owner === "none") return task.owner === "unknown";
    if (owner.startsWith("gitlab:")) return task.gitlab_assignee_id === Number(owner.slice(7)) || task.gitlab?.assignees?.some((person) => person.id === Number(owner.slice(7)));
    if (owner.startsWith("name:")) return !task.gitlab && !task.gitlab_assignee_id && task.owner_name === owner.slice(5);
    return true;
  });
  return <>
    <div className="today-dashboard-toolbar"><div className="search-filters today-dashboard-filters">
      <label>Projeto<Select value={project} onChange={(event) => setProject(event.target.value)}><option value="">Todos</option>{projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></label>
      <label>Etiqueta<Select value={tag} onChange={(event) => setTag(event.target.value)}><option value="">Todas</option>{tags.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></label>
      <label>Responsável<Select aria-label="Responsável no dashboard" value={owner} onChange={(event) => setOwner(event.target.value)}><option value="self">Eu</option><option value="all">Todos</option><option value="none">Sem responsável</option>{[...ownerOptions].sort((a, b) => a[1].localeCompare(b[1], "pt-PT")).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</Select></label>
      <label>Repositório<Select aria-label="Repositório no dashboard" value={repository} onChange={(event) => { setRepository(event.target.value); setOwner((current) => ["self", "all", "none"].includes(current) ? current : "self"); }}><option value="all">Todos</option><option value={LOCAL_SOURCE_ID}>Locais</option>{repositories.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></label>
      <ActionButton type="button" className="text-button" onClick={() => { setProject(""); setTag(""); setOwner("self"); setRepository("all"); }}>Limpar filtros</ActionButton>
    </div></div>
    {memberState.scope === memberScope && memberState.loading && <small className="today-catalogue-status" role="status">A consultar responsáveis…</small>}
    {memberState.scope === memberScope && memberState.error && <p className="today-catalogue-status" role="status">{memberState.error} <ActionButton type="button" className="text-button" onClick={() => setRetry((current) => current + 1)}>Atualizar lista</ActionButton></p>}
    <UpcomingMeetings onOpen={onOpen} onError={onError}/>
    {taskState.error && <p role="alert">{taskState.error} <ActionButton type="button" className="text-button" onClick={() => setRetry((current) => current + 1)}>Tentar novamente</ActionButton></p>}
    {taskState.loading || preferences.loading ? <p role="status">A carregar o dashboard…</p> : <TodayTaskOverview tasks={filtered} tags={tags} onOpen={onOpen} onShowTasks={onShowTasks}/>}
  </>;
}

export function TaskList({ tasks, sections = [], showSections, refresh, onError, today, projects = [], tags = [], onOpenSource, targetId, targetKey, defaultSession = null, meetingContext = null, globalCreate = false, sessions = [], gitlabStatus, createOpen, onCreateOpenChange, initialFilter = "todo", compactCreate = false, settingsFilters = null, activeFilterCount = 0, onShowTasks, onTaskSaved }) {
  const repositoryOptions = gitlabStatus?.repositories || [];
  const selectedRepositories = gitlabStatus?.selected_repository_ids ?? null;
  const selectedSource = selectedRepositories?.length === 1 ? selectedRepositories[0] === LOCAL_SOURCE_ID
    ? { id: LOCAL_SOURCE_ID, name: "Locais", local: true } : repositoryOptions.find((item) => item.id === selectedRepositories[0]) : null;
  const selectedRepository = selectedSource?.local ? null : selectedSource;
  const selectedOriginId = selectedSource?.local ? null : selectedRepository?.id;
  const preferences = useTaskPreferences(onError, selectedSource?.id ?? null);
  const config = preferences.value || {};
  const [viewOverrides, setViewOverrides] = useState({});
  useEffect(() => { setViewOverrides({}); }, [selectedSource?.id, preferences.groupByLabel]);
  const baseViews = combinedTaskViews(preferences, repositoryOptions, selectedRepositories, sections, tasks);
  const displayViews = preferences.groupByLabel ? groupTaskViewsByLabel(baseViews, tags) : baseViews;
  const views = displayViews.map((view) => ({ ...view, ...viewOverrides[view.id] }));
  const quickFilters = selectedSource || !repositoryOptions.length ? config.filters || DEFAULT_FILTERS : combinedTaskFilters(preferences, repositoryOptions, selectedRepositories);
  const [newTags, setNewTags] = useState([]);
  const newTagDefaultsScope = useRef(null);
  const [newMilestone, setNewMilestone] = useState("");
  const [newDueAt, setNewDueAt] = useState(""), [newReminder, setNewReminder] = useState(15);
  const [newRepeat, setNewRepeat] = useState(0), [repeatMinutes, setRepeatMinutes] = useState(0);
  const [descriptionUploading, setDescriptionUploading] = useState(false);
  const [activeCard, setActiveCard] = useState(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [drawerWidth, setDrawerWidth] = useState(() => clampTaskDetailWidth(Number(localStorage.getItem("taskDetailWidth")) || 720));
  const drawerResize = useRef(null);
  // Persist only completed gestures and keyboard adjustments, never every pointer movement.
  const saveDrawerWidth = (width) => {
    const next = clampTaskDetailWidth(width);
    setDrawerWidth(next);
    try { localStorage.setItem("taskDetailWidth", String(next)); }
    catch (error) { onError(`Não foi possível guardar a largura do painel: ${error.message}`); }
  };
  const board = useRef(null), scrollbar = useRef(null), boardSizer = useRef(null);
  const [boardWidth, setBoardWidth] = useState(0);
  const localFormId = useId();
  const formId = today ? "today-new-task-form" : showSections ? "new-task-form" : `new-task-${localFormId}`;
  const [title, setTitle] = useState(""), [description, setDescription] = useState("");
  const [newSession, setNewSession] = useState(defaultSession || "");
  const [newSeries, setNewSeries] = useState(null);
  const associationSessions = meetingContext && !sessions.some((item) => item.id === meetingContext.id) ? [...sessions, meetingContext] : sessions;
  const contextSeries = meetingContext?.series || associationSessions.find((item) => item.id === defaultSession)?.series;
  const [newOwner, setNewOwner] = useState({ owner: "self", owner_name: "", gitlab_assignee_id: null });
  const [ownerFilter, setOwnerFilter] = useState("all");
  const [filter, setFilter] = useState(initialFilter), [editingTask, setEditingTask] = useState(null);
  const [newRepositoryId, setNewRepositoryId] = useState(null);
  const [publishingDestinations, setPublishingDestinations] = useState({});
  const soleRepository = selectedSource?.local ? "" : selectedRepository?.id || (repositoryOptions.length === 1 ? repositoryOptions[0].id : "");
  // Null follows the initial destination; an explicit empty value means Locais.
  const creationRepository = newRepositoryId ?? soleRepository;
  const activeRepository = editingTask ? editingTask.repository_id || soleRepository : creationRepository;
  const repositoryQuery = activeRepository ? `?repository_id=${activeRepository}` : "";
  const publishRepository = (task) => publishingDestinations[task.id] || task.gitlab_repository_id || soleRepository;
  const [members, setMembers] = useState([]), [membersLoading, setMembersLoading] = useState(false);
  const [membersError, setMembersError] = useState(""), [membersRetry, setMembersRetry] = useState(0);
  // Refresh the live catalogue when the connection changes; discard stale replies.
  useEffect(() => {
    let cancelled = false;
    setMembers([]); setMembersError(""); setMembersLoading(false);
    if (editingTask?.gitlabDetached || !gitlabStatus?.enabled || !gitlabStatus?.has_token || !activeRepository) return;
    setMembersLoading(true);
    api(`/gitlab/members/${repositoryQuery}`).then((items) => {
      if (!Array.isArray(items)) throw new Error("Resposta inválida ao consultar pessoas do GitLab.");
      if (!cancelled) setMembers(items);
    }).catch((error) => { if (!cancelled) setMembersError(error.message); })
      .finally(() => { if (!cancelled) setMembersLoading(false); });
    return () => { cancelled = true; };
  }, [editingTask?.gitlabDetached, gitlabStatus?.enabled, gitlabStatus?.has_token, gitlabStatus?.project_id, repositoryQuery, membersRetry]);
  const [localCreateOpen, setLocalCreateOpen] = useState(false), [layout, setLayout] = useState(() => localStorage.getItem("taskLayout") === "board" ? "board" : "list");
  // The Tarefas page controls creation from its global filter row; other usages stay local.
  const showCreate = createOpen ?? localCreateOpen;
  const creationVisible = !editingTask && ((!showSections && !compactCreate) || showCreate);
  const setShowCreate = onCreateOpenChange ?? setLocalCreateOpen;
  // Seed each newly opened draft/destination once; rerenders must preserve manual label edits.
  useEffect(() => {
    if (!creationVisible) { newTagDefaultsScope.current = null; return; }
    if (preferences.loading) return;
    const scope = String(creationRepository || LOCAL_SOURCE_ID);
    if (newTagDefaultsScope.current === scope) return;
    newTagDefaultsScope.current = scope;
    setNewTags([...(preferences.forRepository(scope).defaultTags || [])]);
  }, [creationVisible, creationRepository, preferences.loading, preferences.forRepository]);
  // Changing the active tab chooses the next draft's scope without changing an open draft.
  useEffect(() => { if (!showCreate) setNewSeries(globalCreate ? contextSeries || null : null); }, [showCreate, globalCreate, contextSeries]);
  const [taskSearch, setTaskSearch] = useState(""), [taskOrder, setTaskOrder] = useState("default");
  const [dropTarget, setDropTarget] = useState(null);
  const [sectionOrder] = useState(readTaskSectionOrder);
  const draggedTask = useRef(null);
  const scrolledTarget = useRef(null);
  const boardDragEnded = useRef(0);
  const [milestones, setMilestones] = useState([]), [milestonesLoading, setMilestonesLoading] = useState(false);
  const [milestonesError, setMilestonesError] = useState(""), [milestonesRetry, setMilestonesRetry] = useState(0);
  // Fetch the live catalogue only while editing a linked task; ignore stale replies.
  useEffect(() => {
    let cancelled = false;
    setMilestones([]); setMilestonesError(""); setMilestonesLoading(false);
    if ((!creationVisible && !editingTask) || (repositoryOptions.length > 1 && !activeRepository)) return;
    if (editingTask?.gitlabDetached || !gitlabStatus?.enabled || !gitlabStatus?.has_token || !activeRepository) return;
    setMilestonesLoading(true);
    api(`/gitlab/milestones/${repositoryQuery}`).then((items) => {
      if (!Array.isArray(items)) throw new Error("Resposta inválida ao consultar milestones.");
      if (!cancelled) setMilestones(items);
    })
      .catch((error) => { if (!cancelled) setMilestonesError(error.message); })
      .finally(() => { if (!cancelled) setMilestonesLoading(false); });
    return () => { cancelled = true; };
  }, [creationVisible, editingTask?.id, editingTask?.gitlabDetached, gitlabStatus?.enabled, gitlabStatus?.has_token, gitlabStatus?.project_id, repositoryQuery, milestonesRetry]);
  const draggedSection = useRef(null);
  const orderedSections = config.views ? views : [...sectionOrder.map((id) => views.find((section) => section.id === id)).filter(Boolean), ...views.filter((section) => !sectionOrder.includes(section.id))];
  const [dueAt, setDueAt] = useState(""), [minutesBefore, setMinutesBefore] = useState(15), [busy, setBusy] = useState(null);
  const [selecting, setSelecting] = useState(false), [selectedIds, setSelectedIds] = useState([]), [bulkLabels, setBulkLabels] = useState([]);
  const [actionResult, setActionResult] = useState("");
  const checklistPending = useRef(false);
  const [timeDuration, setTimeDuration] = useState("");
  const [estimateDuration, setEstimateDuration] = useState("");
  const run = async (key, operation) => {
    if (busy) return false;
    setBusy(key);
    try { await operation(); await refresh(["tasks"]); return true; }
    catch (error) { onError(error.message); return false; }
    finally { setBusy(null); }
  };
  // Change only the selected marker; preserve attachments, formatting and the task's own status.
  const toggleChecklistItem = async (task, offset, checked) => {
    if (busy || checklistPending.current || editingTask || descriptionUploading) return;
    const source = task.description || "";
    if (!Number.isInteger(offset) || source[offset - 1] !== "[" || source[offset + 1] !== "]" || !/[ xX]/.test(source[offset] || "")) return;
    checklistPending.current = true;
    setBusy(`checklist-${task.id}`);
    try {
      const saved = await api(`/tasks/${task.id}/checklist/`, { method: "POST", body: JSON.stringify({ description: source, offset, checked }) });
      // Publish acknowledged state before reconciliation, never before the save succeeds.
      if (onTaskSaved) {
        onTaskSaved(saved);
        Promise.resolve(refresh(["tasks"])).catch((error) => onError(error.message));
      } else await refresh(["tasks"]);
    } catch (error) {
      onError(error.message);
      // A stale-source conflict needs a fresh description before the next manual click.
      if (error.status === 409) Promise.resolve(refresh(["tasks"])).catch((failure) => onError(failure.message));
    } finally { checklistPending.current = false; setBusy(null); }
  };
  const createTask = async (event) => {
    event.preventDefault();
    if (!title.trim() || descriptionUploading || preferences.loading) return;
    const deadline = newDueAt ? new Date(newDueAt) : null;
    if (deadline && Number.isNaN(deadline.getTime())) { onError("Indica uma data limite válida."); return; }
    if (newRepeat && !deadline) { onError("Define uma data limite para o lembrete recorrente."); return; }
    const saved = await run("new", () => api("/tasks/", { method: "POST", body: JSON.stringify({ title: title.trim(), description: description.trim(), tags: newTags, ...newOwner, status: "todo", session: newSeries ? null : Number(newSession) || null, series: newSeries,
      ...(creationRepository ? { repository_id: Number(creationRepository) } : {}), ...(newMilestone ? { milestone_id: Number(newMilestone) } : {}), ...(deadline ? { due_at: deadline.toISOString(), reminder_offset_minutes: Number(newReminder), reminder_repeat_minutes: Number(newRepeat) } : {}) }) }));
    if (saved) { newTagDefaultsScope.current = null; setTitle(""); setDescription(""); setNewTags([]); setNewMilestone(""); setNewDueAt(""); setNewReminder(15); setNewRepeat(0); setNewOwner({ owner: "self", owner_name: "", gitlab_assignee_id: null }); setShowCreate(false); }
  };
  // Persist changes only for one selected origin; shared groups keep temporary display state.
  const updateView = (section, changes) => {
    if (section.navigationTarget) return;
    if (!selectedSource || section.members || section.repositoryId !== selectedOriginId) {
      setViewOverrides((current) => ({ ...current, [section.id]: { ...current[section.id], ...changes } })); return;
    }
    return preferences.save({ ...config, views: (config.views || initialViews(sections)).map((view) => view.id === section.sourceId ? { ...view, ...changes } : view) });
  };
  const toggleSection = (section) => updateView(section, { collapsed: !section.collapsed });
  // Reordering headings changes only presentation, never task label memberships.
  const reorderSections = (event, destination) => {
    event.preventDefault(); event.stopPropagation(); setDropTarget(null);
    const source = draggedSection.current; draggedSection.current = null;
    if (busy || !selectedSource || destination.members || destination.repositoryId !== selectedOriginId || source === destination.id) return;
    const editable = orderedSections.filter((section) => !section.members && section.repositoryId === selectedOriginId);
    const next = editable.map((section) => section.id);
    const from = next.indexOf(source), to = next.indexOf(destination.id);
    if (from < 0 || to < 0) return;
    next.splice(to, 0, next.splice(from, 1)[0]);
    const originals = config.views || initialViews(sections);
    preferences.save({ ...config, views: next.map((id) => originals.find((view) => view.id === editable.find((section) => section.id === id).sourceId)) });
  };
  // Dropping on the whole section also supports empty and collapsed groups.
  const moveTask = async (event, destination) => {
    event.preventDefault(); event.stopPropagation(); setDropTarget(null);
    const dragged = draggedTask.current; draggedTask.current = null;
    const task = tasks.find((item) => item.id === dragged?.id);
    if (!task || busy) return;
    if (destination.members) {
      const candidates = destination.members.filter((member) => member.repositoryId === (task.gitlab_repository_id ?? null));
      if (candidates.length !== 1) { onError("Usa uma vista separada da origem da tarefa para escolher o destino desta alteração."); return; }
      destination = candidates[0];
    }
    if (Object.hasOwn(destination, "repositoryId") && (task.gitlab_repository_id ?? null) !== destination.repositoryId) { onError("Escolhe uma vista do mesmo repositório da tarefa."); return; }
    if (destination.status === "done" && destination.kind !== "label" && !destination.include?.length && !destination.exclude?.length) {
      await run(`move-${task.id}`, () => api(`/tasks/${task.id}/complete/`, { method: "POST" })); return;
    }
    const changes = { tags: moveTaskLabels(task, dragged.tag, destination.kind === "label" ? destination.tag : null) };
    changes.tags = [...new Set([...changes.tags, ...(destination.include || [])])].filter((id) => !(destination.exclude || []).includes(id));
    if (destination.kind === "unassigned") changes.tags = changes.tags.filter((id) => !baseViews.some((view) => view.repositoryId === destination.repositoryId && view.kind === "label" && view.tag === id));
    if (destination.status === "open" && task.status === "done") changes.status = "todo";
    if (destination.status === "done") changes.status = "done";
    if (destination.owner && destination.owner !== "all") { onError("Altera o responsável na edição da tarefa para a mover para esta vista."); return; }
    await run(`move-${task.id}`, () => api(`/tasks/${task.id}/`, { method: "PATCH", body: JSON.stringify(changes) }));
  };
  // Snapshot the editable values so background refreshes do not turn untouched fields into edits.
  const beginTaskEdit = (task) => {
    let initialDueAt = "";
    if (task.due_at) {
      const date = new Date(task.due_at);
      date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
      initialDueAt = date.toISOString().slice(0, 16);
    }
    const initialEstimate = task.estimate_seconds ? formatTrackedTime(task.estimate_seconds) : "";
    const initialMinutes = task.reminder_minutes_before ?? 15;
    setEditingTask({ id: task.id, title: task.title, description: task.description || "", owner: task.owner, owner_name: task.owner_name || "",
      gitlab_assignee_id: task.gitlab_assignee_id ?? null,
      repository_id: task.gitlab_repository_id || soleRepository, gitlabLinked: Boolean(task.gitlab), gitlabDetached: Boolean(task.gitlab?.detached), milestone_id: (task.milestone || task.gitlab?.milestone)?.id ?? null,
      tags: [...(task.tags || [])], session: task.session ?? null, series: task.series || null, series_title: task.series_title,
      scope_session: task.session || (task.series === contextSeries ? defaultSession : null) || task.series_meeting_id || "",
      original: { owner: task.owner, gitlab_assignee_id: task.gitlab_assignee_id ?? null, milestone_id: (task.milestone || task.gitlab?.milestone)?.id ?? null, dueAt: initialDueAt, minutesBefore: initialMinutes, repeatMinutes: task.reminder_repeat_interval_minutes || 0, estimateDuration: initialEstimate, estimateSeconds: task.estimate_seconds || 0, tags: [...(task.tags || [])], session: task.session ?? null, series: task.series || null } });
    setDueAt(initialDueAt); setMinutesBefore(initialMinutes);
    setRepeatMinutes(task.reminder_repeat_interval_minutes || 0);
    setEstimateDuration(initialEstimate); setTimeDuration("");
  };
  // Commit every draft field together; the API validates and saves the edit atomically.
  const saveTask = async () => {
    if (busy || descriptionUploading || !editingTask?.title.trim()) return;
    const original = editingTask.original;
    const changes = { title: editingTask.title.trim(), description: editingTask.description.trim(), ...(!editingTask.gitlabLinked ? { repository_id: editingTask.repository_id ? Number(editingTask.repository_id) : null } : {}) };
    // Only an explicit owner selection replaces a GitLab issue's full assignee list.
    if (!editingTask.gitlabLinked || editingTask.owner !== original.owner || editingTask.gitlab_assignee_id !== original.gitlab_assignee_id) {
      Object.assign(changes, { owner: editingTask.owner, owner_name: editingTask.owner === "other" ? editingTask.owner_name.trim() : "",
        gitlab_assignee_id: editingTask.gitlab_assignee_id });
    }
    if (estimateDuration.trim() !== original.estimateDuration) {
      const estimate = parseGitLabDuration(estimateDuration);
      if (estimate === null) { onError("Indica uma estimativa válida, como 1w ou 1h 30m, em minutos inteiros positivos."); return; }
      changes.estimate_seconds = estimate;
    }
    if (timeDuration.trim()) {
      const duration = parseGitLabDuration(timeDuration);
      if (duration === null) { onError("Indica um tempo válido, como 1h 30m, em minutos inteiros positivos."); return; }
      changes.time_entry = { duration_seconds: duration };
    }
    if (dueAt !== original.dueAt || Number(minutesBefore) !== original.minutesBefore) {
      const date = dueAt ? new Date(dueAt) : null;
      if (date && Number.isNaN(date.getTime())) { onError("Indica uma data limite válida."); return; }
      if (!date && !original.dueAt && Number(minutesBefore) !== original.minutesBefore) { onError("Define uma data limite para o lembrete."); return; }
      changes.due_at = date ? date.toISOString() : null;
      changes.reminder_offset_minutes = Number(minutesBefore);
    }
    if (Number(repeatMinutes) !== original.repeatMinutes || (original.dueAt && !dueAt)) {
      if (repeatMinutes && !dueAt && !original.dueAt) { onError("Define uma data limite para o lembrete recorrente."); return; }
      changes.reminder_repeat_minutes = dueAt ? Number(repeatMinutes) : 0;
    }
    if (editingTask.session !== original.session || editingTask.series !== original.series) Object.assign(changes, { session: editingTask.session, series: editingTask.series });
    if (editingTask.milestone_id !== original.milestone_id) changes.milestone_id = editingTask.milestone_id;
    if ([...editingTask.tags].sort((a, b) => a - b).join(",") !== [...original.tags].sort((a, b) => a - b).join(",")) changes.tags = editingTask.tags;
    const saved = await run(`edit-${editingTask.id}`, async () => {
      await api(`/tasks/${editingTask.id}/`, { method: "PATCH", body: JSON.stringify(changes) });
      // Once acknowledged, a refresh error must not append this time entry again.
      setTimeDuration("");
    });
    if (saved) setEditingTask(null);
  };
  const deleteTask = async (task) => {
    if (!(await confirmAction(`${task.gitlab ? "Ocultar nesta app" : "Eliminar"} a tarefa “${task.title}”?`))) return;
    await run(`delete-${task.id}`, () => api(task.gitlab ? `/tasks/${task.id}/hide/` : `/tasks/${task.id}/`, { method: task.gitlab ? "POST" : "DELETE" }));
  };
  // Search narrows the existing status/owner view before sorting.
  const searchTerm = taskSearch.trim().toLocaleLowerCase("pt-PT");
  // Include imported assignees even when they have left the current member catalogue.
  const ownerOptions = new Map(members.map((person) => [`gitlab:${person.id}`, `${person.name} (@${person.username})`]));
  for (const task of tasks) {
    for (const person of task.gitlab?.assignees || []) ownerOptions.set(`gitlab:${person.id}`, person.username ? `${person.name} (@${person.username})` : person.name);
    if (task.gitlab_assignee_id && !ownerOptions.has(`gitlab:${task.gitlab_assignee_id}`)) ownerOptions.set(`gitlab:${task.gitlab_assignee_id}`, task.owner_name || `#${task.gitlab_assignee_id}`);
    if (task.owner === "other" && !task.gitlab_assignee_id && !task.gitlab && task.owner_name) ownerOptions.set(`name:${task.owner_name}`, task.owner_name);
  }
  const activeQuickFilter = quickFilters.find((item) => item.id === filter);
  // Local and detached tasks retain their own criteria while a repository is configured.
  const quickFilterFor = (task) => {
    if (!selectedSource || (task.gitlab_repository_id ?? null) === selectedOriginId) return activeQuickFilter || {};
    return (preferences.forRepository(task.gitlab_repository_id).filters || DEFAULT_FILTERS).find((item) => item.id === filter) || { repositoryId: selectedOriginId };
  };
  const baseVisible = tasks.filter((task) => {
    // Source navigation must reveal its one target without rewriting saved preferences.
    if (task.id === targetId) return true;
    if ((preferences.forRepository(task.gitlab_repository_id).excludedTags || []).some((id) => task.tags?.includes(id))) return false;
    if (quickFilterFor(task).status === "done" && task.status !== "done") return false;
    if (ownerFilter === "self" && task.owner !== "self") return false;
    if (ownerFilter === "none" && task.owner !== "unknown") return false;
    if (ownerFilter.startsWith("gitlab:")) {
      const id = Number(ownerFilter.slice(7));
      if (task.gitlab_assignee_id !== id && !task.gitlab?.assignees?.some((person) => person.id === id)) return false;
    }
    if (ownerFilter.startsWith("name:") && (task.gitlab || task.gitlab_assignee_id || task.owner !== "other" || task.owner_name !== ownerFilter.slice(5))) return false;
    if (searchTerm && !`${task.title}\n${task.description || ""}`.toLocaleLowerCase("pt-PT").includes(searchTerm)) return false;
    return matchesView(task, { ...quickFilterFor(task), status: "all" });
  }).sort((left, right) => compareTasks(left, right, taskOrder));
  const visible = showSections && !today
    ? baseVisible.filter((task) => task.id === targetId || orderedSections.some((view) => matchesView(task, view, views)))
    : baseVisible.filter((task) => task.id === targetId || matchesView(task, quickFilterFor(task)));
  // IDs are unique even when a task appears in several label views. Hidden
  // selections never participate after a filter change or a background refresh.
  const selectedTasks = visible.filter((task) => selectedIds.includes(task.id));
  const selectedTaskIds = selectedTasks.map((task) => task.id);
  const compatibleLabels = tags.filter((tag) => selectedTasks.some((task) => task.tags?.includes(tag.id)) || selectedTasks.every((task) => !task.gitlab || task.gitlab.available_tag_ids.includes(tag.id)));
  const applicableLabels = bulkLabels.filter((id) => compatibleLabels.some((tag) => tag.id === id));
  const addableLabels = applicableLabels.filter((id) => selectedTasks.every((task) => !task.gitlab || task.tags?.includes(id) || task.gitlab.available_tag_ids.includes(id)));
  const removableLabels = applicableLabels.filter((id) => selectedTasks.some((task) => task.tags?.includes(id)));
  const selectableKey = visible.map((task) => task.id).sort((a, b) => a - b).join(",");
  useEffect(() => {
    const allowed = new Set(selectableKey ? selectableKey.split(",").map(Number) : []);
    setSelectedIds((current) => current.filter((id) => allowed.has(id)));
  }, [selectableKey]);
  const endSelection = () => {
    setSelecting(false); setSelectedIds([]); setBulkLabels([]); setActionResult("");
  };
  // One transaction applies the batch; deletion only hides linked GitLab tasks.
  const applyBulk = async (action) => {
    const labelIds = action === "remove_labels" ? removableLabels : addableLabels;
    if (busy || !selectedTaskIds.length || (["add_labels", "remove_labels"].includes(action) && !labelIds.length)) return;
    const openCount = selectedTasks.filter((task) => task.status !== "done").length;
    if (action === "close" && (!openCount || !(await confirmAction(`Fechar ${openCount} tarefa(s) selecionada(s)? Os lembretes serão cancelados e as labels de progresso serão removidas. As alterações GitLab serão sincronizadas automaticamente quando a escrita estiver ativa.`)))) return;
    if (action === "delete") {
      const linkedCount = selectedTasks.filter((task) => task.gitlab).length;
      const localCount = selectedTasks.length - linkedCount;
      const effects = [];
      if (localCount) effects.push(`${localCount} tarefa(s) local(is), os seus lembretes e registos de tempo serão eliminados definitivamente.`);
      if (linkedCount) effects.push(`${linkedCount} tarefa(s) GitLab serão apenas ocultadas nesta app, sem alterações no GitLab.`);
      if (!(await confirmAction(`Eliminar ${selectedTasks.length} tarefa(s) selecionada(s)?\n\n${effects.join("\n")}`))) return;
    }
    setActionResult("");
    const saved = await run("bulk", async () => {
      const response = await api("/tasks/bulk/", { method: "POST", body: JSON.stringify({
        task_ids: selectedTaskIds, action, ...(["add_labels", "remove_labels"].includes(action) ? { tag_ids: labelIds } : {}),
      }) });
      setActionResult(action === "delete"
        ? [response.deleted && `${response.deleted} tarefa(s) eliminadas`, response.hidden && `${response.hidden} tarefa(s) ocultadas nesta app`].filter(Boolean).join(" · ") + "."
        : `${response.updated} tarefa(s) atualizadas${response.skipped ? ` · ${response.skipped} já concluídas` : ""}.`);
    });
    if (saved) { setSelectedIds([]); setBulkLabels([]); }
  };
  // Frontend preflight explains disabled publishing; the API revalidates live labels.
  const publishDisabledReason = (task) => {
    if (task.gitlab_export) return "Envio sem confirmação. Verifica o GitLab; a criação não será repetida.";
    if (editingTask?.id === task.id) return "Guarda a edição antes de enviar o ticket.";
    if (task.status !== "todo") return "Só podes enviar tarefas abertas.";
    if (task.owner === "other" && !task.gitlab_assignee_id) return "Escolhe um utilizador GitLab para atribuir este ticket. Um nome escrito fica apenas na app.";
    if (!gitlabStatus?.enabled || !gitlabStatus.has_token) return "Ativa a sincronização e a escrita e configura o token GitLab.";
    const repositoryId = publishRepository(task);
    if (repositoryOptions.length > 1 && !repositoryId) return "Escolhe o repositório de destino.";
    const repository = repositoryOptions.find((item) => item.id === Number(repositoryId)) || gitlabStatus;
    if (repository.read_only) return "Ativa a escrita nas definições do repositório de destino.";
    const assigned = tags.filter((tag) => task.tags?.includes(tag.id));
    const invalid = (task.tags || []).filter((id) => !repository.available_tag_ids?.includes(id));
    if (invalid.length) return `Estas labels não existem no GitLab: ${invalid.map((id) => tags.find((tag) => tag.id === id)?.name || `#${id}`).join(", ")}`;
    const primaryLabels = repository.primary_labels || [];
    if (primaryLabels.length && !assigned.some((tag) => primaryLabels.includes(tag.name))) return `Escolhe pelo menos uma etiqueta principal configurada: ${primaryLabels.join(", ")}.`;
    if (assigned.some((tag) => tag.name.includes(","))) return "A API GitLab não permite enviar labels com vírgulas.";
    return "";
  };
  const publishLocalTask = async (task) => {
    if (busy || publishDisabledReason(task)) return;
    setActionResult("");
    await run(`publish-${task.id}`, async () => {
      const saved = await api(`/tasks/${task.id}/publish/`, { method: "POST", ...(publishRepository(task) ? { body: JSON.stringify({ repository_id: Number(publishRepository(task)) }) } : {}) });
      setActionResult(`Ticket #${saved.gitlab.issue_iid} criado no GitLab.`);
    });
  };
  useLayoutEffect(() => {
    if (!board.current) return;
    const measure = () => {
      setBoardWidth(board.current?.scrollWidth || 0);
      if (scrollbar.current && board.current) {
        const rect = board.current.getBoundingClientRect();
        scrollbar.current.style.left = `${Math.max(0, rect.left)}px`;
        scrollbar.current.style.width = `${Math.min(rect.width, window.innerWidth - rect.left)}px`;
      }
    };
    const observer = new ResizeObserver(measure);
    observer.observe(board.current);
    window.addEventListener("resize", measure);
    for (const child of board.current.children) observer.observe(child);
    measure(); return () => { observer.disconnect(); window.removeEventListener("resize", measure); };
  }, [layout, views.length, tasks.length]);
  const targetTaskAvailable = tasks.some((task) => task.id === targetId);
  useEffect(() => {
    if (!targetId || layout !== "board" || !targetTaskAvailable || (editingTask && editingTask.id !== targetId)) return;
    setActiveCard({ key: `target-${targetId}`, id: targetId, column: null });
    if (!editingTask) beginTaskEdit(tasks.find((task) => task.id === targetId));
  }, [targetId, targetKey, layout, targetTaskAvailable]);
  // Targets override filters and folded groups so notification navigation is visible.
  useEffect(() => { if (targetId) { setFilter("all"); setTaskSearch(""); setOwnerFilter("all"); } }, [targetId, targetKey]);
  // A source click scrolls once after the target is visible; polling must not pull the user back.
  useEffect(() => { scrolledTarget.current = null; }, [targetId, targetKey]);
  useEffect(() => {
    if (!targetId || !targetTaskAvailable || preferences.loading || filter !== "all" || taskSearch || ownerFilter !== "all" || scrolledTarget.current) return;
    let settledFrame;
    // Saved columns and description sizing can move the card after the first render.
    // Wait for that layout, then jump to its title rather than centering a tall task.
    const frame = requestAnimationFrame(() => {
      settledFrame = requestAnimationFrame(() => {
        const card = [...document.querySelectorAll(`.content [data-task-id="${targetId}"]`)]
          .find((item) => item.getClientRects().length > 0);
        if (!card) return;
        card.scrollIntoView({ behavior: "instant", block: "start", inline: "nearest" });
        scrolledTarget.current = { id: targetId, key: targetKey };
      });
    });
    return () => { cancelAnimationFrame(frame); cancelAnimationFrame(settledFrame); };
  }, [targetId, targetKey, targetTaskAvailable, preferences.loading, layout, tasks, filter, taskSearch, ownerFilter]);
  const renderTask = (task, column = null, boardDetail = false) => {
        const overdue = task.status !== "done" && task.due_at && new Date(task.due_at).getTime() < Date.now();
        const reminderFired = task.status !== "done" && task.reminder_status === "notified" && !task.reminder_silenced_at;
        const alertClass = overdue ? "overdue" : reminderFired ? "reminder-fired" : "";
        const isEditing = editingTask?.id === task.id;
        // Reuse the full task UI inside an expandable card without duplicating actions.
        if (showSections && !today && layout === "board" && !boardDetail) {
          const cardKey = `${task.id}-${column?.id ?? "unassigned"}`;
          const expanded = activeCard?.key === cardKey;
          const toggle = () => {
            if (editingTask || busy || descriptionUploading || Date.now() - boardDragEnded.current < 250) return;
            if (expanded) setActiveCard(null);
            else { setActiveCard({ key: cardKey, id: task.id, column }); beginTaskEdit(task); }
          };
          return <article id={`task-${task.id}-column-${column?.id ?? "unassigned"}`} data-task-id={task.id}
            className={`card task task-board-card ${expanded ? "is-expanded" : ""} ${targetId === task.id ? "highlighted-segment" : ""}`} key={task.id}
            onClick={(event) => { if (!event.target.closest("button, input, select, textarea, a, summary, .task-board-details")) toggle(); }}
            draggable={!busy && !expanded}
            onDragStart={(event) => {
              if (event.target !== event.currentTarget) return;
              if (busy || expanded) { event.preventDefault(); return; }
              draggedTask.current = { id: task.id, tag: column?.kind === "label" ? column.tag : null, done: column?.status === "done" };
              event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", String(task.id));
            }}
            onDragEnd={() => { boardDragEnded.current = Date.now(); draggedTask.current = null; setDropTarget(null); }}>
            {selecting && <input type="checkbox" className="task-selection" aria-label={`Selecionar tarefa ${task.title}`}
              checked={selectedTaskIds.includes(task.id)} disabled={Boolean(busy)}
              onDragStart={(event) => { event.preventDefault(); event.stopPropagation(); }}
              onChange={(event) => { const checked = event.target.checked; setSelectedIds((current) => checked ? [...new Set([...current, task.id])] : current.filter((id) => id !== task.id)); }}/>
            }
            <h3><ActionButton type="button" className="task-board-toggle" aria-expanded={expanded} aria-controls={expanded ? "task-board-detail" : undefined} disabled={Boolean(editingTask) || descriptionUploading} onClick={toggle}>{task.title}</ActionButton></h3>
            <div className="task-board-summary"><div className="task-labels" hidden={isEditing}>{tags.filter((tag) => task.tags?.includes(tag.id)).map((tag) => <span className="label-chip" key={tag.id}><i style={{ backgroundColor: tag.color || "#6699cc" }}/>{tag.name}<ActionButton type="button" className="tag-remove" disabled={Boolean(busy)} aria-label={`Remover etiqueta ${tag.name}`} onClick={() => run(`tag-${task.id}-${tag.id}`, () => api(`/tasks/${task.id}/`, { method: "PATCH", body: JSON.stringify({ tags: task.tags.filter((id) => id !== tag.id) }) }))}><span aria-hidden="true">×</span></ActionButton></span>)}</div>{task.gitlab?.project_path && <small className="task-repository-origin">{task.gitlab.project_path} · #{task.gitlab.issue_iid}</small>}<small>{task.estimate_seconds > 0 && <span>Estimativa: {formatTrackedTime(task.estimate_seconds)} · </span>}{task.due_at && <span>Prazo: {formatDateTime(task.due_at)} · </span>}{(task.milestone || task.gitlab?.milestone) && <span>Milestone: {(task.milestone || task.gitlab?.milestone).title}</span>}</small></div>
          </article>;
        }
        return <article id={boardDetail ? undefined : column ? `task-${task.id}-column-${column.id ?? "unassigned"}` : `task-${task.id}`} data-task-id={boardDetail ? undefined : task.id} className={`card task ${alertClass} ${targetId === task.id ? "highlighted-segment" : ""}`} key={task.id}>
        {selecting && !boardDetail && <input type="checkbox" className="task-selection" aria-label={`Selecionar tarefa ${task.title}`} checked={selectedTaskIds.includes(task.id)} disabled={Boolean(busy)} onChange={(event) => setSelectedIds((current) => event.target.checked ? [...new Set([...current, task.id])] : current.filter((id) => id !== task.id))}/>}
        {showSections && <ActionButton type="button" className="task-drag-handle" aria-label={`Arrastar tarefa ${task.title}`} title="Arrastar para outra vista de etiqueta" disabled={Boolean(busy) || isEditing} draggable={!busy && !isEditing}
          onDragStart={(event) => { draggedTask.current = { id: task.id, tag: column?.kind === "label" ? column.tag : null, done: column?.status === "done" }; event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", String(task.id)); }}
          onDragEnd={() => { draggedTask.current = null; setDropTarget(null); }}>⠿</ActionButton>}
        {(overdue || reminderFired) && <span className="task-alert" title={overdue ? "Prazo ultrapassado" : "Lembrete emitido"}>!</span>}
        <ActionButton type="button" className={`check ${task.status === "done" ? "done" : ""}`} title={task.status === "done" ? "Reabrir tarefa" : "Concluir tarefa"} aria-label={task.status === "done" ? "Reabrir tarefa" : "Concluir tarefa"} aria-pressed={task.status === "done"} disabled={busy === `status-${task.id}`} onClick={() => run(`status-${task.id}`, () => api(`/tasks/${task.id}/${task.status === "done" ? "reopen" : "complete"}/`, { method: "POST" }))}>{busy === `status-${task.id}` ? <Spinner/> : <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m3 8 3.2 3.2L13 4.5"/></svg>}</ActionButton>
        <div className="task-body">
          <div className="task-card-header">

            {isEditing ? <input className="task-title-input" disabled={Boolean(busy)} value={editingTask.title} onChange={(event) => setEditingTask({ ...editingTask, title: event.target.value })}/> : <h3>{task.title}</h3>}
            <div className="item-actions">{task.gitlab && <ActionButton type="button" className="gitlab-origin" title="Abrir tarefa no GitLab" onClick={() => {
              if (window.notetaker?.openGitLab) window.notetaker.openGitLab(task.gitlab.web_url).catch((error) => onError(error.message));
              else window.open(task.gitlab.web_url, "_blank", "noopener,noreferrer");
            }}><GitLabIcon/></ActionButton>}{!task.gitlab && <ActionButton type="button" className="gitlab-publish" aria-label="Enviar ticket para o GitLab"
              title={publishDisabledReason(task) || "Enviar ticket para o GitLab"} disabled={Boolean(busy) || Boolean(publishDisabledReason(task))}
              onClick={() => publishLocalTask(task)}>{busy === `publish-${task.id}` ? <Spinner/> : <LocalToGitLabIcon/>}</ActionButton>} {isEditing ? <><ActionButton className="text-button" onClick={saveTask} disabled={!editingTask.title.trim() || Boolean(busy) || descriptionUploading}>{busy === `edit-${task.id}` && <Spinner/>}Concluir</ActionButton><ActionButton className="text-button secondary-text" disabled={Boolean(busy) || descriptionUploading} onClick={() => setEditingTask(null)}>Cancelar</ActionButton></> : <><ActionButton className="text-button" disabled={Boolean(busy)} onClick={() => beginTaskEdit(task)}>Editar</ActionButton><ActionButton className="text-button danger" onClick={() => deleteTask(task)} disabled={busy === `delete-${task.id}`}>{busy === `delete-${task.id}` && <Spinner/>}{task.gitlab ? "Ocultar nesta app" : "Eliminar"}</ActionButton></>}</div>
          </div>
          {isEditing ? <MarkdownEditor taskId={task.id} onError={onError} onUploadingChange={setDescriptionUploading} textareaClassName="task-description-input" aria-label="Descrição da tarefa" disabled={Boolean(busy)} value={editingTask.description} onChange={(event) => setEditingTask((current) => ({ ...current, description: event.target.value }))} placeholder="Descrição (opcional)"/> : task.description && <TaskDescription text={task.description} taskId={task.id} onChecklistChange={(offset, checked) => toggleChecklistItem(task, offset, checked)} checklistDisabled={Boolean(busy) || Boolean(editingTask) || descriptionUploading || Boolean(task.gitlab && (!task.gitlab.active || task.gitlab.hidden))} saving={busy === `checklist-${task.id}`}/>}

          
          {task.gitlab?.project_path && <small className="task-repository-origin">{task.gitlab.project_path} · #{task.gitlab.issue_iid}</small>}
          {!task.gitlab && !isEditing && repositoryOptions.length > 1 && <label className="task-publish-repository">Publicar em<Select aria-label={`Repositório para publicar ${task.title}`} value={publishRepository(task) || ""} disabled={Boolean(busy)} onChange={(event) => setPublishingDestinations((current) => ({ ...current, [task.id]: event.target.value ? Number(event.target.value) : "" }))}><option value="">Escolher repositório</option>{repositoryOptions.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></label>}
          <div className="task-labels" hidden={isEditing}>{tags.filter((tag) => task.tags?.includes(tag.id)).map((tag) => <span className="label-chip" key={tag.id}><i style={{ backgroundColor: tag.color || "#6699cc" }}/>{tag.name}<ActionButton type="button" className="tag-remove" aria-label={`Remover etiqueta ${tag.name}`} disabled={Boolean(busy) || isEditing} onClick={() => run(`tag-${task.id}-${tag.id}`, () => api(`/tasks/${task.id}/`, { method: "PATCH", body: JSON.stringify({ tags: task.tags.filter((id) => id !== tag.id) }) }))}><span aria-hidden="true">×</span></ActionButton></span>)}</div>
          {(task.gitlab?.read_only ?? gitlabStatus?.read_only) === false && task.gitlab?.pending && <small className="sync-pending">Alterações locais pendentes de envio</small>}
          {task.gitlab?.detached && <small className="task-repository-origin">Repositório desvinculado · Alterações guardadas apenas nesta aplicação</small>}
          {task.gitlab && Object.keys(task.gitlab.conflicts).length > 0 && <div className="sync-conflict" role="alert"><strong>Conflito com o GitLab</strong><p>{Object.keys(task.gitlab.conflicts).join(", ")}</p>
            {Object.entries(task.gitlab.conflicts).map(([field, values]) => <div className="conflict-values" key={field}><strong>{{ title: "Título", description: "Descrição", estimate_seconds: "Estimativa (segundos)", start_date: "Data de início", due_date: "Data limite", milestone_id: "Milestone", state: "Estado", assignees: "Responsável" }[field] || field}</strong><p>Na app: {formatTaskConflict(field, values.local)}</p><p>No GitLab: {formatTaskConflict(field, values.remote)}</p></div>)}
            <ActionButton disabled={Boolean(busy)} onClick={() => run(`resolve-${task.id}`, () => api(`/tasks/${task.id}/resolve/`, { method: "POST", body: JSON.stringify({ choice: "local" }) }))}>Manter alterações locais</ActionButton>
            <ActionButton disabled={Boolean(busy)} onClick={() => run(`resolve-${task.id}`, () => api(`/tasks/${task.id}/resolve/`, { method: "POST", body: JSON.stringify({ choice: "remote" }) }))}>Usar versão GitLab</ActionButton></div>}
          <div className={`task-meta ${isEditing ? "editing" : ""}`}>
            <span className="task-time-total">Estimativa: {task.estimate_seconds ? formatTrackedTime(task.estimate_seconds) : "Por definir"}</span>
            <span className="task-time-total">Tempo: {formatTrackedTime(task.time_tracking?.total_seconds)}</span>
            {(task.gitlab?.read_only ?? gitlabStatus?.read_only) === false && task.gitlab && !task.gitlab.detached && task.time_tracking?.pending_seconds > 0 && <small className="task-time-pending">{formatTrackedTime(task.time_tracking.pending_seconds)} pendentes de envio</small>}
            {task.time_tracking?.uncertain_seconds > 0 && <small className="task-time-uncertain" role="alert">Envio de {formatTrackedTime(task.time_tracking.uncertain_seconds)} por confirmar. Verifica o GitLab.</small>}
          </div>
          <div className={`task-meta task-details ${isEditing ? "editing" : ""}`}>
            {!isEditing && <span>{task.gitlab?.assignees?.length ? task.gitlab.assignees.map((person) => person.name).join(", ") : task.owner === "self" ? "Eu" : task.owner_name || "Sem responsável"}</span>}
            {!isEditing && <span>· Criada a {formatDateTime(task.created_at)} {task.creation_source === "gitlab" ? "no GitLab" : task.creation_source === "system" ? "pelo Sistema" : "por ti"}</span>}
            {task.series && <span>· Global · {task.series_title}</span>}
            {task.due_at && <span>· Limite: {formatDateTime(task.due_at)}</span>}
            {task.gitlab?.start_date && <span>· Início: {formatCalendarDate(task.gitlab.start_date)}</span>}
            {(task.milestone || task.gitlab?.milestone) && <span>· Milestone: {(task.milestone || task.gitlab?.milestone).title}</span>}
            {task.gitlab?.error && <span className="warning" role="alert">{task.gitlab.error}</span>}
            {task.reminder_at && <span>· Lembrete: {formatDateTime(task.reminder_at)}</span>}
            {task.due_is_ambiguous && <span className="warning">Data por confirmar</span>}
          </div>
            {(task.evidence || task.source_segment || task.session) && <ReferenceInfo>{task.evidence && <span className="reference-text">{task.evidence}</span>}{(task.source_segment || task.session) && <ActionButton type="button" className="text-button" onClick={() => onOpenSource?.({ kind: "segment", meeting_id: task.source_meeting_id || task.session, segment_id: task.source_segment })}>Ver na reunião{task.source_start_ms != null ? ` · ${formatTranscriptTime(task.source_start_ms)}` : ""}</ActionButton>}</ReferenceInfo>}
          {isEditing && <fieldset className="task-edit-fields" disabled={Boolean(busy) || Boolean(task.gitlab && (!task.gitlab.active || task.gitlab.hidden))}>
            <div className="task-edit-organization-row">
              {!task.gitlab && repositoryOptions.length > 1 && <label className="task-repository-field">Repositório de destino<Select aria-label="Repositório da tarefa" disabled={Boolean(busy)} value={editingTask.repository_id || ""} onChange={(event) => setEditingTask((current) => ({ ...current, repository_id: event.target.value ? Number(event.target.value) : "", milestone_id: null, owner: "self", owner_name: "", gitlab_assignee_id: null }))}><option value="">Locais</option>{repositoryOptions.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></label>}
              <TaskOwnerPicker value={editingTask} gitlabLinked={Boolean(task.gitlab)} onChange={(changes) => setEditingTask((current) => ({ ...current, ...changes }))} members={members} disabled={Boolean(busy) || Boolean(task.gitlab && (task.gitlab.detached || !task.gitlab.active || task.gitlab.hidden || !gitlabStatus?.enabled || !gitlabStatus?.has_token || membersLoading || membersError))}/>
              {<label className="milestone-field">Milestone<Select aria-label="Milestone da tarefa" value={editingTask.milestone_id ?? ""} disabled={task.gitlab?.detached || milestonesLoading || Boolean(milestonesError) || !gitlabStatus?.enabled || !gitlabStatus?.has_token} onChange={(event) => setEditingTask((current) => ({ ...current, milestone_id: event.target.value ? Number(event.target.value) : null }))}>
                <option value="">{milestonesLoading ? "A consultar milestones…" : milestonesError ? "Erro ao consultar milestones" : "Sem milestone"}</option>
                {editingTask.milestone_id && !milestones.some((item) => item.id === editingTask.milestone_id) && <option value={editingTask.milestone_id}>{(task.milestone || task.gitlab?.milestone)?.title || `#${editingTask.milestone_id}`}</option>}
                {milestones.map((item) => <option key={item.id} value={item.id}>{item.title}{item.state === "closed" ? " (fechada)" : ""}</option>)}
              </Select>
                {milestonesLoading ? <small role="status">A consultar milestones…</small> : milestonesError ? <small className="field-error" role="alert">{milestonesError}</small> : !milestones.length && <small role="status">O GitLab não devolveu milestones disponíveis para este projeto.</small>}
                {!milestonesLoading && (milestonesError || !milestones.length) && <ActionButton type="button" className="text-button" onClick={() => setMilestonesRetry((value) => value + 1)}>Tentar novamente</ActionButton>}
              </label>}
              <OrganizationFields item={editingTask} allowProject={false} showTags projects={projects}
                tags={task.gitlab ? tags.filter((tag) => task.gitlab.available_tag_ids.includes(tag.id) || task.tags?.includes(tag.id)) : tags}
                 onSave={(changes) => setEditingTask((current) => ({ ...current, ...changes }))}/>
              <TaskMeetingFields session={editingTask.scope_session} series={editingTask.series} seriesTitle={editingTask.series_title} sessions={associationSessions} disabled={Boolean(busy)} onChange={(changes) => setEditingTask((current) => ({ ...current, scope_session: changes.anchor, session: changes.series ? null : changes.anchor, series: changes.series }))}/>
            </div>
            <div className="task-edit-schedule-row">
              <div className="schedule-editor" role="group" aria-label="Data limite e lembrete">
                <label>Data limite<DateTimePicker value={dueAt} disabled={Boolean(busy)} onChange={(event) => setDueAt(event.target.value)}/></label>
                <label>Lembrete<Select value={minutesBefore} disabled={Boolean(busy)} onChange={(event) => setMinutesBefore(event.target.value)}>{REMINDER_OPTIONS.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</Select></label>
              </div>
              <div className="task-time-fields">
                <div className="task-time-editor" role="group" aria-label="Estimativa">
                  <label>Estimativa<input type="text" aria-label="Duração estimada" maxLength={256} value={estimateDuration} disabled={Boolean(busy)} onChange={(event) => setEstimateDuration(event.target.value)} placeholder="Ex.: 1w ou 1h 30m"/></label>
                </div>
                <div className="task-time-editor" role="group" aria-label="Registar tempo">
                  <label>Registar tempo<input type="text" aria-label="Duração a registar" maxLength={256} value={timeDuration} disabled={Boolean(busy)} onChange={(event) => setTimeDuration(event.target.value)} placeholder="Ex.: 1h 30m"/></label>
                </div>
              </div>
            </div>
            <ReminderRepeat value={repeatMinutes} onChange={setRepeatMinutes} defaultMinutes={minutesBefore} disabled={Boolean(busy) || !dueAt}/>
          </fieldset>}
          {task.reminder_repeat_interval_minutes > 0 && <div className="task-recurring-reminder"><small>{task.reminder_silenced_at ? "Lembrete silenciado" : `Lembrete recorrente · ${REPEAT_OPTIONS.find(([minutes]) => minutes === task.reminder_repeat_interval_minutes)?.[1] || `${task.reminder_repeat_interval_minutes} minutos`}`}</small>{!task.reminder_silenced_at && task.reminder_id && <ActionButton type="button" className="text-button" disabled={Boolean(busy)} onClick={() => run(`silence-${task.id}`, () => api(`/reminders/${task.reminder_id}/silence/`, { method: "POST" }))}>Silenciar lembrete</ActionButton>}</div>}
          {task.gitlab && !task.gitlab.detached && (boardDetail || !isEditing) && <GitLabTaskComment key={task.id} task={task} gitlabStatus={gitlabStatus} onError={onError} disabled={Boolean(busy) || descriptionUploading} defaultOpen={boardDetail}/>}
        </div>
      </article>;
  };
  // Keep the normal column when possible; an unmatched target gets a temporary,
  // non-configurable section instead of disappearing from the list or board.
  const selectedTarget = baseVisible.find((task) => task.id === targetId);
  const needsTargetSection = selectedTarget && !orderedSections.some((section) => matchesView(selectedTarget, section, views));
  const groups = needsTargetSection
    ? [{ id: "navigation-target", name: "Tarefa selecionada", navigationTarget: true, collapsed: false }, ...orderedSections]
    : orderedSections;
  // Keep bulk actions available while task checkboxes are used outside the panel.
  const taskSelectionControl = !today && <details className={`task-bulk-popup ${selecting ? "is-selecting" : ""}`} open={selecting}
    onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); endSelection(); } }}>
        <summary aria-expanded={selecting} aria-disabled={Boolean(busy) || Boolean(editingTask)} onClick={(event) => {
          event.preventDefault();
          if (busy || editingTask) return;
          if (selecting) endSelection();
          else setSelecting(true);
        }}>{selecting ? "Terminar seleção" : "Selecionar tarefas"}{selecting && <span className="bulk-selection-count">{selectedTasks.length}</span>}</summary>
        <div className="task-bulk-controls"><strong>{selectedTasks.length} selecionadas</strong><ActionButton type="button" className="text-button" disabled={Boolean(busy) || !visible.length} onClick={() => setSelectedIds(visible.map((task) => task.id))}>Selecionar todas as filtradas</ActionButton><ActionButton type="button" className="text-button" disabled={Boolean(busy) || !selectedTasks.length} onClick={() => { setSelectedIds([]); setBulkLabels([]); }}>Limpar seleção</ActionButton>
        <div className="bulk-label-actions"><div className="bulk-label-picker">{!selectedTasks.length && <small>Seleciona pelo menos uma tarefa</small>}<MultiSelect label="Etiquetas para adicionar às tarefas selecionadas" options={compatibleLabels} value={applicableLabels} disabled={Boolean(busy)} emptyMessage="Não existem etiquetas compatíveis com as tarefas selecionadas." onChange={setBulkLabels}/></div>
        <ActionButton type="button" className="secondary-action" disabled={Boolean(busy) || !selectedTasks.length || !addableLabels.length} onClick={() => applyBulk("add_labels")}>{busy === "bulk" && <Spinner/>}Adicionar labels</ActionButton><ActionButton type="button" className="secondary-action" disabled={Boolean(busy) || !selectedTasks.length || !removableLabels.length} onClick={() => applyBulk("remove_labels")}>{busy === "bulk" && <Spinner/>}Remover labels</ActionButton></div>
        <div className="bulk-completion-actions"><ActionButton type="button" className="primary-action" disabled={Boolean(busy) || !selectedTasks.some((task) => task.status !== "done")} onClick={() => applyBulk("close")}>{busy === "bulk" && <Spinner/>}Fechar selecionadas</ActionButton>
        <ActionButton type="button" className="text-button danger" disabled={Boolean(busy) || !selectedTasks.length} onClick={() => applyBulk("delete")}>Eliminar selecionadas</ActionButton>
        </div>
        </div>
      </details>;
  const taskFilterControls = <>
    <div className="task-filter-row"><div className="filters">{quickFilters.map(({ id: value, name: label }) => <ActionButton type="button" className={filter === value ? "active" : ""} onClick={() => setFilter(value)} key={value}>{label}</ActionButton>)}</div>{showSections && <div className="view-switch" aria-label="Apresentação das tarefas">{[["list", "Lista"], ["board", "Quadro"]].map(([value, text]) => <ActionButton type="button" key={value} aria-pressed={layout === value} disabled={Boolean(busy) || descriptionUploading} className={layout === value ? "active" : ""} onClick={() => { setLayout(value); localStorage.setItem("taskLayout", value); }}>{text}</ActionButton>)}</div>}{!settingsFilters && (showSections || compactCreate) && !onCreateOpenChange && <TaskCreateButton formId={formId} open={showCreate} onClick={() => setShowCreate((value) => !value)}/>}</div>
    <div className="task-search-filters">
      <label className="task-search-field">Pesquisar tarefas<input type="search" placeholder="Pesquisar no título ou descrição…" value={taskSearch} onChange={(event) => setTaskSearch(event.target.value)}/></label>
      <label>Responsável<Select aria-label="Filtrar tarefas por responsável" value={ownerFilter} onChange={(event) => setOwnerFilter(event.target.value)}><option value="all">Todos</option><option value="self">Eu</option><option value="none">Sem responsável</option>{[...ownerOptions].sort((a, b) => a[1].localeCompare(b[1], "pt-PT")).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</Select></label>
      <label>Ordenar por<Select value={taskOrder} onChange={(event) => setTaskOrder(event.target.value)}><option value="default">Predefinido</option><option value="created-asc">Data de criação: crescente</option><option value="created-desc">Data de criação: decrescente</option><option value="due-asc">Data limite: crescente</option><option value="due-desc">Data limite: decrescente</option></Select></label>
      {!today && taskSelectionControl}
    </div>
  </>;
  const labelViewControls = showSections && <TaskViewSettings repositories={repositoryOptions} sections={sections} tags={tags} refresh={refresh} onError={onError}/>;
  return <>
    {settingsFilters && <><div className="organization-toolbar with-task-action task-access-toolbar">
      <ActionButton type="button" className={`task-settings-toggle ${settingsOpen ? "active" : ""}`} aria-expanded={settingsOpen} aria-controls={`${localFormId}-settings`} onClick={() => setSettingsOpen((value) => !value)}>Configurações</ActionButton>
      <GitLabRepositoryPicker onError={onError}/><div className="task-inline-filters">{settingsFilters}</div><TaskCreateButton formId={formId} open={showCreate} onClick={() => setShowCreate((value) => !value)}/></div>
      <div id={`${localFormId}-settings`} className="task-settings-expansion" hidden={!settingsOpen}>{labelViewControls}</div></>}
    {preferences.loading && <p role="status">A carregar vistas...</p>}
    {actionResult && <p className="task-action-result" role="status">{actionResult}</p>}
    {(!editingTask && ((!showSections && !compactCreate) || showCreate)) && <form id={formId} className="quick-task" onSubmit={createTask}>
      <label className="new-task-title">Título<input aria-label="Título da nova tarefa" autoFocus={showSections || compactCreate} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Adicionar uma tarefa…"/></label>
      <MarkdownEditor onError={onError} onUploadingChange={setDescriptionUploading} aria-label="Descrição da nova tarefa" rows={2} disabled={Boolean(busy)} value={description} onChange={(event) => setDescription(event.target.value)} placeholder="Descrição (opcional)"/>
      <div className="new-task-fields">
        {repositoryOptions.length > 1 && <label>Repositório de destino<Select aria-label="Repositório da nova tarefa" value={creationRepository} disabled={Boolean(busy)} onChange={(event) => { setNewRepositoryId(event.target.value); setNewMilestone(""); setNewOwner({ owner: "self", owner_name: "", gitlab_assignee_id: null }); }}><option value="">Locais</option>{repositoryOptions.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></label>}
        <label className="new-task-labels">Etiquetas<MultiSelect label="Etiquetas da nova tarefa" options={tags} value={newTags} disabled={Boolean(busy) || preferences.loading} onChange={setNewTags}/></label>
        <label className="milestone-field">Milestone<Select aria-label="Milestone da nova tarefa" value={newMilestone} disabled={Boolean(busy) || milestonesLoading || Boolean(milestonesError) || !gitlabStatus?.enabled || !gitlabStatus?.has_token} onChange={(event) => setNewMilestone(event.target.value)}><option value="">{milestonesLoading ? "A carregar…" : "Sem milestone"}</option>{milestones.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</Select></label>
        <label>Data limite<DateTimePicker label="Data limite da nova tarefa" value={newDueAt} disabled={Boolean(busy)} onChange={(event) => setNewDueAt(event.target.value)}/></label>
        <label>Lembrete<Select aria-label="Lembrete da nova tarefa" value={newReminder} disabled={Boolean(busy) || !newDueAt} onChange={(event) => setNewReminder(event.target.value)}>{REMINDER_OPTIONS.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</Select></label>
        <TaskOwnerPicker label="Responsável da nova tarefa" value={newOwner} onChange={setNewOwner} members={members} disabled={Boolean(busy)}/>
        <TaskMeetingFields session={newSession} series={newSeries} sessions={associationSessions} disabled={Boolean(busy)} locked={Boolean(defaultSession)} onChange={(changes) => { setNewSession(changes.anchor || ""); setNewSeries(changes.series); }}/>
      </div>
      {milestonesError && <p role="alert">{milestonesError} <ActionButton type="button" className="text-button" onClick={() => setMilestonesRetry((value) => value + 1)}>Tentar novamente</ActionButton></p>}
      <ReminderRepeat value={newRepeat} onChange={setNewRepeat} defaultMinutes={newReminder} disabled={Boolean(busy) || !newDueAt}/>
      <div className="new-task-actions"><ActionButton type="submit" className="primary-action" disabled={Boolean(busy) || descriptionUploading || preferences.loading || !title.trim()}>{busy === "new" && <Spinner/>}Adicionar tarefa</ActionButton>{(showSections || compactCreate) && <ActionButton type="button" className="secondary-action" disabled={Boolean(busy) || descriptionUploading} onClick={() => setShowCreate(false)}>Cancelar</ActionButton>}</div>
    </form>}
    {membersLoading && <small role="status">A consultar pessoas do GitLab…</small>}
    {membersError && <div role="alert">Não foi possível consultar pessoas do GitLab: {membersError} <ActionButton type="button" disabled={Boolean(busy)} onClick={() => setMembersRetry((value) => value + 1)}>Tentar novamente</ActionButton></div>}
    {!today && taskFilterControls}
    {!settingsFilters && labelViewControls}
    {showSections && !today && !groups.length && <p className="empty">Cria uma vista nas configurações para mostrar as tarefas.</p>}
    {activeCard && layout === "board" && showSections && tasks.some((task) => task.id === activeCard.id) && createPortal(<aside id="task-board-detail" className="task-detail-drawer" style={{ width: drawerWidth }} aria-label="Detalhe da tarefa">
      <div className="drawer-resizer" role="separator" aria-label="Ajustar largura do painel de detalhe" aria-orientation="vertical" aria-valuemin={clampTaskDetailWidth(0)} aria-valuemax={clampTaskDetailWidth(1200)} aria-valuenow={clampTaskDetailWidth(drawerWidth)} tabIndex={0}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault(); event.currentTarget.focus({ preventScroll: true });
          drawerResize.current = { pointerId: event.pointerId, x: event.clientX, width: event.currentTarget.parentElement.getBoundingClientRect().width };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const start = drawerResize.current;
          if (!start || start.pointerId !== event.pointerId) return;
          setDrawerWidth(clampTaskDetailWidth(start.width + start.x - event.clientX));
        }}
        onPointerUp={(event) => {
          const start = drawerResize.current;
          if (!start || start.pointerId !== event.pointerId) return;
          drawerResize.current = null;
          saveDrawerWidth(start.width + start.x - event.clientX);
          event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={() => { if (drawerResize.current) setDrawerWidth(clampTaskDetailWidth(drawerResize.current.width)); drawerResize.current = null; }}
        onLostPointerCapture={(event) => { if (drawerResize.current) { drawerResize.current = null; saveDrawerWidth(event.currentTarget.parentElement.getBoundingClientRect().width); } }}
        onKeyDown={(event) => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const current = clampTaskDetailWidth(drawerWidth), step = event.shiftKey ? 60 : 20;
          saveDrawerWidth(event.key === "Home" ? 0 : event.key === "End" ? 1200 : current + (event.key === "ArrowLeft" ? step : -step));
        }}/>
      <div className="drawer-content"><ActionButton type="button" className="text-button drawer-close" disabled={Boolean(busy) || descriptionUploading} onClick={() => { setActiveCard(null); setEditingTask(null); }}>Fechar</ActionButton>{renderTask(tasks.find((task) => task.id === activeCard.id), activeCard.column, true)}</div>
    </aside>, document.body)}
    {today ? <TodayTaskOverview tasks={visible} tags={tags} onOpen={onOpenSource} onShowTasks={onShowTasks}/> : showSections ? <div ref={boardSizer}><div ref={board} onScroll={(event) => { if (scrollbar.current) scrollbar.current.scrollLeft = event.currentTarget.scrollLeft; }} className={`task-sections ${layout === "board" ? "task-board" : ""}`}>{groups.map((section) => {
      const key = section.id ?? "unassigned";
      const sectionTasks = section.navigationTarget ? baseVisible.filter((task) => task.id === targetId)
        : baseVisible.filter((task) => matchesView(task, section, views));
      return <section className={`task-section ${dropTarget === key ? "drop-target" : ""}`} key={key} style={layout === "board" ? { width: section.width || 360, flexBasis: section.width || 360 } : undefined}
        onDragOver={(event) => {
          if (section.navigationTarget || busy || (draggedTask.current === null && draggedSection.current === null)) return;
          
          event.preventDefault(); event.dataTransfer.dropEffect = "move"; setDropTarget(key);
        }}
        onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setDropTarget((current) => current === key ? null : current); }}
        onDrop={(event) => { if (section.navigationTarget) { event.preventDefault(); return; } draggedSection.current !== null ? reorderSections(event, section) : moveTask(event, section); }}>
        <ActionButton type="button" className="task-section-heading" aria-expanded={!section.collapsed} aria-controls={`task-section-${key}`} disabled={Boolean(busy)}
          draggable={!section.navigationTarget && Boolean(selectedSource) && !section.members && section.repositoryId === selectedOriginId && !busy && !preferences.saving}
          title={section.navigationTarget ? "Tarefa aberta a partir de uma ligação" : "Arrastar para reorganizar esta vista"}
          onDragStart={(event) => {
            if (busy) { event.preventDefault(); return; }
            event.stopPropagation(); draggedTask.current = null; draggedSection.current = section.id;
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData("application/x-notetaker-section", String(section.id));
          }}
          onDragEnd={() => { draggedSection.current = null; setDropTarget(null); }}
          onClick={() => toggleSection(section)}><span aria-hidden="true">{section.collapsed ? "▸" : "▾"}</span><strong>{section.name}</strong><span className="task-section-count">{sectionTasks.length}</span></ActionButton>
        <div id={`task-section-${key}`} className="card-list task-section-body" hidden={section.collapsed && !sectionTasks.some((task) => task.id === targetId)}>{sectionTasks.length ? sectionTasks.map((task) => renderTask(task, section)) : <div className="empty">Sem tarefas nesta vista. Arrasta uma tarefa para aqui.</div>}</div>
        {layout === "board" && !section.navigationTarget && <div className="column-resizer" role="separator" aria-label={`Largura de ${section.name}`} aria-orientation="vertical" tabIndex={0}
          onPointerDown={(event) => { if (preferences.saving || event.button !== 0) return; event.currentTarget.setPointerCapture(event.pointerId); event.currentTarget.dataset.start = event.clientX; event.currentTarget.dataset.width = section.width || 360; }}
          onPointerMove={(event) => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) return; const width = Math.round(Math.max(240, Math.min(900, Number(event.currentTarget.dataset.width) + event.clientX - Number(event.currentTarget.dataset.start)))); const node = event.currentTarget.parentElement; node.style.width = `${width}px`; node.style.flexBasis = `${width}px`; }}
          onPointerUp={(event) => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) return; event.currentTarget.releasePointerCapture(event.pointerId); const width = Math.round(event.currentTarget.parentElement.getBoundingClientRect().width); updateView(section, { width }); }}
          onKeyDown={(event) => { if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return; event.preventDefault(); const width = Math.max(240, Math.min(900, (section.width || 360) + (event.key === "ArrowRight" ? 20 : -20))); updateView(section, { width }); }}/>} 
      </section>;
    })}</div>{layout === "board" && createPortal(<div className="board-scrollbar" ref={scrollbar} onScroll={(event) => { if (board.current) board.current.scrollLeft = event.currentTarget.scrollLeft; }}><div style={{ width: boardWidth, height: 1 }}/></div>, document.body)}</div> : <div className="card-list">{visible.length ? visible.map((task) => renderTask(task)) : <div className="empty">Não existem tarefas nesta vista.</div>}</div>}
  </>;
}

function ListeningLogs({ logs }) {
  return <div className="card-list logs-list">{logs.length === 0 ? <div className="empty">Não existem registos recentes da escuta ativa.</div> : logs.map((log) => <article className="card log-entry" key={log.id}><time>{formatDateTime(log.recorded_at)}</time><span>{log.language?.toUpperCase() || "Idioma desconhecido"}</span><p>{log.text}</p></article>)}</div>;
}

// The date picker always includes recent summaries, separate from the Today summary.
function DailySummaryPicker({ summaries, date, onDateChange, busy, onGenerate }) {
  const [selectedId, setSelectedId] = useState(null);
  const selected = summaries.find((item) => item.id === selectedId);
  return <Popup><summary aria-label="Escolher data do resumo">▾</summary>
    <div className="daily-summary-menu">
      <strong>Escolher outro dia</strong>
      <form onSubmit={onGenerate}><DatePicker label="Data do resumo" max={localDateValue()} value={date} onChange={(event) => onDateChange(event.target.value)}/><ActionButton disabled={!date || busy}>Gerar resumo</ActionButton></form>
      <section className="daily-summary-history" aria-label="Últimos cinco resumos diários">
        {!summaries.length && <p className="muted">Ainda não existem resumos diários.</p>}
        <div className="daily-history-list">{summaries.map((item) => <ActionButton type="button" aria-pressed={selectedId === item.id} key={item.id} onClick={() => setSelectedId(item.id)}>
          <strong>{item.summary_date ? `Resumo de ${formatCalendarDate(item.summary_date)}` : "Resumo diário"}</strong>
          <small>Gerado em {formatDateTime(item.created_at)}</small>
        </ActionButton>)}</div>
        {selected && <SummaryCard summary={selected} title={selected.summary_date ? `Resumo de ${formatCalendarDate(selected.summary_date)}` : "Resumo diário"}/>}
      </section>
    </div>
  </Popup>;
}

function SummaryCard({ summary, title = "Resumo", onOpenTask }) {
  return <article className="card summary">
    <h3>{title}</h3><p>{summary.content}</p>
    {summary.decisions?.length > 0 && <><h4>Decisões</h4><ul>{summary.decisions.map((item, index) => <li key={index}>{item}</li>)}</ul></>}
    {summary.pending_actions?.length > 0 && <><h4>Ações pendentes</h4><ul>{summary.pending_actions.map((action) => <li key={action.id}>
      <strong>{action.owner_label}:</strong>{" "}
      {onOpenTask ? <ActionButton type="button" className="text-button" onClick={(event) => {
        event.stopPropagation(); onOpenTask({ kind: "task", object_id: action.id, meeting_id: summary.session });
      }}>{action.title}</ActionButton> : action.title}
      {action.due_is_ambiguous ? ` · Prazo por confirmar${action.date_phrase ? `: ${action.date_phrase}` : ""}`
        : action.due_at ? ` · ${formatDateTime(action.due_at)}` : ""}
    </li>)}</ul></>}
    {summary.open_questions?.length > 0 && <><h4>Questões em aberto</h4><ul>{summary.open_questions.map((item, index) => <li key={index}>{item}</li>)}</ul></>}
  </article>;
}

function ProcessingBadge({ processing, onRetry, onCancel, retrying = false, cancelling = false }) {
  if (!processing || processing.state === "idle") return null;
  const active = ["pending", "processing"].includes(processing.state);
  const transcribing = processing.phase === "transcription";
  const counters = [
    processing.microphone_total_chunks > 0 && `${processing.microphone_completed_chunks}/${processing.microphone_total_chunks} microfone`,
    processing.system_total_chunks > 0 && `${processing.system_completed_chunks}/${processing.system_total_chunks} áudio do PC`,
  ].filter(Boolean).join(" · ");
  const elapsed = active ? formatElapsedTime(processing.processing_started_at) : "";
  const progress = active && !transcribing ? ` · ${processing.progress_percent}%` : "";
  return <span className={`status-badge ${processing.state}`}>{active && <Spinner/>}{processing.message}{transcribing && counters && ` · ${counters}`}{progress}{elapsed && ` · ${elapsed}`}{active && onCancel && <ActionButton onClick={onCancel} disabled={cancelling}>{cancelling && <Spinner/>}Cancelar</ActionButton>}{processing.retryable && onRetry && <ActionButton onClick={onRetry} disabled={retrying}>{retrying && <Spinner/>}Repetir</ActionButton>}</span>;
}

function Meetings({ sessions, refresh, onError, target, onNotice, projects, tags, tasks, taskProps, onOpenProject, onStartMeeting, captureBusy, recording, filters, onDetailChange, onStopMeeting, onNoteSaved, onNoteDeleted, onMeetingDeleted }) {
  const [selected, setSelected] = useState(null);
  const detailVersion = useRef(0), detailRequest = useRef(null);
  useEffect(() => { onDetailChange(Boolean(selected)); return () => onDetailChange(false); }, [Boolean(selected), onDetailChange]);
  const [title, setTitle] = useState("");
  const [editingTitle, setEditingTitle] = useState(false);
  const [editingSpeaker, setEditingSpeaker] = useState(null);
  const [newSpeaker, setNewSpeaker] = useState("");
  const [taskScope, setTaskScope] = useState("series");
  const [meetingTaskCreateOpen, setMeetingTaskCreateOpen] = useState(false);
  const [busy, setBusy] = useState("");
  const [editingTranscript, setEditingTranscript] = useState(null);
  // Keep panels mounted to retain drafts and include every panel in PDF output.
  const [meetingPanel, setMeetingPanel] = useState("Resumo");
  useEffect(() => { setTaskScope("series"); setMeetingTaskCreateOpen(false); setNewSpeaker(""); }, [selected?.id]);
  useEffect(() => { if (!selected?.series && taskScope === "global") setTaskScope("series"); }, [selected?.series, taskScope]);
  const open = async (id) => {
    const version = ++detailVersion.current, request = { id, version };
    detailRequest.current = request;
    try { const meeting = await api(`/sessions/${id}/`); if (version !== detailVersion.current) return; setSelected(meeting); setTitle(meeting.title); setEditingTitle(false); setEditingSpeaker(null); }
    catch (error) {
      if (version !== detailVersion.current) return;
      if (error.status === 404) { setSelected(null); await refresh(); }
      else onError(error.message);
    }
    finally { if (detailRequest.current === request) detailRequest.current = null; }
  };
  const savedMeetingNote = (note) => {
    detailVersion.current += 1;
    setSelected((meeting) => {
      if (!meeting) return meeting;
      const update = (items, belongs) => belongs ? [note, ...(items || []).filter((item) => item.id !== note.id)] : (items || []).filter((item) => item.id !== note.id);
      return { ...meeting, notes: update(meeting.notes, !note.series && note.session === meeting.id), series_notes: update(meeting.series_notes, (meeting.series && note.series === meeting.series) || (!note.series && (note.session === meeting.id || meeting.series_session_ids?.includes(note.session)))) };
    });
    onNoteSaved?.(note);
  };
  const savedMeetingTask = (task) => {
    detailVersion.current += 1;
    setSelected((meeting) => meeting && ({ ...meeting, related_tasks: (meeting.related_tasks || tasks).map((item) => item.id === task.id ? task : item) }));
    taskProps.onTaskSaved?.(task);
  };
  const deletedMeetingNote = (id) => {
    detailVersion.current += 1;
    setSelected((meeting) => meeting && ({ ...meeting, notes: meeting.notes.filter((note) => note.id !== id), series_notes: meeting.series_notes.filter((note) => note.id !== id) }));
    onNoteDeleted?.(id);
  };
  useEffect(() => {
    if (target?.outlookEventId) setSelected(null);
  }, [target?.outlookEventId, target?.nonce]);
  useEffect(() => {
    if (!target?.meetingId) return;
    setMeetingPanel(target.segmentId ? "Transcrição" : target.noteId || target.notes ? "Notas" : "Resumo");
    open(target.meetingId);
  }, [target?.meetingId, target?.segmentId, target?.noteId, target?.notes, target?.nonce]);
  useEffect(() => {
    if (selected?.id !== target?.meetingId) return;
    const frame = requestAnimationFrame(() => {
      const anchor = target?.segmentId ? `segment-${target.segmentId}` : target?.noteId ? `note-${target.noteId}` : null;
      if (anchor) document.getElementById(anchor)?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [selected?.id, target?.segmentId, target?.noteId, target?.nonce, meetingPanel]);
  useEffect(() => { if (selected?.title) setTitle(selected.title); }, [selected?.title]);
  useEffect(() => {
    if (!selected?.id) return undefined;
    const controller = new AbortController();
    let loading = false;
    const timer = setInterval(() => {
      if (loading || detailRequest.current) return;
      loading = true;
      const version = detailVersion.current;
      api(`/sessions/${selected.id}/`, { signal: controller.signal }).then((meeting) => {
        if (!controller.signal.aborted && version === detailVersion.current) setSelected(meeting);
      }).catch((error) => {
        if (controller.signal.aborted || version !== detailVersion.current) return;
        if (error.status === 404) { setSelected(null); refresh(); }
        else onError(error.message);
      }).finally(() => { loading = false; });
    }, 5000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [selected?.id, onError, refresh]);
  const run = async (key, operation) => {
    setBusy(key);
    try {
      await operation();
      if (selected) await open(selected.id);
      refresh(["sessions", "speakers"]).catch((error) => onError(error.message));
    }
    catch (error) { onError(error.message); }
    finally { setBusy(""); }
  };
  const saveTitle = async () => {
    if (title.trim() && title.trim() !== selected.title) await run("rename", () => api(`/sessions/${selected.id}/`, { method: "PATCH", body: JSON.stringify({ title: title.trim() }) }));
    setEditingTitle(false);
  };
  const setLanguage = (language) => run("language", () => api(`/sessions/${selected.id}/set_language/`, { method: "POST", body: JSON.stringify({ language }) }));
  const renameSpeaker = (speaker, label) => label.trim() && label.trim() !== speaker.label && run(`speaker-${speaker.id}`, () => api(`/speakers/${speaker.id}/`, { method: "PATCH", body: JSON.stringify({ label: label.trim() }) }));
  const saveSpeaker = async (speaker) => {
    await renameSpeaker(speaker, editingSpeaker.label);
    setEditingSpeaker(null);
  };
  const mergeSpeaker = (speaker) => run(`merge-${speaker.id}`, () => api(`/speakers/${speaker.id}/merge_into_others/`, { method: "POST" }));
  const addSpeaker = (event) => {
    event.preventDefault();
    if (!newSpeaker.trim() || busy) return;
    run("add-speaker", async () => { await api("/speakers/", { method: "POST", body: JSON.stringify({ session: selected.id, label: newSpeaker.trim(), kind: "other" }) }); setNewSpeaker(""); });
  };
  const removeSpeaker = async (speaker) => {
    if (busy || !(await confirmAction(`Remover ${speaker.label} dos participantes locais? O texto da transcrição será preservado; os segmentos deixam de ter este participante associado.`))) return;
    run(`remove-speaker-${speaker.id}`, () => api(`/speakers/${speaker.id}/`, { method: "DELETE" }));
  };
  const exportMarkdown = () => run("markdown", async () => { const content = await apiText(`/sessions/${selected.id}/markdown/`); await window.notetaker?.exportText({ content, defaultPath: `reuniao-${selected.id}.md` }); });
  const exportHtml = () => run("html", async () => { const content = await apiText(`/sessions/${selected.id}/html/`); await window.notetaker?.exportText({ content, defaultPath: `reuniao-${selected.id}.html` }); });
  const exportPdf = () => run("pdf", async () => {
    document.body.classList.add("printing-meeting");
    try {
      const output = await window.notetaker?.exportPdf({ defaultPath: `reuniao-${selected.id}.pdf` });
      if (output) onNotice?.(`PDF guardado em ${output}`);
    } finally {
      document.body.classList.remove("printing-meeting");
    }
  });
  const retryProcessing = () => run("retry", () => api(`/sessions/${selected.id}/retry_processing/`, { method: "POST" }));
  const cancelProcessing = () => run("cancel", () => api(`/sessions/${selected.id}/cancel_processing/`, { method: "POST" }));
  const regenerateSummary = () => run("summary", () => api(`/sessions/${selected.id}/regenerate_summary/`, { method: "POST" }));
  const regenerateTasks = () => run("tasks", () => api(
    `/sessions/${selected.id}/regenerate_tasks/`, { method: "POST" }
  ));
  const retranscribe = async () => {
    const missing = selected.processing.retranscription_missing_chunks > 0;
    const warning = missing ? "Faltam ficheiros de áudio. A transcrição será substituída apenas com os áudios disponíveis e o texto dos áudios em falta será removido. " : "Voltar a transcrever substituirá apenas a transcrição. ";
    if (await confirmAction(`${warning}O resumo e as tarefas não serão recalculados. Continuar?`)) {
      run("retranscribe", () => api(`/sessions/${selected.id}/retranscribe/`, {
        method: "POST", body: JSON.stringify({ confirm_missing_audio: missing }),
      }));
    }
  };
  const verifyTranscriptions = () => run("verify", async () => {
    const result = await api(`/sessions/${selected.id}/verify_transcriptions/`, { method: "POST" });
    onNotice?.(transcriptionNotice(result));
  });
  const deleteMeeting = async () => {
    if (!(await confirmAction("Eliminar esta reunião, a transcrição e o resumo? Esta ação não pode ser anulada."))) return;
    setBusy("delete");
    try {
      await api(`/sessions/${selected.id}/`, { method: "DELETE" });
      detailVersion.current += 1;
      onMeetingDeleted?.(selected.id);
      setSelected(null);
      onNotice?.("Reunião eliminada.");
      Promise.resolve(refresh(["sessions", "tasks", "notes", "summaries", "speakers"])).catch((error) => onError(error.message));
    } catch (error) { onError(error.message); }
    finally { setBusy(""); }
  };
  const groupedSegments = selected?.segments.reduce((groups, segment) => {
    const previous = groups.at(-1);
    if (previous?.speaker === segment.speaker) {
      previous.segments.push(segment);
      previous.text += ` ${segment.text}`;
      previous.endMs = Math.max(previous.endMs, segment.timeline_end_ms);
      if (segment.language && !previous.languages.includes(segment.language)) previous.languages.push(segment.language);
    } else {
      groups.push({
        id: segment.id,
        speaker: segment.speaker,
        speakerLabel: segment.speaker_label || "Desconhecido",
        languages: segment.language ? [segment.language] : [],
        segments: [segment],
        text: segment.text,
        startMs: segment.timeline_start_ms,
        endMs: segment.timeline_end_ms,
      });
    }
    return groups;
  }, []) || [];
  if (selected) return <div>
    <ActionButton className="back" onClick={() => setSelected(null)}>← Todas as reuniões</ActionButton>
    {selected.status === "scheduled" && <article className="card scheduled-meeting-notice"><p>Reunião agendada. Podes preparar as notas antes de iniciar a gravação.</p><ActionButton disabled={captureBusy || recording} onClick={async () => { await onStartMeeting(selected.id); await open(selected.id); }}>Iniciar gravação desta reunião</ActionButton></article>}
    <div className="meeting-title"><div className="title-editor"><div className="meeting-title-line">{editingTitle ? <input value={title} onChange={(event) => setTitle(event.target.value)} autoFocus/> : <h2>{selected.title || "Reunião sem título"}</h2>}</div><p>{formatDateTime(selected.started_at)}</p></div><div className="meeting-actions">{editingTitle ? <><ActionButton onClick={saveTitle} disabled={!title.trim() || busy === "rename"}>{busy === "rename" && <Spinner/>}Concluir</ActionButton><ActionButton onClick={() => { setTitle(selected.title); setEditingTitle(false); }}>Cancelar</ActionButton></> : <ActionButton onClick={() => setEditingTitle(true)}>Editar</ActionButton>}<Popup><summary>Exportar</summary><div className="export-menu"><ActionButton onClick={exportMarkdown} disabled={busy === "markdown"}>Markdown</ActionButton><ActionButton onClick={exportHtml} disabled={busy === "html"}>HTML</ActionButton><ActionButton onClick={exportPdf} disabled={busy === "pdf"}>PDF</ActionButton></div></Popup><Select className="meeting-language" aria-label="Idioma da reunião" title="Idioma da reunião" value={selected.language || ""} onChange={(event) => setLanguage(event.target.value)} disabled={busy === "language"}><option value="" disabled>Deteção automática</option><option value="pt">Português</option><option value="en">English</option></Select><ActionButton className="danger" onClick={deleteMeeting} disabled={busy === "delete"}>{busy === "delete" && <Spinner/>}Eliminar</ActionButton></div></div>
    {(selected.outlook || selected.series) && <article className="card meeting-outlook-details"><OutlookEventInfo event={selected.outlook} recurring={Boolean(selected.series)} expanded/>{selected.outlook && <OutlookNotifications event={selected.outlook} onSaved={() => open(selected.id)} onError={onError}/>}</article>}
    <div className="meeting-meta"><div className="processing-actions">{recording && <ActionButton disabled={captureBusy} onClick={onStopMeeting}>Terminar gravação em curso</ActionButton>}<ProcessingBadge processing={selected.processing} onRetry={retryProcessing} onCancel={cancelProcessing} retrying={busy === "retry"} cancelling={busy === "cancel"}/>{selected.status !== "scheduled" && <Popup className="processing-menu">
  <summary>Reprocessar</summary>
  <div className="export-menu">
    <ActionButton onClick={retranscribe}
      title={!selected.processing.retranscription_available ? "Não existem ficheiros de áudio disponíveis para voltar a transcrever." : ""}
      disabled={busy === "retranscribe" || !selected.processing.retranscription_available || ["pending", "processing"].includes(selected.processing.state)}>
      {busy === "retranscribe" && <Spinner/>}Voltar a transcrever
    </ActionButton>
    {!selected.processing.retranscription_available && <p className="processing-menu-note">Áudio indisponível para voltar a transcrever.</p>}
    <ActionButton onClick={verifyTranscriptions} disabled={Boolean(busy) || selected.status !== "complete" || ["pending", "processing"].includes(selected.processing.state)}>Verificar transcrições</ActionButton>
    <ActionButton onClick={regenerateSummary}
      disabled={busy === "summary" || ["pending", "processing"].includes(selected.processing.state)}>
      {busy === "summary" && <Spinner/>}Voltar a resumir
    </ActionButton>
    <ActionButton onClick={regenerateTasks}
      disabled={busy === "tasks" || ["pending", "processing"].includes(selected.processing.state)}>
      {busy === "tasks" && <Spinner/>}Voltar a criar tarefas
    </ActionButton>
  </div>
</Popup>}</div></div>
    <nav className="section-tabs" aria-label="Conteúdo da reunião">{["Resumo", "Transcrição", "Notas", "Tarefas", "Organização"].map((panel) => <ActionButton type="button" key={panel} className={meetingPanel === panel ? "active" : ""} aria-pressed={meetingPanel === panel} onClick={() => setMeetingPanel(panel)}>{panel}</ActionButton>)}</nav>

    <section className="meeting-panel" hidden={meetingPanel !== "Organização"}><article className="card"><h3>Projeto e etiquetas</h3><MeetingSeriesPicker meeting={selected} disabled={Boolean(busy)} onError={onError} onSaved={async () => { await open(selected.id); refresh(["sessions", "notes", "tasks"]).catch((error) => onError(error.message)); }}/>{selected.series && <p>As alterações de organização aplicam-se a todas as reuniões desta série, incluindo as próximas.</p>}<OrganizationFields item={selected} showTags projects={projects} tags={tags} onSave={(changes) => run("organization", () => api(`/sessions/${selected.id}/`, { method: "PATCH", body: JSON.stringify(changes) }))}/></article>
    </section><section className="meeting-panel" hidden={meetingPanel !== "Resumo"}>
    {selected.status !== "scheduled" && selected.summaries.length === 0 && <article className="card summary pending-summary">{!["failed", "cancelled"].includes(selected.processing.state) && <Spinner/>}<p>{selected.processing.state === "failed" ? "Não foi possível gerar o resumo. Usa Repetir para tentar novamente." : selected.processing.state === "cancelled" ? "O processamento desta reunião foi cancelado." : "O resumo aparecerá quando o processamento terminar."}</p></article>}
    {selected.summaries.map((summary) => <SummaryCard summary={summary} key={summary.id} onOpenTask={taskProps.onOpenSource}/>)}
    </section><section className="meeting-panel" hidden={meetingPanel !== "Organização"}>
    <article className="card participants"><h3>Participantes locais</h3><p>Estas alterações ficam nesta aplicação e não alteram os convidados do Outlook.</p>
      <form className="participant-create" onSubmit={addSpeaker}><label>Nome do participante<input aria-label="Novo participante" maxLength={120} value={newSpeaker} disabled={Boolean(busy)} onChange={(event) => setNewSpeaker(event.target.value)}/></label><ActionButton type="submit" disabled={Boolean(busy) || !newSpeaker.trim()}>Adicionar participante</ActionButton></form>
      {selected.speakers.map((speaker) => { const isEditing = editingSpeaker?.id === speaker.id; return <div className="participant-row" key={speaker.id}><div className="participant-field"><span>{speaker.kind === "self" ? "A minha voz" : "Participante"}</span>{isEditing ? <input maxLength={120} value={editingSpeaker.label} disabled={Boolean(busy)} onChange={(event) => setEditingSpeaker({ ...editingSpeaker, label: event.target.value })} autoFocus/> : <strong>{speaker.label}</strong>}</div><div className="participant-actions">{isEditing ? <><ActionButton className="text-button" onClick={() => saveSpeaker(speaker)} disabled={!editingSpeaker.label.trim() || Boolean(busy)}>Concluir</ActionButton><ActionButton className="text-button secondary-text" disabled={Boolean(busy)} onClick={() => setEditingSpeaker(null)}>Cancelar</ActionButton></> : <ActionButton className="text-button" disabled={Boolean(busy)} onClick={() => setEditingSpeaker({ id: speaker.id, label: speaker.label })}>Editar</ActionButton>}{speaker.kind !== "self" && !isEditing && <>{speaker.label !== "Outros" && <ActionButton className="text-button" onClick={() => mergeSpeaker(speaker)} disabled={Boolean(busy)}>{busy === `merge-${speaker.id}` && <Spinner/>}Fundir em Outros</ActionButton>}<ActionButton className="text-button danger" disabled={Boolean(busy)} onClick={() => removeSpeaker(speaker)}>Remover</ActionButton></>}</div></div>; })}</article>
    </section><section className="meeting-panel" hidden={meetingPanel !== "Notas"}>
    <Notes key={selected.id} meeting={selected} notes={selected.series ? selected.series_notes : selected.notes} sessions={sessions} projects={projects}
      onSaved={savedMeetingNote} onDeleted={deletedMeetingNote} refresh={async () => { await Promise.all([open(selected.id), refresh(["notes"])]); }} onError={onError} onOpenSource={taskProps.onOpenSource}
      targetId={target?.noteId} OrganizationMenu={OrganizationMenu}/>
    </section><section className="meeting-panel" hidden={meetingPanel !== "Tarefas"}>
      <div className="notes-toolbar meeting-content-toolbar"><nav className="section-tabs" aria-label="Tarefas da reunião">{[["global", "Apenas globais"], ["occurrence", "Apenas desta reunião"], ["series", "Globais + desta reunião"]].map(([value, label]) => <ActionButton type="button" key={value} disabled={value === "global" && !selected.series} className={taskScope === value ? "active" : ""} aria-pressed={taskScope === value} onClick={() => setTaskScope(value)}>{label}</ActionButton>)}</nav><ActionButton type="button" className="primary-action" aria-expanded={meetingTaskCreateOpen} onClick={() => setMeetingTaskCreateOpen((value) => !value)}>Nova tarefa</ActionButton></div>
      <TaskList key={selected.id} {...taskProps} onTaskSaved={savedMeetingTask} refresh={async () => { await Promise.all([open(selected.id), refresh(["tasks"])]); }} gitlabStatus={{ ...taskProps.gitlabStatus, selected_repository_ids: null }} targetId={null} initialFilter="all" compactCreate createOpen={meetingTaskCreateOpen} onCreateOpenChange={setMeetingTaskCreateOpen} meetingContext={selected} globalCreate={taskScope === "global"} tasks={(selected.related_tasks || tasks).filter((task) => {
        const global = Boolean(selected.series && task.series === selected.series);
        const occurrence = !task.series && task.session === selected.id;
        return taskScope === "global" ? global : taskScope === "occurrence" ? occurrence : global || occurrence;
      })} defaultSession={selected.id}/>
    </section><section className="meeting-panel" hidden={meetingPanel !== "Transcrição"}>
    <AudioTrimEditor key={`${selected.id}-${selected.started_at}-${selected.ended_at}`} meeting={selected} disabled={Boolean(busy) || selected.status !== "complete" || ["pending", "processing"].includes(selected.processing.state)} onApplied={async () => { await open(selected.id); refresh(["sessions", "summaries"]).catch((error) => onError(error.message)); }} onError={onError} onNotice={onNotice}/>
    {!groupedSegments.length && <p className="empty">A transcrição aparecerá quando estiver disponível.</p>}
    <div className="transcript">{groupedSegments.map((group) => {
      const editing = editingTranscript === group.id;
      const highlighted = group.segments.some((segment) => target?.segmentId === segment.id);
      return <article className={`card ${highlighted ? "highlighted-segment" : ""}`} key={group.id}>
        {group.segments.map((segment) => <span id={`segment-${segment.id}`} className="segment-anchor" key={segment.id}/>) }
        <div className="transcript-heading"><div><time className="transcript-timestamp">{formatTranscriptTime(group.startMs)}</time><strong>{group.speakerLabel}</strong><small>{group.languages.map((language) => language.toUpperCase()).join(" / ")}</small></div><ActionButton className="text-button" onClick={() => setEditingTranscript(editing ? null : group.id)}>{editing ? "Concluir" : "Editar"}</ActionButton></div>
        {editing ? <div className="segment-editors">{group.segments.map((segment) => <textarea key={segment.id} defaultValue={segment.text} onBlur={(event) => event.target.value !== segment.text && run(`segment-${segment.id}`, () => api(`/segments/${segment.id}/`, { method: "PATCH", body: JSON.stringify({ text: event.target.value }) }))}/>)}</div> : <p className="transcript-text">{group.text}</p>}
      </article>;
    })}</div></section>
  </div>;
  return <><OutlookCalendar target={target} onError={onError} onPrepare={async (meeting) => { setMeetingPanel("Notas"); await open(meeting.id); refresh(["sessions"]).catch((error) => onError(error.message)); }}/><div className="meeting-list-filters">{filters}</div><h2>As tuas reuniões</h2><div className="card-list">{sessions.map((session) => {
    const project = projects.find((item) => item.id === session.project);
    // Scheduled meetings whose calendar end has passed were never recorded.
    const endedWithoutRecording = session.status === "scheduled" && Date.parse(session.outlook?.ends_at) <= Date.now();
    return <article className="card meeting-card" onClick={() => { setMeetingPanel(session.status === "scheduled" ? "Notas" : "Resumo"); open(session.id); }} key={session.id}>
      <div><h3 className="outlook-event-title"><ActionButton type="button" className="meeting-open">{session.title || "Reunião sem título"}</ActionButton></h3>
        <p>{formatDateTime(session.started_at)} · <span className={`meeting-session-status is-${endedWithoutRecording ? "complete" : session.status}`}>{endedWithoutRecording ? "Terminada, não gravada" : session.status === "scheduled" ? "Agendada" : session.status === "active" ? "A decorrer" : session.status === "complete" ? "Terminada" : session.status}</span> · {session.language?.toUpperCase() || "A detetar idioma"}{session.series && <> · <span className="meeting-series-label">↻ Recorrente · Série: {session.series_title || "Série sem título"}</span></>}
          {project && <> · <a className="meeting-project-link" href={`#project-${project.id}`} onClick={(event) => { event.preventDefault(); event.stopPropagation(); onOpenProject(project.id); }}>{project.name}</a></>}
        </p></div><ProcessingBadge processing={session.processing}/>
    </article>;
  })}</div></>;
}

function Settings({ ai, onOpenAISetup, microphoneId, setMicrophoneId, keepDisplayAwake, setKeepDisplayAwake, autoMeetingMode, setAutoMeetingMode, onError }) {
  const [devices, setDevices] = useState([]), [launchAtLogin, setLaunchAtLogin] = useState(false), [retentionDays, setRetentionDays] = useState(7), [maxGb, setMaxGb] = useState(5), [logHours, setLogHours] = useState(24), [defaultLanguage, setDefaultLanguage] = useState("pt"), [glossary, setGlossary] = useState(""), [busy, setBusy] = useState(false);
  const [models, setModels] = useState([]), [selectedModel, setSelectedModel] = useState(""), [savedModel, setSavedModel] = useState("");
  const [modelsLoading, setModelsLoading] = useState(false), [modelError, setModelError] = useState("");
  const [checkingCompatibility, setCheckingCompatibility] = useState(false), [compatibility, setCompatibility] = useState(null);
  const [savedMessage, setSavedMessage] = useState("");
  const loadModels = useCallback(async () => {
    setModelsLoading(true); setModelError("");
    try {
      const result = await api("/ai/models/");
      if (!Array.isArray(result.models) || typeof result.selected_model !== "string") throw new Error("Lista de modelos inválida.");
      setModels(result.models); setSavedModel(result.selected_model);
      setSelectedModel((previous) => previous || result.selected_model);
    } catch (error) { setModelError(error.message); }
    finally { setModelsLoading(false); }
  }, []);
  useEffect(() => { loadModels(); }, [loadModels]);
  useEffect(() => {
    navigator.mediaDevices?.enumerateDevices().then((items) => setDevices(items.filter((item) => item.kind === "audioinput"))).catch(console.error);
    window.notetaker?.getLaunchAtLogin().then(setLaunchAtLogin).catch(console.error);
    api("/settings/").then((items) => { const values = Object.fromEntries(items.map((item) => [item.key, item.value])); if (values.audio_retention_days) setRetentionDays(values.audio_retention_days); if (values.audio_max_bytes) setMaxGb(Math.max(1, Math.round(values.audio_max_bytes / 1024 ** 3))); if (values.active_log_window_hours) setLogHours(values.active_log_window_hours); if (["pt", "en"].includes(values.default_language)) setDefaultLanguage(values.default_language); if (typeof values.transcription_glossary === "string") setGlossary(values.transcription_glossary); }).catch((error) => onError(error.message));
  }, [onError]);
  const save = async () => {
    setBusy(true); setSavedMessage("");
    try { localStorage.setItem("microphoneDeviceId", microphoneId); await window.notetaker?.setLaunchAtLogin(launchAtLogin); await api("/settings/bulk_upsert/", { method: "POST", body: JSON.stringify({ settings: {
      audio_retention_days: Number(retentionDays), audio_max_bytes: Number(maxGb) * 1024 ** 3, active_log_window_hours: Number(logHours),
      default_language: defaultLanguage, transcription_glossary: glossary,
      ...(selectedModel ? { lmstudio_model: selectedModel } : {}),
    } }) });
      if (selectedModel) setSavedModel(selectedModel);
      setCompatibility(null); setSavedMessage("Definições guardadas.");
      await ai.check();
    } catch (error) { onError(error.message); } finally { setBusy(false); }
  };
  const currentModel = selectedModel || savedModel || ai.health?.model || "";
  const modelChanged = currentModel !== (savedModel || ai.health?.model || "");
  const verifyCompatibility = async () => {
    setCheckingCompatibility(true); setCompatibility(null);
    try {
      const result = await api("/ai/models/check/", { method: "POST" });
      if (result.structured_output !== true || result.model !== currentModel) throw new Error("Não foi possível confirmar o modelo verificado.");
      setCompatibility({ error: false, text: "Compatibilidade JSON confirmada." });
    } catch (error) { setCompatibility({ error: true, text: error.message }); }
    finally { setCheckingCompatibility(false); }
  };
  return <article className="settings-grid card">
    <div className="ai-model-field">
      <div className="ai-model-heading"><span>Modelo para resumos, tarefas e perguntas à IA</span><div className="ai-model-actions">
        <ActionButton type="button" className="ai-compatibility-check" aria-label="Verificar compatibilidade JSON" title={checkingCompatibility ? "A verificar compatibilidade JSON…" : "Verificar compatibilidade JSON"} aria-busy={checkingCompatibility} disabled={!ai.health?.ai_available || modelChanged || busy || checkingCompatibility || ai.checking} onClick={verifyCompatibility}><svg className={checkingCompatibility ? "ai-retry-spinning" : undefined} aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m8 4-5 8 5 8m8-16 5 8-5 8M9 12l2 2 4-4"/></svg><span className="sr-only">Verificar compatibilidade JSON</span></ActionButton>
        <ActionButton type="button" aria-label="Guia de instalação e configuração da IA" title="Guia de instalação e configuração da IA" onClick={onOpenAISetup}><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v6"/><circle cx="12" cy="7.5" r=".7" fill="currentColor" stroke="none"/></svg></ActionButton>
        <ActionButton type="button" aria-label="Atualizar modelos e disponibilidade" title="Atualizar modelos e disponibilidade" disabled={ai.checking || modelsLoading || busy || checkingCompatibility} aria-busy={ai.checking || modelsLoading} onClick={() => { ai.check(); loadModels(); }}><svg className={ai.checking || modelsLoading ? "ai-retry-spinning" : undefined} aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M6.1 6.1A8 8 0 0 1 20 12M4 12a8 8 0 0 0 13.9 5.9"/></svg></ActionButton>
      </div></div>
      <Select aria-label="Modelo de IA" value={currentModel} disabled={modelsLoading || busy || checkingCompatibility || !models.length} onChange={(event) => { setSelectedModel(event.target.value); setCompatibility(null); setSavedMessage(""); }}>
        {!currentModel && <option value="" disabled>Sem modelos disponíveis</option>}
        {currentModel && !models.some((model) => model.id === currentModel) && <option value={currentModel} disabled>{currentModel} (não listado)</option>}
        {models.map((model) => <option key={model.id} value={model.id}>{model.name} · {model.id}{model.loaded ? "" : " · Por carregar"}</option>)}
      </Select>
      {ai.error && <small role="status">{ai.error}</small>}
      {modelError && <small role="alert">{modelError}</small>}
      {modelChanged && <small role="status">Modelo por guardar.</small>}
      {compatibility && <small role={compatibility.error ? "alert" : "status"}>{compatibility.text}</small>}
    </div>
    <div><label>Modelo de transcrição</label><strong>Faster Whisper Medium · PT/EN</strong></div>
    <div className="settings-meeting-fields wide">
    <div><label>Microfone</label><Select value={microphoneId} onChange={(event) => setMicrophoneId(event.target.value)}><option value="">Predefinido do Windows</option>{devices.map((device) => <option value={device.deviceId} key={device.deviceId}>{device.label || "Microfone"}</option>)}</Select></div>
    <div><label>Iniciar reunião automáticamente</label><Select aria-label="Iniciar reunião automáticamente" value={autoMeetingMode} onChange={(event) => setAutoMeetingMode(event.target.value)}><option value="off">Desligado</option><option value="scheduled">À hora marcada no calendário, mesmo sem entrar na chamada</option><option value="detected">Apenas quando detetada uma chamada Teams/Webex</option></Select></div>
    <div><label>Idioma pré-definido</label><Select aria-label="Idioma pré-definido" value={defaultLanguage} onChange={(event) => { setDefaultLanguage(event.target.value); setSavedMessage(""); }}><option value="pt">Português</option><option value="en">English</option></Select></div>
    </div>
    <div className="settings-limits wide"><label>Retenção máxima (dias)<input type="number" min="1" max="7" value={retentionDays} onChange={(event) => setRetentionDays(event.target.value)}/></label><label>Limite de áudio (GB)<input type="number" min="1" value={maxGb} onChange={(event) => setMaxGb(event.target.value)}/></label><label>Janela dos logs (horas)<input type="number" min="1" value={logHours} onChange={(event) => setLogHours(event.target.value)}/></label></div>
    <div className="wide"><label>Glossário de nomes, empresas e siglas</label><textarea value={glossary} onChange={(event) => setGlossary(event.target.value)} placeholder="Nomes e termos específicos das tuas reuniões"/></div>
    <label className="toggle"><input type="checkbox" checked={launchAtLogin} onChange={(event) => setLaunchAtLogin(event.target.checked)}/> Iniciar com o Windows</label><label className="toggle">
  <input type="checkbox" checked={keepDisplayAwake}
    onChange={(event) => setKeepDisplayAwake(event.target.checked)}/>
  Manter o ecrã ativo
</label><ActionButton className="save" onClick={save} disabled={busy || checkingCompatibility}>{busy && <Spinner/>}Guardar definições</ActionButton>{savedMessage && <p className="wide" role="status">{savedMessage}</p>}</article>;
}

export default function App() {
  const [meetingDetailOpen, setMeetingDetailOpen] = useState(false);
  const aiQuestionPanel = useRef(null);
  const ai = useAIAvailability();
  const [aiSetupOpen, setAISetupOpen] = useState(false);
  const aiStartupChecked = useRef(false);
  // Show the automatic notice once per launch, only after a valid health response.
  useEffect(() => {
    if (!ai.health || aiStartupChecked.current) return;
    aiStartupChecked.current = true;
    if (!ai.health.ai_available) setAISetupOpen(true);
  }, [ai.health]);
  const [view, setView] = useState("Hoje"), [tasks, setTasks] = useState([]), [taskSections, setTaskSections] = useState([]), [sessions, setSessions] = useState([]), [summaries, setSummaries] = useState([]), [logs, setLogs] = useState([]), [meetingCapture, setMeetingCapture] = useState(null), [activeListening, setActiveListening] = useState(null), [activeEnabled, setActiveEnabled] = useState(() => localStorage.getItem("activeListeningEnabled") !== "false"), [error, setError] = useState(""), [query, setQuery] = useState(""), [results, setResults] = useState(null), [chatAnswer, setChatAnswer] = useState(null), [notice, setNotice] = useState(""), [asking, setAsking] = useState(false), [dailyJob, setDailyJob] = useState(null), [dailyDate, setDailyDate] = useState(localDateValue), [captureBusy, setCaptureBusy] = useState(false), [microphoneId, setMicrophoneId] = useState(() => localStorage.getItem("microphoneDeviceId") || ""), [meetingTarget, setMeetingTarget] = useState(null), [meetingsKey, setMeetingsKey] = useState(0);
  const [projects, setProjects] = useState([]), [tags, setTags] = useState([]), [notes, setNotes] = useState([]), [participants, setParticipants] = useState([]);
  const [projectTarget, setProjectTarget] = useState(null);
  const [gitlabStatus, setGitlabStatus] = useState(null), [gitlabBusy, setGitlabBusy] = useState(false);
  const [projectFilter, setProjectFilter] = useState(""), [tagFilter, setTagFilter] = useState(""), [participantFilter, setParticipantFilter] = useState(""), [dateFrom, setDateFrom] = useState(""), [dateTo, setDateTo] = useState("");
  const [searchLoading, setSearchLoading] = useState(false), [loadingMore, setLoadingMore] = useState(false);
  const [repositoryRevision, setRepositoryRevision] = useState(0);
  const searchRequest = useRef(0), loadingMoreRequest = useRef(null);
  const searchParameters = useMemo(() => new URLSearchParams({
    q: query.trim(), project: projectFilter, tag: tagFilter, participant: participantFilter,
    date_from: dateFrom, date_to: dateTo, limit: "50",
  }).toString(), [query, projectFilter, tagFilter, participantFilter, dateFrom, dateTo]);
  const visibleResults = results?.searchKey === searchParameters ? results : null;
  const [taskTarget, setTaskTarget] = useState(null), [contentDetail, setContentDetail] = useState(null);
  const dashboardTaskScope = useRef(false);
  const [taskCreateOpen, setTaskCreateOpen] = useState(false);
  const [autoMeetingMode, setAutoMeetingMode] = useState(() => {
    const saved = localStorage.getItem("autoMeetingMode");
    return ["off", "scheduled", "detected"].includes(saved) ? saved : localStorage.getItem("autoMeetingEnabled") === "false" ? "off" : "detected";
  });
  const autoMeetingEnabled = autoMeetingMode === "detected";
  const [detectedMeetings, setDetectedMeetings] = useState({ calls: [], error: "" });
  const automaticMeetingState = useRef(null);
  automaticMeetingState.current = { mode: autoMeetingMode, enabled: autoMeetingEnabled, detected: detectedMeetings, recording: Boolean(meetingCapture), busy: captureBusy };
  const previousDetectionError = useRef("");
  const consumedMeetings = useRef(new Set()), captureTransition = useRef(false);
  const meetingEndNotice = useRef(null);
  const meetingEndAction = useRef(null);
  const [captureEndPrompt, setCaptureEndPrompt] = useState(null);
  const [automaticMeetingChoice, setAutomaticMeetingChoice] = useState(null);
  const pendingAutomaticStart = useRef(null), automaticStartSequence = useRef(0);
  const automaticStartHandler = useRef(null);
  const [automaticStartPrompt, setAutomaticStartPrompt] = useState(null);
  const trayCommandHandler = useRef(null), trayState = useRef(null);
  const [keepDisplayAwake, setKeepDisplayAwake] = useState(
    () => localStorage.getItem("keepDisplayAwake") === "true"
  ); 
  const activeController = useRef(null), activeStarting = useRef(false), activeStartPending = useRef(null), meetingStarting = useRef(false), activeRequested = useRef(activeEnabled);
  const answerRequest = useRef(0);
  const notificationState = useRef({ initialized: false, taskIds: new Set(), summaryIds: new Set() });
  const refreshError = useRef("");
  useEffect(() => {
    let cancelled = false;
    const receive = (state) => { if (!cancelled) setDetectedMeetings(state); };
    const unsubscribe = window.notetaker?.onMeetingDetection?.(receive);
    try { localStorage.setItem("autoMeetingMode", autoMeetingMode); localStorage.setItem("autoMeetingEnabled", String(autoMeetingEnabled)); }
    catch (error) { setError(`Não foi possível guardar a preferência de deteção: ${error.message}`); }
    const configured = window.notetaker?.setAutomaticMeetingMode
      ? window.notetaker.setAutomaticMeetingMode(autoMeetingMode)
      : window.notetaker?.setMeetingDetection?.(autoMeetingEnabled);
    configured?.then(receive).catch((error) => { if (!cancelled) setError(error.message); });
    return () => { cancelled = true; unsubscribe?.(); };
  }, [autoMeetingMode]);
  useEffect(() => {
    const previous = previousDetectionError.current;
    previousDetectionError.current = detectedMeetings.error;
    if (detectedMeetings.error) setError(detectedMeetings.error);
    // Recovery clears only the detector's own warning, preserving unrelated errors.
    else if (previous) setError((current) => current === previous ? "" : current);
  }, [detectedMeetings.error]);
  useEffect(() => {
    localStorage.setItem("keepDisplayAwake", String(keepDisplayAwake));
    window.notetaker?.setDisplayAwake(keepDisplayAwake);
  }, [keepDisplayAwake]);
  const refreshRequests = useRef(new Map()), dataVersions = useRef({}), refreshRound = useRef(0);
  const refresh = useCallback(async (only = null) => {
    const round = ++refreshRound.current;
    try {
      // A failed secondary endpoint must not discard successfully loaded projects.
      const endpoints = ["tasks", "sessions", "summaries", "active-listening-logs", "task-sections", "projects", "tags", "notes", "speakers", "gitlab", "notification-tasks"];
      const setters = [setTasks, setSessions, setSummaries, setLogs, setTaskSections, setProjects, setTags, setNotes, setParticipants, setGitlabStatus];
      const requested = Array.isArray(only) ? only : endpoints;
      if (Array.isArray(only)) for (const endpoint of requested) dataVersions.current[endpoint] = (dataVersions.current[endpoint] || 0) + 1;
      // Share pending reads and publish each result as it arrives, independently of slow services.
      const loaded = await Promise.allSettled(endpoints.map((endpoint, index) => {
        if (!requested.includes(endpoint)) return Promise.resolve(null);
        // Notifications always compare all origins, independently of the visible selection.
        const path = endpoint === "notification-tasks" || (endpoint === "tasks" && dashboardTaskScope.current) ? "/tasks/?repository_scope=all" : `/${endpoint}/`;
        const versionKey = endpoint === "notification-tasks" ? "tasks" : endpoint;
        const version = dataVersions.current[versionKey] || 0;
        // Keep notification reads separate so they never replace the visible task list.
        const requestKey = endpoint === "notification-tasks" ? "notification-tasks" : path;
        const pending = refreshRequests.current.get(requestKey);
        if (pending?.version === version) return pending.promise;
        const entry = { version };
        entry.promise = api(path).then((value) => {
          if (version !== (dataVersions.current[versionKey] || 0)) throw new DOMException("Leitura anterior a uma alteração confirmada.", "AbortError");
          setters[index]?.(value);
          return value;
        }).finally(() => { if (refreshRequests.current.get(requestKey) === entry) refreshRequests.current.delete(requestKey); });
        refreshRequests.current.set(requestKey, entry);
        return entry.promise;
      }));
      const failures = loaded.flatMap((result) => result.status === "rejected" && result.reason.name !== "AbortError" ? [result.reason.message] : []);
      if (failures.length) {
        refreshError.current = [...new Set(failures)].join(" ");
        setError(refreshError.current);
      } else if (!Array.isArray(only) && refreshError.current) {
        const recovered = refreshError.current;
        refreshError.current = "";
        setError((current) => current === recovered ? "" : current);
      }
      if (Array.isArray(only) || [loaded[1], loaded[2], loaded[10]].some((result) => result.status === "rejected")) return;
      const nextTasks = loaded[10].value, nextSessions = loaded[1].value, nextSummaries = loaded[2].value;
      const tracked = notificationState.current;
      if (round <= (tracked.round || 0)) return;
      tracked.round = round;
      // Remember previously seen tasks even if synchronization temporarily hides them.
      const nextTaskIds = new Set([...tracked.taskIds, ...nextTasks.map((task) => task.id)]);
      const nextSummaryIds = new Set(nextSummaries.map((summary) => summary.id));
      if (tracked.initialized) {
        const newSummaries = nextSummaries.filter((summary) => summary.kind === "meeting" && !tracked.summaryIds.has(summary.id));
        const newTasks = nextTasks.filter((task) => task.creation_source === "system" && !["done", "cancelled"].includes(task.status) && !tracked.taskIds.has(task.id));
        tracked.summaryIds = nextSummaryIds;
        tracked.taskIds = nextTaskIds;
        for (const summary of newSummaries) {
          const meeting = nextSessions.find((session) => session.id === summary.session);
          await window.notetaker?.notify({ title: "Resumo disponível", body: meeting?.title || "O resumo da reunião está pronto.", target: { kind: "summary", object_id: summary.id, meeting_id: summary.session } });
        }
        for (const task of newTasks) {
          await window.notetaker?.notify({ title: "Nova tarefa", body: task.title, target: { kind: "task", object_id: task.id } });
        }
      } else {
        tracked.initialized = true;
        tracked.summaryIds = nextSummaryIds;
        tracked.taskIds = nextTaskIds;
      }
    } catch (nextError) { setError(nextError.message); }
  }, []);  useEffect(() => { refresh(); }, [refresh]);
  // Apply acknowledged mutations immediately; older polling responses cannot undo them.
  const taskSaved = useCallback((task) => {
    dataVersions.current.tasks = (dataVersions.current.tasks || 0) + 1;
    // Keep the current repository scope; meeting-only tasks are updated in their detail.
    setTasks((items) => items.map((item) => item.id === task.id ? task : item));
  }, []);
  const noteSaved = useCallback((note) => {
    dataVersions.current.notes = (dataVersions.current.notes || 0) + 1;
    setNotes((items) => [note, ...items.filter((item) => item.id !== note.id)]);
  }, []);
  const noteDeleted = useCallback((id) => {
    dataVersions.current.notes = (dataVersions.current.notes || 0) + 1;
    setNotes((items) => items.filter((item) => item.id !== id));
  }, []);
  // Publishing confirmed organization edits also invalidates older polling reads.
  const projectSaved = useCallback((item) => {
    dataVersions.current.projects = (dataVersions.current.projects || 0) + 1;
    setProjects((items) => [...items.filter((existing) => existing.id !== item.id), item].sort((a, b) => a.name.localeCompare(b.name)));
  }, []);
  const tagSaved = useCallback((item) => {
    dataVersions.current.tags = (dataVersions.current.tags || 0) + 1;
    setTags((items) => [...items.filter((existing) => existing.id !== item.id), item].sort((a, b) => a.name.localeCompare(b.name)));
  }, []);
  const tagDeleted = useCallback((id) => {
    dataVersions.current.tags = (dataVersions.current.tags || 0) + 1;
    setTags((items) => items.filter((item) => item.id !== id));
  }, []);
  const meetingDeleted = useCallback((id) => {
    for (const endpoint of ["sessions", "tasks", "notes", "summaries", "speakers"]) dataVersions.current[endpoint] = (dataVersions.current[endpoint] || 0) + 1;
    setSessions((items) => items.filter((item) => item.id !== id));
  }, []);
  useEffect(() => {
    const changed = () => {
      searchRequest.current += 1; answerRequest.current += 1;
      setResults(null); setChatAnswer(null); setAsking(false);
      dashboardTaskScope.current = false; setTaskTarget(null);
      for (const endpoint of ["tasks", "gitlab"]) dataVersions.current[endpoint] = (dataVersions.current[endpoint] || 0) + 1;
      setRepositoryRevision((value) => value + 1); refresh();
    };
    window.addEventListener(REPOSITORIES_CHANGED, changed);
    return () => window.removeEventListener(REPOSITORIES_CHANGED, changed);
  }, [refresh]);
  useEffect(() => { const timer = setInterval(refresh, 5000); return () => clearInterval(timer); }, [refresh]);
  useEffect(() => { if (!notice) return undefined; const timer = setTimeout(() => setNotice(""), 30_000); return () => clearTimeout(timer); }, [notice]);
  // End only this job's processing notice, preserving newer unrelated notices.
  useEffect(() => {
    if (!dailyJob) return undefined;
    let cancelled = false;
    const clearProcessingNotice = () => setNotice((current) =>
      current === `A processar as reuniões e tarefas de ${formatCalendarDate(dailyJob.date)} localmente.` ? "" : current);
    const check = async () => {
      try {
        const job = await api(`/jobs/${dailyJob.id}/`);
        if (cancelled) return;
        if (job.status === "complete") {
          setDailyJob(null);
          setNotice(`Resumo de ${formatCalendarDate(dailyJob.date)} concluído.`);
          refresh();
        } else if (job.status === "failed") {
          setDailyJob(null);
          clearProcessingNotice();
          setError(job.error || "Não foi possível gerar o resumo diário.");
        }
      } catch (nextError) {
        if (cancelled) return;
        setDailyJob(null);
        clearProcessingNotice();
        setError(nextError.message);
      }
    };
    check();
    const timer = setInterval(check, 2000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [dailyJob, refresh]);
  useEffect(() => {
    let stopped = false, checking = false;
    const check = async () => {
      if (checking || stopped || !window.notetaker?.notify) return;
      checking = true;
      try {
        const due = await api("/reminders/due/");
        for (const reminder of due) {
          if (stopped) break;
          let claim;
          try {
            claim = await api(`/reminders/${reminder.id}/notified/`, { method: "POST", body: JSON.stringify({ scheduled_at: reminder.next_notify_at || reminder.remind_at }) });
            if (!claim.claimed) continue;
            const shown = !stopped && await window.notetaker.notify({ title: reminder.repeat_interval_minutes ? "Lembrete recorrente" : "Lembrete", body: reminder.task_title,
              target: { kind: "task", object_id: reminder.task, reminder_id: reminder.id, recurring: reminder.repeat_interval_minutes > 0, claimed_at: claim.notified_at } });
            if (!shown) throw new Error("Não foi possível apresentar a notificação do lembrete.");
          } catch (failure) {
            if (claim?.claimed) {
              try { await api(`/reminders/${reminder.id}/release/`, { method: "POST", body: JSON.stringify({ notified_at: claim.notified_at, scheduled_at: claim.scheduled_at }) }); }
              catch (releaseError) { if (!stopped) setError(`Não foi possível reagendar o aviso: ${releaseError.message}`); }
            }
            if (!stopped) setError(failure.message);
          }
        }
      } catch (failure) { if (!stopped) setError(failure.message); }
      finally { checking = false; }
    };
    check(); const timer = setInterval(check, 30000);
    return () => { stopped = true; clearInterval(timer); };
  }, []);
  const startActiveMode = useCallback(() => {
    if (activeController.current || activeStarting.current || meetingStarting.current) return activeStartPending.current;
    activeStarting.current = true;
    // Await the entire start/dispose operation before acquiring the meeting microphone.
    activeStartPending.current = (async () => {
      try {
        const controller = await startActiveListening((nextError) => setError(nextError.message), microphoneId);
        if (!activeRequested.current || meetingStarting.current) { await controller.stop(); return; }
        activeController.current = controller;
        setActiveListening(controller);
        window.notetaker?.setCaptureState("active-listening");
      } catch (nextError) { setError(nextError.message); }
      finally { activeStarting.current = false; activeStartPending.current = null; }
    })();
    return activeStartPending.current;
  }, [microphoneId]);
  const stopActiveMode = useCallback(async () => {
    await activeStartPending.current;
    const controller = activeController.current;
    activeController.current = null;
    if (controller) await controller.stop();
    setActiveListening(null);
  }, []);
  useEffect(() => {
    if (activeEnabled && !meetingCapture && !meetingStarting.current) startActiveMode();
  }, [activeEnabled, meetingCapture, startActiveMode]);
  const toggleActiveListening = async () => {
    if (captureTransition.current || captureBusy || meetingCapture) return;
    captureTransition.current = true;
    setError(""); setCaptureBusy(true);
    try {
      if (activeEnabled) {
        activeRequested.current = false;
        setActiveEnabled(false);
        localStorage.setItem("activeListeningEnabled", "false");
        await stopActiveMode();
        window.notetaker?.setCaptureState("paused");
      } else {
        activeRequested.current = true;
        setActiveEnabled(true);
        localStorage.setItem("activeListeningEnabled", "true");
        if (!meetingCapture) await startActiveMode();
      }
    }
    catch (nextError) { setError(nextError.message); }
    finally { captureTransition.current = false; setCaptureBusy(false); }
  };
  // The sidebar switch controls synchronization only; write permission stays in Settings.
  const toggleGitLab = async () => {
    if (gitlabBusy || !gitlabStatus) return;
    setGitlabBusy(true); setError("");
    try {
      const status = await api("/gitlab/", { method: "PATCH", body: JSON.stringify({ enabled: !gitlabStatus.enabled }) });
      setGitlabStatus(status);
      await refresh();
    } catch (nextError) { setError(nextError.message); }
    finally { setGitlabBusy(false); }
  };
  // Manual, detected and scheduled starts share one lock and the existing capture lifecycle.
  /** Scope cancellation to one request so old Windows actions cannot cancel a later start. */
  const cancelAutomaticStart = useCallback((requestId = null, userCancelled = false, startingScheduled = false) => {
    const pending = pendingAutomaticStart.current;
    if (!pending || (requestId && pending.requestId !== requestId)) return;
    clearTimeout(pending.timer);
    pendingAutomaticStart.current = null;
    setAutomaticStartPrompt(null);
    window.notetaker?.dismissCaptureStart?.(pending.requestId).catch((error) => console.warn(error.message));
    if (pending.calendar && !startingScheduled) window.notetaker?.dismissScheduledMeeting?.(pending.calendar.requestId).catch((error) => console.warn(error.message));
    if (userCancelled) setNotice("Início automático da gravação cancelado.");
  }, []);
  useEffect(() => () => cancelAutomaticStart(), [cancelAutomaticStart]);
  useEffect(() => { cancelAutomaticStart(); }, [autoMeetingMode, cancelAutomaticStart]);
  const [capturePhase, setCapturePhase] = useState("");
  // Apply confirmed recording state before background list reconciliation.
  const captureSessionSaved = (session) => {
    if (!session?.id) return;
    dataVersions.current.sessions = (dataVersions.current.sessions || 0) + 1;
    setSessions((items) => [session, ...items.filter((item) => item.id !== session.id)].sort((a, b) => new Date(b.started_at) - new Date(a.started_at)));
  };
  const toggleMeeting = async (detectedCall = null, fromTray = false, preparedSessionId = null, selectedOutlookId = null, calendar = null) => {
    if (captureTransition.current || captureBusy || ((detectedCall || preparedSessionId || calendar) && meetingCapture)) return;
    if (!detectedCall) cancelAutomaticStart();
    captureTransition.current = true;
    setError(""); setCaptureBusy(true);
    try {
      if (meetingCapture) {
        // Suppress reminders as soon as a manual stop begins, including uploads.
        meetingEndNotice.current = null;
        setCaptureEndPrompt(null);
        window.notetaker?.dismissCaptureReminder?.().catch(() => console.warn("Não foi possível retirar a notificação da gravação."));
        detectedMeetings.calls.forEach((call) => consumedMeetings.current.add(call.sessionId));
        const completed = await meetingCapture.stop(setCapturePhase);
        captureSessionSaved(completed);
        setMeetingCapture(null);
        refresh(["sessions", "summaries"]).catch((error) => setError(error.message));
        if (activeEnabled) await startActiveMode();
        else window.notetaker?.setCaptureState("paused");
      } else {
        // A scheduled occurrence needs its own native permit, not a detected call or manual click.
        if (calendar) {
          if (automaticMeetingState.current.mode !== "scheduled") return;
          await window.notetaker.authorizeScheduledMeeting(calendar.requestId);
          if (automaticMeetingState.current.mode !== "scheduled") throw new Error("O início agendado foi cancelado.");
          const prepared = await api(`/outlook/events/${calendar.event.id}/prepare/`, { method: "POST" });
          if (prepared.status !== "scheduled") throw new Error("Esta reunião já foi iniciada.");
          preparedSessionId = prepared.id;
        }
        // Resolve before stopping active listening or requesting capture permissions.
        if (detectedCall && !preparedSessionId) {
          const stillDetected = () => automaticMeetingState.current.enabled && !automaticMeetingState.current.detected.error && automaticMeetingState.current.detected.calls.some((call) => call.sessionId === detectedCall.sessionId && call.confirmed !== false);
          if (!stillDetected()) { setAutomaticMeetingChoice(null); return; }
          const candidates = await api(`/outlook/events/automatic-candidates/?${new URLSearchParams({ platform: detectedCall.id })}`);
          if (!stillDetected()) { setAutomaticMeetingChoice(null); return; }
          if (!Array.isArray(candidates)) throw new Error("Não foi possível identificar a reunião Outlook.");
          const candidate = selectedOutlookId ? candidates.find((event) => event.id === Number(selectedOutlookId)) : candidates.length === 1 ? candidates[0] : null;
          if (selectedOutlookId && !candidate) throw new Error("Esta reunião já não está disponível para iniciar. Atualiza o calendário e tenta novamente.");
          if (!candidate && candidates.length > 1) {
            setAutomaticMeetingChoice({ call: detectedCall, events: candidates, selectedId: String(candidates[0].id) });
            return;
          }
          if (candidate) {
            const prepared = await api(`/outlook/events/${candidate.id}/prepare/`, { method: "POST" });
            preparedSessionId = prepared.id;
            if (!stillDetected()) { setAutomaticMeetingChoice(null); return; }
          }
        }
        // Preserve the manual click before stopping active listening consumes its activation.
        if (activeEnabled && !detectedCall && !fromTray && !calendar && window.notetaker?.authorizeMeetingCapture) {
          await window.notetaker.authorizeMeetingCapture();
        }
        setAutomaticMeetingChoice(null);
        meetingStarting.current = true;
        await stopActiveMode();
        if (calendar && automaticMeetingState.current.mode !== "scheduled") throw new Error("O início agendado foi cancelado.");
        if (detectedCall && (!automaticMeetingState.current.enabled || automaticMeetingState.current.detected.error || !automaticMeetingState.current.detected.calls.some((call) => call.sessionId === detectedCall.sessionId && call.confirmed !== false))) throw new Error("A chamada deixou de estar confirmada. Podes iniciar a gravação manualmente.");
        const controller = await startCapture((nextError) => setError(nextError.message), microphoneId, Boolean(detectedCall) || Boolean(calendar) || fromTray || Boolean(activeEnabled && window.notetaker?.activateMeetingCapture), preparedSessionId);
        // Tray/button starts remain manual even if a call happens to be present.
        meetingEndNotice.current = { capture: controller, automatic: Boolean(detectedCall), lastNotifiedAt: 0 };
        setMeetingCapture(controller);
        captureSessionSaved(controller.session);
        refresh(["sessions"]).catch((error) => setError(error.message));
        window.notetaker?.setCaptureState("meeting");
        if (detectedCall) {
          setNotice(`Reunião iniciada automaticamente: ${preparedSessionId ? controller.session.title : detectedCall.name}.`);
        }
        if (calendar) setNotice(`Reunião iniciada à hora marcada: ${controller.session.title}.`);
      }
    } catch (nextError) {
      setError(nextError.message);
      meetingStarting.current = false;
      if (activeEnabled && !meetingCapture) await startActiveMode();
    } finally {
      if (calendar) window.notetaker?.dismissScheduledMeeting?.(calendar.requestId).catch((error) => console.warn(error.message));
      meetingStarting.current = false;
      captureTransition.current = false;
      setCaptureBusy(false);
      setCapturePhase("");
    }
  };
  // A stable subscription reads the latest handlers/state without stale closures.
  automaticStartHandler.current = toggleMeeting;
  // Calendar offers use the same cancellable countdown and capture lock as detected calls.
  useEffect(() => window.notetaker?.onScheduledMeeting?.((calendar) => {
    const dismiss = () => window.notetaker?.dismissScheduledMeeting?.(calendar.requestId).catch((error) => console.warn(error.message));
    const current = automaticMeetingState.current;
    if (current.mode !== "scheduled" || current.recording || current.busy || captureTransition.current || pendingAutomaticStart.current) { dismiss(); return; }
    const requestId = `calendar:${calendar.requestId}`;
    const scheduled = { requestId, calendar, call: { name: calendar.event.title }, timer: null };
    pendingAutomaticStart.current = scheduled;
    setAutomaticStartPrompt(scheduled);
    window.notetaker?.notify({ title: "Reunião agendada — a iniciar...", body: `${calendar.event.title}. Podes cancelar o início automático da gravação.`, target: { kind: "capture-start", request_id: requestId } }).catch((error) => setError(error.message));
    scheduled.timer = setTimeout(() => {
      if (pendingAutomaticStart.current !== scheduled) return;
      cancelAutomaticStart(requestId, false, true);
      const latest = automaticMeetingState.current;
      if (latest.mode !== "scheduled" || latest.recording || latest.busy || captureTransition.current) { dismiss(); return; }
      automaticStartHandler.current?.(null, false, null, null, calendar);
    }, 10_000);
  }), [cancelAutomaticStart]);
  trayState.current = { recording: Boolean(meetingCapture), listeningEnabled: activeEnabled, busy: captureBusy };
  trayCommandHandler.current = async (action) => {
    try {
      if (action === "start-meeting" && !meetingCapture) await toggleMeeting(null, true);
      else if (action === "stop-meeting" && meetingCapture) await toggleMeeting();
      else if (action === "toggle-listening" && !meetingCapture) await toggleActiveListening();
    } finally {
      // Acknowledge ignored/stale commands too, so the native menu cannot stay locked.
      window.notetaker?.setTrayState?.(trayState.current);
    }
  };
  useEffect(() => window.notetaker?.onTrayCommand?.((action) => trayCommandHandler.current?.(action)), []);
  useEffect(() => {
    window.notetaker?.setTrayState?.(trayState.current);
  }, [meetingCapture, activeEnabled, captureBusy]);
  useEffect(() => {
    const pending = pendingAutomaticStart.current;
    if (pending && !pending.calendar && (!autoMeetingEnabled || detectedMeetings.error || meetingCapture || !detectedMeetings.calls.some((call) => call.sessionId === pending.call.sessionId && call.confirmed !== false))) cancelAutomaticStart();
    if (!autoMeetingEnabled || detectedMeetings.error) return;
    // Cancellation consumes one detected session, never the entire Teams/Webex client.
    const present = new Set(detectedMeetings.calls.map((call) => call.sessionId));
    for (const id of consumedMeetings.current) { if (!present.has(id)) consumedMeetings.current.delete(id); }
    if (meetingCapture) {
      present.forEach((id) => consumedMeetings.current.add(id));
      return;
    }
    if (captureBusy || captureTransition.current || pendingAutomaticStart.current) return;
    const next = detectedMeetings.calls.find((call) => call.confirmed !== false && !consumedMeetings.current.has(call.sessionId));
    if (!next) return;
    // Consume before awaiting: errors and manual stops must not cause restart loops.
    present.forEach((id) => consumedMeetings.current.add(id));
    const requestId = `${Date.now()}-${++automaticStartSequence.current}`;
    const scheduled = { requestId, call: next, timer: null };
    pendingAutomaticStart.current = scheduled;
    setAutomaticStartPrompt(scheduled);
    window.notetaker?.notify({ title: "Reunião detetada — a iniciar...", body: `${next.name}. Podes cancelar o início automático da gravação.`, target: { kind: "capture-start", request_id: requestId } }).catch((error) => setError(error.message));
    // Keep this deadline independent of detector re-renders. No meeting is created before it.
    scheduled.timer = setTimeout(() => {
      if (pendingAutomaticStart.current !== scheduled) return;
      const current = automaticMeetingState.current;
      cancelAutomaticStart(requestId);
      if (!current.enabled || current.detected.error || current.recording || current.busy || captureTransition.current || !current.detected.calls.some((call) => call.sessionId === next.sessionId && call.confirmed !== false)) return;
      automaticStartHandler.current?.(next);
    }, 10_000);
  }, [autoMeetingEnabled, detectedMeetings, meetingCapture, captureBusy, cancelAutomaticStart]);
  useEffect(() => {
    if (automaticMeetingChoice && (!autoMeetingEnabled || detectedMeetings.error || meetingCapture || !detectedMeetings.calls.some((call) => call.sessionId === automaticMeetingChoice.call.sessionId))) setAutomaticMeetingChoice(null);
  }, [automaticMeetingChoice, autoMeetingEnabled, detectedMeetings, meetingCapture]);
  // Native actions are tied to a session, and rechecked against the latest state.
  meetingEndAction.current = async (action) => {
    const tracked = meetingEndNotice.current;
    if (!tracked?.automatic || tracked.capture !== meetingCapture ||
        action.meeting_id !== meetingCapture?.session.id ||
        !autoMeetingEnabled || detectedMeetings.error || detectedMeetings.calls.length ||
        captureBusy || captureTransition.current) return;
    tracked.lastNotifiedAt = Date.now();
    setCaptureEndPrompt(null);
    window.notetaker?.dismissCaptureReminder?.().catch(() => console.warn("Não foi possível retirar a notificação da gravação."));
    if (action.action === "stop") await toggleMeeting();
  };
  useEffect(() => window.notetaker?.onNotificationAction?.((action) => {
    if (action.kind === "capture-start") {
      if (action.action === "cancel") cancelAutomaticStart(action.request_id, true);
      return;
    }
    if (action.kind === "task-reminder") {
      if (action.error) setError(action.error);
      else { setNotice("Lembrete silenciado."); refresh(); }
      return;
    }
    if (action.kind === "capture-reminder") {
      meetingEndAction.current?.(action).catch(() => setError("Não foi possível responder à notificação. Usa Terminar reunião para parar a gravação."));
    }
  }), []);
  // The detector requires 30 seconds of confirmed absence. Ignoring or declining
  // never stops capture; one deadline survives the detector's frequent updates.
  useEffect(() => {
    const tracked = meetingEndNotice.current;
    if (!meetingCapture || !tracked?.automatic || tracked.capture !== meetingCapture ||
        !autoMeetingEnabled || detectedMeetings.error || detectedMeetings.calls.length) {
      if (tracked) tracked.lastNotifiedAt = 0;
      setCaptureEndPrompt(null);
      window.notetaker?.dismissCaptureReminder?.().catch(() => setError("Não foi possível atualizar a notificação da gravação."));
      return;
    }
    const check = () => {
      if (captureBusy || captureTransition.current || meetingEndNotice.current !== tracked) return;
      if (tracked.lastNotifiedAt && Date.now() - tracked.lastNotifiedAt < 5 * 60_000) return;
      tracked.lastNotifiedAt = Date.now();
      const meetingId = meetingCapture.session.id;
      setCaptureEndPrompt(meetingId);
      window.notetaker?.notify({ title: "A chamada terminou", body: "Queres parar a gravação?", target: { kind: "capture-reminder", meeting_id: meetingId } })
        .catch(() => setError("Não foi possível mostrar a notificação. Podes responder ao alerta na aplicação."));
    };
    check();
    const timer = setInterval(check, 5000);
    return () => clearInterval(timer);
  }, [autoMeetingEnabled, detectedMeetings, meetingCapture, captureBusy]);
  useEffect(() => {
    answerRequest.current += 1; setChatAnswer(null);
    const requestId = ++searchRequest.current;
    loadingMoreRequest.current = null;
    setResults(null); setLoadingMore(false);
    const parameters = new URLSearchParams(searchParameters);
    if (!["q", "project", "tag", "participant", "date_from", "date_to"].some((key) => parameters.get(key))) {
      setSearchLoading(false); return undefined;
    }
    setSearchLoading(true);
    const timer = setTimeout(async () => {
      try {
        const nextResults = await api(`/search/?${searchParameters}&offset=0`);
        if (requestId === searchRequest.current) setResults({ ...nextResults, searchKey: searchParameters });
      } catch (nextError) {
        if (requestId === searchRequest.current) setError(nextError.message);
      } finally {
        if (requestId === searchRequest.current) setSearchLoading(false);
      }
    }, 250);
    return () => { searchRequest.current += 1; clearTimeout(timer); };
  }, [searchParameters, repositoryRevision]);
  // Append only to the same query/filter generation; stale page responses are ignored.
  const loadMoreSearch = async () => {
    if (!visibleResults?.has_more || searchLoading || loadingMoreRequest.current) return;
    const requestId = searchRequest.current;
    const token = {};
    loadingMoreRequest.current = token; setLoadingMore(true);
    try {
      const nextResults = await api(`/search/?${searchParameters}&offset=${visibleResults.next_offset}`);
      if (requestId !== searchRequest.current) return;
      setResults((current) => {
        if (current?.searchKey !== searchParameters) return current;
        const seen = new Set(current.sources.map((source) => source.id));
        return { ...nextResults, searchKey: searchParameters,
          sources: [...current.sources, ...nextResults.sources.filter((source) => !seen.has(source.id))] };
      });
    } catch (nextError) {
      if (requestId === searchRequest.current) setError(nextError.message);
    } finally {
      if (loadingMoreRequest.current === token) {
        loadingMoreRequest.current = null; setLoadingMore(false);
      }
    }
  };
  const ask = async () => {
    if (!query.trim()) return;
    const requestId = ++answerRequest.current;
    setAsking(true);
    try {
      const answer = await api("/chat/", { method: "POST", body: JSON.stringify({ question: query.trim(), project: projectFilter, tag: tagFilter, participant: participantFilter, date_from: dateFrom, date_to: dateTo }) });
      if (requestId === answerRequest.current) setChatAnswer(answer);
    } catch (nextError) { if (requestId === answerRequest.current) setError(nextError.message); }
    finally { setAsking(false); }
  };
  // Resolve live content before navigation, including deleted notification targets.
  const openSource = useCallback(async (source) => {
    try {
      // The native click has already opened the app; the stop button is global.
      if (["capture-reminder", "capture-start"].includes(source.kind)) return;
      if (source.kind === "outlook") {
        const event = await api(`/outlook/events/${source.object_id}/`);
        setProjectFilter(""); setTagFilter("");
        setMeetingTarget(event.session ? { meetingId: event.session, notes: true, nonce: Date.now() } : { outlookEventId: event.id, nonce: Date.now() });
        setView("Reuniões"); setContentDetail(null); return;
      }
      if (source.kind === "summary" && source.object_id) await api(`/summaries/${source.object_id}/`);
      if (source.kind === "note" && source.meeting_id) await api(`/notes/${source.object_id}/`);
      if (source.kind === "segment" && source.segment_id) await api(`/segments/${source.segment_id}/`);
      if (source.kind === "project") {
        const project = await api(`/projects/${source.object_id}/`);
        setProjects((items) => [...items.filter((item) => item.id !== project.id), project].sort((a, b) => a.name.localeCompare(b.name)));
        setProjectTarget({ id: project.id, nonce: Date.now() }); setView("Projetos"); setContentDetail(null);
      } else if (source.kind === "task") {
        const task = await api(`/tasks/${source.object_id}/`);
        setProjectFilter(""); setTagFilter("");
        setTasks((items) => [...items.filter((item) => item.id !== task.id), task]);
        dataVersions.current.tasks = (dataVersions.current.tasks || 0) + 1;
        dashboardTaskScope.current = Boolean(source.fromDashboard);
        setTaskTarget({ id: task.id, nonce: Date.now(), fromDashboard: Boolean(source.fromDashboard) }); setView("Tarefas"); setContentDetail(null);
      } else if (source.kind === "note" && !source.meeting_id) {
        const note = await api(`/notes/${source.object_id}/`);
        setContentDetail(note); setView("Notas");
      } else if (source.meeting_id) {
        await api(`/sessions/${source.meeting_id}/`);
        setMeetingTarget({ meetingId: source.meeting_id, segmentId: source.segment_id, noteId: source.kind === "note" ? source.object_id : null, nonce: Date.now() });
        setView("Reuniões"); setContentDetail(null);
      } else setNotice("O conteúdo associado já não está disponível.");
    } catch (nextError) {
      if (nextError.status === 404) setNotice("O conteúdo associado já não está disponível.");
      else setError(`Não foi possível abrir o conteúdo: ${nextError.message}`);
    }
  }, []);
  useEffect(() => window.notetaker?.onNotificationOpen(openSource), [openSource]);
  const selectView = (nextView) => {
    if (dashboardTaskScope.current) dataVersions.current.tasks = (dataVersions.current.tasks || 0) + 1;
    dashboardTaskScope.current = false;
    setTaskTarget(null); setContentDetail(null);
    if (nextView === "Projetos") setProjectTarget(null);
    if (nextView !== view) setTaskCreateOpen(false);
    if (nextView === "Reuniões") { setMeetingTarget(null); setMeetingsKey((value) => value + 1); }
    setView(nextView);
  };
  const generateDaily = async (date) => {
    // Start with a clean status so an earlier failure does not accompany a new job.
    setError("");
    setNotice("");
    try {
      const job = await api("/summaries/generate_daily/", { method: "POST", body: JSON.stringify({ date }) });
      setDailyJob({ id: job.job_id, date: job.summary_date });
      setNotice(`A processar as reuniões e tarefas de ${formatCalendarDate(job.summary_date)} localmente.`);
    } catch (nextError) { setError(nextError.message); }
  };
  const generateSelectedDaily = (event) => {
    event.preventDefault();
    if (!dailyDate) return;
    event.currentTarget.closest("details")?.removeAttribute("open");
    generateDaily(dailyDate);
  };
  const organizationTasks = tasks.filter((item) => matchesOrganization(item, projectFilter, tagFilter, sessions, true));
  const organizationSessions = sessions.filter((item) => matchesOrganization(item, projectFilter, "", []));
  const taskProps = { gitlabStatus: taskTarget?.fromDashboard ? { ...gitlabStatus, selected_repository_ids: null } : gitlabStatus, sections: taskSections, refresh, onTaskSaved: taskSaved, onError: setError, projects, tags, sessions, onOpenSource: openSource, targetId: taskTarget?.id, targetKey: taskTarget?.nonce };
  // Creation time controls freshness; summary_date identifies the day being summarized.
  const dailySummaries = useMemo(() => summaries.filter((item) => item.kind === "daily")
    .sort((left, right) => (Date.parse(right.created_at) || 0) - (Date.parse(left.created_at) || 0) || right.id - left.id), [summaries]);
  const todayKey = localDateValue();
  const latestDaily = dailySummaries.find((item) => item.created_at && !Number.isNaN(Date.parse(item.created_at)) && localDateValue(new Date(item.created_at)) === todayKey);
  const activeOrganizationFilterCount = [projectFilter, ...(view === "Reuniões" ? [] : [tagFilter]), ...(view === "Pesquisa" ? [participantFilter, dateFrom, dateTo] : [])].filter(Boolean).length + (gitlabStatus?.selected_repository_ids != null ? 1 : 0);
  const organizationFilters = <>
      <div className="search-filters">
      <label>Projeto<Select value={projectFilter} onChange={(event) => setProjectFilter(event.target.value)}><option value="">Todos</option>{projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></label>
      {view !== "Reuniões" && <label>Etiqueta<Select value={tagFilter} onChange={(event) => setTagFilter(event.target.value)}><option value="">Todas</option>{tags.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></label>}
      {view === "Pesquisa" && <><label>Participante<Select value={participantFilter} onChange={(event) => setParticipantFilter(event.target.value)}><option value="">Todos</option>{participants.map((item) => <option key={item.id} value={item.id}>{item.label} · {sessions.find((session) => session.id === item.session)?.title || "Reunião"}</option>)}</Select></label><label>Desde<DatePicker label="Desde" value={dateFrom} onChange={(event) => setDateFrom(event.target.value)}/></label><label>Até<DatePicker label="Até" value={dateTo} min={dateFrom} onChange={(event) => setDateTo(event.target.value)}/></label></>}
      <ActionButton type="button" className="text-button" onClick={async () => {
        setProjectFilter(""); setTagFilter(""); setParticipantFilter(""); setDateFrom(""); setDateTo("");
        if (view === "Tarefas" && gitlabStatus?.selected_repository_ids != null) {
          try { publishRepositories(await api("/gitlab/repositories/", { method: "PATCH", body: JSON.stringify({ selected_ids: null }) })); }
          catch (error) { setError(error.message); }
        }
      }}>Limpar filtros</ActionButton>
    </div>  </>;
  return <main className="shell"><AISetupGuide {...ai} open={aiSetupOpen} onClose={() => setAISetupOpen(false)}/><aside><div className="brand"><img className="brand-mark" src={nexusSymbol} alt=""/><strong>Nexus AI</strong></div><nav>{VIEWS.map((item) => <ActionButton className={view === item ? "active" : ""} onClick={() => selectView(item)} key={item}>{item}</ActionButton>)}</nav><div className="sidebar-controls">
      <ActionButton type="button" className="sidebar-control" role="switch" aria-label="Escuta ativa" aria-checked={activeEnabled} disabled={captureBusy || Boolean(meetingCapture)} onClick={toggleActiveListening} title={meetingCapture ? "Reunião em curso" : activeListening ? "Escuta ativa" : "Captura pausada"}>
        <span aria-hidden="true" className={activeListening || meetingCapture ? "live-dot" : "idle-dot"}/><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8"/></svg><span className="sidebar-control-label">{meetingCapture ? "Reunião em curso" : "Escuta ativa"}</span><span aria-hidden="true" className="sidebar-toggle"/>
      </ActionButton>
      <ActionButton type="button" className="sidebar-control" role="switch" aria-label="Sincronização GitLab" aria-checked={Boolean(gitlabStatus?.enabled)} disabled={gitlabBusy || !gitlabStatus || (!gitlabStatus.enabled && !gitlabStatus.has_token)} onClick={toggleGitLab} title={gitlabStatus?.error || (!gitlabStatus?.has_token ? "Configura o token GitLab nas Definições." : gitlabStatus.enabled ? "Sincronização GitLab ativa" : "Sincronização GitLab desativada")}>
        <span aria-hidden="true" className={gitlabStatus?.enabled && gitlabStatus.has_token && !gitlabStatus.error ? "live-dot" : "idle-dot"}/><span aria-hidden="true"><GitLabIcon/></span><span className="sidebar-control-label">GitLab</span><span aria-hidden="true" className="sidebar-toggle"/>
      </ActionButton>
      <AppVersion/>
    </div></aside><section className={`content ${view === "Hoje" ? "today-page" : ""}`}>{!(view === "Reuniões" && meetingDetailOpen) && <header><div className="header-title"><p className="eyebrow">LOCAL · PRIVADO</p><h1>{view}</h1></div><div className="header-question"><AIQuestionBar onOpenSource={openSource} panelContainer={aiQuestionPanel}/></div><div className="header-actions"><div className="daily-summary-button"><ActionButton onClick={() => generateDaily(localDateValue())} disabled={Boolean(dailyJob)}>{dailyJob && <Spinner/>}Resumo do dia</ActionButton><DailySummaryPicker summaries={dailySummaries.slice(0, 5)} date={dailyDate} onDateChange={setDailyDate} busy={Boolean(dailyJob)} onGenerate={generateSelectedDaily}/></div><ActionButton className={`capture ${meetingCapture ? "active" : ""}`} onClick={() => toggleMeeting()} disabled={captureBusy}>{captureBusy && <Spinner/>}{capturePhase || (meetingCapture ? "Terminar reunião" : "Iniciar reunião")}</ActionButton></div></header>}
    <div ref={aiQuestionPanel} hidden={view === "Reuniões" && meetingDetailOpen}/>
    {capturePhase && <div className="notice" role="status">{capturePhase}</div>}
    {automaticStartPrompt && <div className="notice capture-end-prompt" role="status"><span>{automaticStartPrompt.calendar ? "Reunião agendada" : "Reunião detetada"} — a iniciar... · {automaticStartPrompt.call.name}</span><ActionButton type="button" onClick={() => cancelAutomaticStart(automaticStartPrompt.requestId, true)}>Cancelar gravação</ActionButton></div>}
    {automaticMeetingChoice && <div className="notice capture-end-prompt" role="status"><label>Existem várias reuniões Outlook possíveis. Qual estás a iniciar?<Select aria-label="Reunião Outlook para a gravação automática" value={automaticMeetingChoice.selectedId} disabled={captureBusy} onChange={(event) => setAutomaticMeetingChoice((current) => current && ({ ...current, selectedId: event.target.value }))}>{automaticMeetingChoice.events.map((event) => <option key={event.id} value={event.id}>{event.title} · {formatDateTime(event.starts_at)}</option>)}</Select></label><ActionButton type="button" disabled={captureBusy || !autoMeetingEnabled || Boolean(detectedMeetings.error) || !detectedMeetings.calls.some((call) => call.sessionId === automaticMeetingChoice.call.sessionId)} onClick={() => toggleMeeting(automaticMeetingChoice.call, false, null, automaticMeetingChoice.selectedId)}>Iniciar nesta reunião</ActionButton><ActionButton type="button" disabled={captureBusy} onClick={() => setAutomaticMeetingChoice(null)}>Cancelar</ActionButton></div>}
    {captureEndPrompt !== null && <div className="notice capture-end-prompt" role="alert">
      <span>A chamada terminou. Queres parar a gravação?</span>
      <ActionButton disabled={captureBusy} onClick={() => meetingEndAction.current?.({ meeting_id: captureEndPrompt, action: "stop" })}>Sim</ActionButton>
      <ActionButton disabled={captureBusy} onClick={() => meetingEndAction.current?.({ meeting_id: captureEndPrompt, action: "continue" })}>Não</ActionButton>
    </div>}
    {error && <div className="error">{error}<ActionButton onClick={() => setError("")}>×</ActionButton></div>}{notice && <div className="notice">{notice}<ActionButton onClick={() => setNotice("")}>×</ActionButton></div>}
    {view === "Pesquisa" && <div className="task-visible-filters">{organizationFilters}</div>}
    {view === "Notas" && <Notes notes={notes} sessions={sessions} projects={projects} onSaved={noteSaved} onDeleted={noteDeleted} refresh={() => refresh(["notes"])} onError={setError} onOpenSource={openSource} targetId={contentDetail?.id} OrganizationMenu={OrganizationMenu}/>}
    {view === "Projetos" && <Projects target={projectTarget} taskProps={taskProps} projects={projects} tags={tags} sessions={sessions} tasks={tasks} notes={notes} summaries={summaries} refresh={refresh} onError={setError} onOpen={openSource} onProjectSaved={projectSaved} onTagSaved={tagSaved} onTagDeleted={tagDeleted}/>}
    {view === "Hoje" && <TodayDashboard projects={projects} tags={tags} sessions={sessions} gitlabStatus={gitlabStatus} onOpen={openSource} onError={setError} onShowTasks={() => selectView("Tarefas")}/>}
    {view === "Tarefas" && <TaskList {...taskProps} initialFilter="mine" settingsFilters={organizationFilters} activeFilterCount={activeOrganizationFilterCount} tasks={organizationTasks} showSections createOpen={taskCreateOpen} onCreateOpenChange={setTaskCreateOpen}/>} {view === "Hoje" && latestDaily && <details className="card today-daily-summary"><summary>Resumo do dia</summary><SummaryCard summary={latestDaily} title={latestDaily.summary_date ? `Resumo de ${formatCalendarDate(latestDaily.summary_date)}` : "Resumo mais recente"}/></details>} {view === "Reuniões" && <Meetings onNoteSaved={noteSaved} onNoteDeleted={noteDeleted} onMeetingDeleted={meetingDeleted} onStopMeeting={() => toggleMeeting()} filters={organizationFilters} onDetailChange={setMeetingDetailOpen} captureBusy={captureBusy} recording={Boolean(meetingCapture)} onStartMeeting={(id) => toggleMeeting(null, false, id)} onOpenProject={(id) => openSource({ kind: "project", object_id: id })} tasks={tasks} taskProps={taskProps} projects={projects} tags={tags} key={meetingsKey} sessions={organizationSessions} refresh={refresh} onError={setError} target={meetingTarget} onNotice={setNotice}/>} {view === "Pesquisa" && <><div className="search"><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Pesquisar ou perguntar sobre as reuniões…"/><ActionButton type="button" onClick={ask} disabled={asking}>{asking && <Spinner/>}{asking ? "A pensar…" : "Pesquisa de IA"}</ActionButton></div>{contentDetail && <article className="card"><h3>{contentDetail.title || "Nota pessoal"}</h3><p>{contentDetail.body}</p><OrganizationMenu item={contentDetail} projects={projects} tags={tags} onSave={async (changes) => {
      try { const saved = await api(`/notes/${contentDetail.id}/`, { method: "PATCH", body: JSON.stringify(changes) }); setContentDetail(saved); noteSaved(saved); refresh(["notes"]).catch((error) => setError(error.message)); }
      catch (nextError) { setError(nextError.message); }
    }}/><ActionButton onClick={() => setContentDetail(null)}>Fechar</ActionButton></article>}{chatAnswer && <article className="card answer"><h3>Resposta</h3><p>{chatAnswer.answer}</p>{chatAnswer.warning && <small>{chatAnswer.warning}</small>}<ReferenceInfo label="Fontes da resposta">{chatAnswer.sources?.length ? <span className="answer-sources">{chatAnswer.sources.map((source) => <ActionButton key={source.id} onClick={() => openSource(source)}><span>{source.meeting_title} · {source.speaker}</span><small>{source.text}</small></ActionButton>)}</span> : <span className="reference-text">Sem evidência suficiente.</span>}</ReferenceInfo></article>}{searchLoading && <p role="status">A pesquisar…</p>}{visibleResults && <div className="card-list search-results">{visibleResults.sources?.length ? visibleResults.sources.map((source) => <ActionButton className="card search-result" key={source.id} onClick={() => openSource(source)}><div className="search-result-meta"><span>{{segment: "Transcrição", summary: "Resumo", note: "Nota", task: "Tarefa", session: "Reunião"}[source.kind]}</span><span>{source.title || source.meeting_title}</span></div><p>{source.text}</p></ActionButton>) : <div className="empty">Não foram encontrados resultados locais.</div>}{visibleResults.has_more && <ActionButton type="button" className="secondary-action" onClick={loadMoreSearch} disabled={loadingMore} aria-busy={loadingMore}>{loadingMore && <Spinner/>}{loadingMore ? "A carregar…" : "Ver mais"}</ActionButton>}</div>}</>} {view === "Definições" && <Settings ai={ai} onOpenAISetup={() => setAISetupOpen(true)} microphoneId={microphoneId} setMicrophoneId={setMicrophoneId}
  keepDisplayAwake={keepDisplayAwake} setKeepDisplayAwake={setKeepDisplayAwake} autoMeetingMode={autoMeetingMode} setAutoMeetingMode={setAutoMeetingMode} onError={setError}/>} {view === "Definições" && <><OutlookSettings onError={setError}/><GitLabSettings onError={setError} refresh={refresh}/></>} {view === "Logs" && <ListeningLogs logs={logs}/>}</section></main>;
}
