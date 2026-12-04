import { formatDate, formatDateTime } from "./dates";
import ActionButton from "./ActionButton";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { CalendarGrid } from "./DateTimePicker";
import Select from "./Select";

const RESPONSES = { organizer: "Organizador", accepted: "Aceite", tentativelyAccepted: "Aceite provisoriamente", declined: "Recusada", notResponded: "Resposta pendente", none: "Sem resposta disponível" };
const REMINDERS = [[1440, "1 dia antes"], [240, "4 horas antes"], [120, "2 horas antes"], [60, "1 hora antes"], [30, "30 minutos antes"], [15, "15 minutos antes"], [10, "10 minutos antes"], [5, "5 minutos antes"], [0, "Na hora"]];

/** Use the same explicit join action everywhere, including cached Webex invitations. */
export function MeetingLink({ event }) {
  const [linkError, setLinkError] = useState("");
  if (!event?.details?.join_url) return null;
  return <><a className="meeting-link-button" aria-label="Entrar na reunião" title="Entrar na reunião" href={event.details.join_url} target="_blank" rel="noopener noreferrer" onClick={async (click) => {
    click.stopPropagation();
    if (!window.notetaker?.openOutlookMeeting) return;
    click.preventDefault(); setLinkError("");
    try { await window.notetaker.openOutlookMeeting(event.id); }
    catch (failure) { setLinkError(failure.message); }
  }}>Entrar na reunião</a>{linkError && <span className="meeting-link-error" role="alert">{linkError}</span>}</>;
}

function ResponseBadge({ response }) {
  if (!response || response === "organizer") return null;
  return <span className={`response-badge response-${response}`}>{RESPONSES[response] || RESPONSES.none}</span>;
}

function EventBadges({ event }) {
  if (!event.recurring && (!event.details?.response || event.details.response === "organizer") && event.available !== false) return null;
  return <div className="outlook-event-badges">{event.recurring && <span className="recurrence-badge recurring" title={event.series_associated ? "Associação local a uma série" : "Série identificada no Outlook"}>↻ Recorrente</span>}<ResponseBadge response={event.details?.response}/>{event.available === false && <span className="response-badge">Indisponível no Outlook</span>}</div>;
}

/** Display only metadata returned by Outlook; invitation responses are never changed here. */
export function OutlookEventInfo({ event, expanded = false, recurring = false }) {
  if (!event) return recurring ? <div className="outlook-event-meta-row"><div className="outlook-event-meta-actions"><span className="recurrence-badge recurring" title="Associação local a uma série">↻ Recorrente</span></div></div> : null;
  const details = event.details || {};
  const hasActions = event.recurring || (details.response && details.response !== "organizer") || event.available === false || details.join_url;
  return <div className="outlook-event-info">
    {(details.location || hasActions) && <div className="outlook-event-meta-row">
      {details.location && <p>Sala / local: {details.location}</p>}
      {hasActions && <div className="outlook-event-meta-actions"><EventBadges event={event}/><MeetingLink event={event}/></div>}
    </div>}
    {expanded && <>
      <details className="outlook-disclosure outlook-invitees"><summary>Participantes ({details.attendees?.length || 0})</summary>
        {(details.organizer?.name || details.organizer?.email) && <p>Organizador: {details.organizer.name || details.organizer.email}{details.organizer.name && details.organizer.email && ` · ${details.organizer.email}`}</p>}
        {(details.attendees || []).map((person, index) => <div className="participant-row" key={`${person.email}-${index}`}><div><strong>{person.name || person.email || "Participante"}</strong>{person.email && <small>{person.email}</small>}</div><div className="outlook-event-badges">{person.type === "resource" && <small>Sala / recurso</small>}<ResponseBadge response={person.response}/></div></div>)}
      </details>
    </>}
  </div>;
}

/** Configure two local reminder slots without granting calendar write permissions. */
export function OutlookNotifications({ event, onSaved, onError }) {
  const [values, setValues] = useState(["5", "0"]), [scope, setScope] = useState("occurrence"), [busy, setBusy] = useState(false), [notice, setNotice] = useState("");
  const schedule = JSON.stringify(event?.notification_minutes || []);
  useEffect(() => { setValues([0, 1].map((index) => event?.notification_minutes?.[index] == null ? "" : String(event.notification_minutes[index]))); setScope("occurrence"); setNotice(""); }, [event?.id, schedule]);
  if (!event) return null;
  const save = async (formEvent) => {
    formEvent.preventDefault();
    if (busy) return;
    setBusy(true); setNotice("");
    try { await api(`/outlook/events/${event.id}/notifications/`, { method: "POST", body: JSON.stringify({ minutes: values.filter((value) => value !== "").map(Number), scope }) }); await onSaved(); setNotice("Avisos guardados."); }
    catch (failure) { onError(failure.message); }
    finally { setBusy(false); }
  };
  return <details className="outlook-disclosure outlook-notifications"><summary>Notificações</summary><form className="meeting-notification-settings" onSubmit={save}>
    <p>Até dois avisos por reunião. Requer a aplicação aberta, mesmo minimizada.</p>
    {event.all_day ? <p>Eventos de dia inteiro não emitem avisos com hora marcada.</p> : <>
      <div className="meeting-notification-fields">{values.map((value, index) => <label key={index}>Aviso {index + 1}<Select aria-label={`Antecedência do aviso ${index + 1}`} disabled={busy} value={value} onChange={(change) => setValues((current) => current.map((item, slot) => slot === index ? change.target.value : item))}><option value="">Sem aviso</option>{REMINDERS.map(([minutes, label]) => <option key={minutes} value={minutes} disabled={values[1 - index] === String(minutes)}>{label}</option>)}</Select></label>)}
      {event.recurring && <label>Aplicar a<Select value={scope} disabled={busy} onChange={(change) => setScope(change.target.value)}><option value="occurrence">Só esta reunião</option><option value="series">Toda a série</option></Select></label>}</div>
      {scope === "series" && <p>Substitui os avisos de todas as ocorrências e aplica-se às próximas reuniões da série.</p>}
      <ActionButton type="submit" disabled={busy}>{busy ? "A guardar…" : "Guardar avisos"}</ActionButton>
    </>}{notice && <p role="status">{notice}</p>}
  </form></details>;
}

/** Associate any local meeting to a cached Outlook series without editing calendar data. */
export function MeetingSeriesPicker({ meeting, onSaved, onError, disabled }) {
  const [series, setSeries] = useState([]), [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState(""), [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setLoading(true); setError("");
    api("/outlook/series/", { signal: controller.signal }).then((items) => { if (!controller.signal.aborted) setSeries(items); })
      .catch((failure) => { if (!controller.signal.aborted) setError(failure.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [meeting.id, revision]);
  const save = async (value) => {
    setBusy(true);
    try { await api(`/sessions/${meeting.id}/`, { method: "PATCH", body: JSON.stringify({ recurring_series: value ? Number(value) : null }) }); await onSaved(); }
    catch (failure) { onError(failure.message); }
    finally { setBusy(false); }
  };
  return <div className="meeting-series-picker"><label>Série recorrente<Select aria-label="Associar reunião a uma série recorrente" value={meeting.recurring_series || ""} disabled={disabled || loading || busy || Boolean(error)} onChange={(change) => save(change.target.value)}>
    <option value="">{meeting.outlook?.source_series ? "Série detetada no Outlook" : "Sem série"}</option>
    {series.map((item) => <option key={item.id} value={item.id} disabled={item.unavailable}>{item.title || `Série ${item.id}`}{item.unavailable ? " (indisponível)" : ""}</option>)}
  </Select></label><p>A associação é local. As notas e tarefas da reunião são preservadas; as notas globais pertencem à série. A organização passa a seguir a configuração da série.</p>
    {loading && <small role="status">A carregar séries…</small>}{error && <p role="alert">{error} <ActionButton type="button" className="text-button" onClick={() => setRevision((value) => value + 1)}>Tentar novamente</ActionButton></p>}
  </div>;
}

function dayKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** Keep time labels current independently of network refreshes, using one clock per view. */
function useMeetingClock(active = true) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!active) return;
    setNow(new Date());
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** Count down timed invitations only; thresholds use exact time rather than rounded text. */
function meetingTimeStatus(event, now) {
  if (event.all_day || event.cancelled) return null;
  const start = Date.parse(event.starts_at), end = Date.parse(event.ends_at), clock = now.getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (clock >= end) return { text: "Terminada", tone: "finished" };
  if (clock >= start) return { text: "A decorrer", tone: "info" };
  const remaining = start - clock;
  if (remaining >= 2 * 60 * 60 * 1000) return null;
  const minutes = Math.max(1, Math.floor(remaining / 60000)), hours = Math.floor(minutes / 60);
  return { text: hours ? `Em ${hours}h ${minutes % 60}m` : `Em ${minutes}m`, tone: remaining > 60 * 60000 ? "info" : remaining >= 15 * 60000 ? "warning" : "danger" };
}

/** Share one compact row across Today, the selected calendar day and the scrolling agenda. */
function OutlookEventRow({ event, busy, onOpen, now, highlighted = false, isNext = false }) {
  const start = new Date(event.starts_at), end = new Date(event.ends_at);
  const inProgress = !event.all_day && start <= now && now < end;
  const timeStatus = meetingTimeStatus(event, now);
  const endTime = dayKey(start) === dayKey(end) ? end.toLocaleTimeString("pt-PT", { hour: "2-digit", minute: "2-digit" }) : formatDateTime(event.ends_at);
  return <div data-outlook-event={event.id} data-event-day={dayKey(start)} className={`outlook-event outlook-event-row ${event.cancelled ? "cancelled" : ""} ${highlighted ? "highlighted-segment" : ""} ${isNext ? "is-next" : ""} ${inProgress ? "in-progress" : ""}`}>
    <div className="outlook-event-content"><strong className="outlook-event-title">{event.title}</strong>
      <p className="outlook-event-time">{timeStatus ? <span className={`meeting-time-status is-${timeStatus.tone}`}>{timeStatus.text} · </span> : isNext && !event.all_day ? <strong>Próxima reunião · </strong> : null}{event.all_day ? `${formatDate(event.starts_at)} · Todo o dia` : `${formatDateTime(event.starts_at)} – ${endTime}`}</p>
      {event.details?.location && <p className="outlook-event-location">Sala / local: {event.details.location}</p>}
    </div>
    <EventBadges event={event}/>
    <div className="outlook-event-actions"><ActionButton type="button" disabled={Boolean(busy) || (event.cancelled && !event.session)} onClick={() => onOpen(event)}>{event.session ? "Abrir reunião e notas" : "Preparar reunião"}</ActionButton><MeetingLink event={event}/></div>
  </div>;
}

/** Keep today's overview current using the existing offline Outlook calendar. */
export function UpcomingMeetings({ onOpen, onError }) {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("upcomingMeetingsCollapsed") === "true");
  const [events, setEvents] = useState([]), [loading, setLoading] = useState(true), [busy, setBusy] = useState(null), [error, setError] = useState("");
  const now = useMeetingClock();
  useEffect(() => {
    const controller = new AbortController();
    // Include all of today and the next seven complete local calendar days.
    const load = async () => {
      const clock = new Date(), start = new Date(clock.getFullYear(), clock.getMonth(), clock.getDate());
      const end = new Date(start); end.setDate(end.getDate() + 8);
      try {
        const items = await api(`/outlook/events/?${new URLSearchParams({ start: start.toISOString(), end: end.toISOString() })}`, { signal: controller.signal });
        if (!controller.signal.aborted) { setEvents(items.filter((item) => !item.cancelled && item.available !== false && new Date(item.starts_at) < end && new Date(item.ends_at) > start).sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at) || a.id - b.id)); setError(""); }
      } catch (failure) { if (!controller.signal.aborted) setError(failure.message); }
      finally { if (!controller.signal.aborted) setLoading(false); }
    };
    load(); const timer = setInterval(load, 60000);
    return () => { controller.abort(); clearInterval(timer); };
  }, []);
  const open = async (event) => {
    if (busy) return;
    setBusy(event.id);
    try { await api(`/outlook/events/${event.id}/prepare/`, { method: "POST" }); await onOpen({ kind: "outlook", object_id: event.id }); }
    catch (failure) { onError(failure.message); }
    finally { setBusy(null); }
  };
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const finished = events.filter((event) => new Date(event.ends_at) <= now);
  const upcoming = events.filter((event) => new Date(event.ends_at) > now);
  const nextId = upcoming.find((event) => !event.all_day && new Date(event.starts_at) > now)?.id;
  const groups = [["Hoje", upcoming.filter((event) => new Date(event.starts_at) < tomorrow)], ["Próximos sete dias", upcoming.filter((event) => new Date(event.starts_at) >= tomorrow)]];
  return <article className="card upcoming-meetings"><div className="outlook-calendar-heading"><div><h2>As próximas reuniões</h2><small>Hoje e os próximos sete dias</small></div><ActionButton type="button" className="text-button" aria-expanded={!collapsed} onClick={() => { localStorage.setItem("upcomingMeetingsCollapsed", String(!collapsed)); setCollapsed(!collapsed); }}>{collapsed ? "Expandir" : "Recolher"}</ActionButton></div>
    {!collapsed && <div className="upcoming-meetings-list">
      {loading && !events.length ? <p role="status"><span className="spinner"/>A consultar o calendário…</p> : error ? <p role="status">Calendário indisponível: {error}</p> : !events.length ? <p>Sem reuniões hoje ou nos próximos sete dias.</p> : <>
        {!upcoming.length && <p>Não tens mais reuniões previstas neste período.</p>}
        {groups.filter(([, items]) => items.length).map(([label, items]) => <section className="upcoming-meetings-group" key={label}><h3>{label} <small>{items.length}</small></h3>{items.map((event) => <OutlookEventRow key={event.id} event={event} now={now} busy={busy} onOpen={open} isNext={event.id === nextId}/>)}</section>)}
        {finished.length > 0 && <details className="outlook-disclosure finished-meetings"><summary>Terminadas hoje ({finished.length})</summary>{finished.map((event) => <OutlookEventRow key={event.id} event={event} now={now} busy={busy} onOpen={open}/>)}</details>}
      </>}
    </div>}
  </article>;
}

export default function OutlookCalendar({ onPrepare, onError, target, embedded = false }) {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("outlookCalendarCollapsed") === "true");
  const now = useMeetingClock(embedded || !collapsed);
  const [month, setMonth] = useState(() => new Date(new Date().getFullYear(), new Date().getMonth(), 1));
  const [day, setDay] = useState(() => dayKey(new Date()));
  const [mode, setMode] = useState(() => ["agenda", "list"].includes(localStorage.getItem("outlookCalendarView")) ? localStorage.getItem("outlookCalendarView") : "calendar");
  const [agendaFocus, setAgendaFocus] = useState(0), [loading, setLoading] = useState(true);
  const agendaScroll = useRef(null), lastAgendaScroll = useRef(null), handledAgendaTarget = useRef(null);
  const [events, setEvents] = useState([]);
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const dates = useMemo(() => {
    const first = new Date(month);
    first.setDate(1 - (first.getDay() + 6) % 7);
    return Array.from({ length: 42 }, (_, index) => new Date(first.getFullYear(), first.getMonth(), first.getDate() + index));
  }, [month]);
  const range = useMemo(() => ({ start: dates[0].toISOString(), end: new Date(dates[41].getFullYear(), dates[41].getMonth(), dates[41].getDate() + 1).toISOString() }), [dates]);
  const agendaGroups = useMemo(() => {
    const groups = new Map();
    const visible = events.filter((event) => !event.cancelled && event.available !== false && Date.parse(event.starts_at) < Date.parse(range.end) && Date.parse(event.ends_at) > Date.parse(range.start))
      .sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at) || a.id - b.id);
    for (const event of visible) {
      const key = dayKey(new Date(event.starts_at));
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(event);
    }
    return [...groups].map(([day, events]) => ({ day, events }));
  }, [events, range]);
  // Scroll only the agenda container, once per navigation, leaving background refreshes stationary.
  useEffect(() => {
    const container = agendaScroll.current;
    if (mode === "calendar" || (!embedded && collapsed) || loading || !container) return;
    if (!agendaGroups.length) { container.scrollTop = 0; lastAgendaScroll.current = null; return; }
    const targetKey = target?.outlookEventId ? `${target.outlookEventId}:${target.nonce ?? ""}` : null;
    const key = `${mode}:${range.start}:${day}:${agendaFocus}:${targetKey ?? ""}`;
    if (lastAgendaScroll.current?.key === key && lastAgendaScroll.current.node === container && (!targetKey || handledAgendaTarget.current === targetKey)) return;
    const eventNode = targetKey && handledAgendaTarget.current !== targetKey ? [...container.querySelectorAll("[data-outlook-event]")].find((node) => Number(node.dataset.outlookEvent) === target.outlookEventId) : null;
    if (eventNode) handledAgendaTarget.current = targetKey;
    const days = [...container.querySelectorAll("[data-agenda-day], [data-event-day]")];
    const group = eventNode || days.find((node) => (node.dataset.agendaDay || node.dataset.eventDay) >= day) || days.at(-1);
    container.scrollTop = group ? container.scrollTop + group.getBoundingClientRect().top - container.getBoundingClientRect().top : 0;
    lastAgendaScroll.current = { key, node: container };
  }, [mode, embedded, collapsed, loading, range.start, day, agendaFocus, agendaGroups, target?.outlookEventId, target?.nonce]);
  useEffect(() => {
    if (!target?.outlookEventId) return;
    setCollapsed(false);
    let active = true;
    api(`/outlook/events/${target.outlookEventId}/`).then((event) => {
      if (!active) return;
      const date = new Date(event.starts_at);
      setMonth(new Date(date.getFullYear(), date.getMonth(), 1)); setDay(dayKey(date));
    }).catch((nextError) => { if (active) onError(nextError.message); });
    return () => { active = false; };
  }, [target?.outlookEventId, target?.nonce]);
  useEffect(() => {
    const controller = new AbortController();
    let loading = false;
    let needsSync = true;
    setBusy(""); setLoading(true);
    // Retry a newly selected month when the main-process sync lock becomes available.
    const load = async () => {
      if (loading) return;
      loading = true;
      try {
        let [items, connection] = await Promise.all([
          api(`/outlook/events/?${new URLSearchParams(range)}`, { signal: controller.signal }),
          window.notetaker?.outlookStatus?.() || Promise.resolve(null),
        ]);
        if (controller.signal.aborted) return;
        setEvents(items); setStatus(connection); setError("");
        if (needsSync && connection?.connected && connection.enabled && !connection.busy) {
          setBusy("sync");
          await window.notetaker.syncOutlook(range);
          needsSync = false;
          [items, connection] = await Promise.all([
            api(`/outlook/events/?${new URLSearchParams(range)}`, { signal: controller.signal }),
            window.notetaker.outlookStatus(),
          ]);
          if (!controller.signal.aborted) { setEvents(items); setStatus(connection); }
        }
      } catch (nextError) { if (!controller.signal.aborted) setError(nextError.message); }
      finally { loading = false; if (!controller.signal.aborted) { setBusy(""); setLoading(false); } }
    };
    load();
    const timer = setInterval(load, 15000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [range, revision]);
  const refresh = async () => {
    setRevision((value) => value + 1);
  };
  const prepare = async (event) => {
    setBusy(String(event.id));
    try {
      const meeting = await api(`/outlook/events/${event.id}/prepare/`, { method: "POST" });
      await onPrepare(meeting);
    } catch (nextError) { onError(nextError.message); }
    finally { setBusy(""); }
  };
  const eventsOn = (date) => {
    const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    const end = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
    return events.filter((event) => new Date(event.starts_at) < end && new Date(event.ends_at) > start);
  };
  const selectedDate = new Date(`${day}T12:00:00`);
  const agenda = eventsOn(selectedDate);
  const move = (offset) => {
    const next = new Date(month.getFullYear(), month.getMonth() + offset, 1);
    setMonth(next); setDay(dayKey(next));
  };
  const changeMode = (next) => {
    setMode(next); setAgendaFocus((value) => value + 1);
    try { localStorage.setItem("outlookCalendarView", next); }
    catch (failure) { onError(`Não foi possível guardar a vista do calendário: ${failure.message}`); }
  };
  return <article className={`card outlook-calendar ${embedded ? "is-embedded" : ""}`}>
    <div className="outlook-calendar-heading">{!embedded && <h2>Calendário Outlook</h2>}
      <div className="calendar-actions">{!embedded && <ActionButton type="button" className="text-button" aria-expanded={!collapsed} onClick={() => { localStorage.setItem("outlookCalendarCollapsed", String(!collapsed)); setCollapsed(!collapsed); }}>{collapsed ? "Expandir" : "Recolher"}</ActionButton>}
        <ActionButton type="button" className="secondary-action calendar-refresh" aria-label="Atualizar calendário" title="Atualizar calendário" aria-busy={busy === "sync" || status?.busy} disabled={!status?.connected || !status?.enabled || Boolean(busy) || status?.busy} onClick={refresh}><svg className={busy === "sync" || status?.busy ? "is-spinning" : ""} width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M6.1 7a7 7 0 0 1 11.6-1L20 9M4 15l2.3 3A7 7 0 0 0 17.9 17"/></svg></ActionButton>
        <div className="view-switch" role="group" aria-label="Vista das reuniões">{[["calendar", "Calendário"], ["agenda", "Agenda"], ["list", "Lista"]].map(([value, label]) => <ActionButton type="button" key={value} className={mode === value ? "active" : ""} aria-pressed={mode === value} onClick={() => changeMode(value)}>{label}</ActionButton>)}</div>
      </div>
    </div>
    {(embedded || !collapsed) && <>
    {!status?.connected && <p>Liga a conta Outlook nas Definições para sincronizar o calendário.</p>}
    {status?.connected && !status.enabled && <p>Integração Outlook desativada. Estás a consultar o calendário guardado.</p>}
    {(error || status?.error) && <p role="alert">{error || status.error}</p>}
    <div className={`outlook-calendar-layout ${mode !== "calendar" ? "is-agenda" : ""}`}><div className="outlook-calendar-month">
    <div className="outlook-calendar-navigation calendar-navigation">
      <ActionButton aria-label="Mês anterior" onClick={() => move(-1)}>←</ActionButton>
      <strong aria-live="polite">{month.toLocaleDateString("pt-PT", { month: "long", year: "numeric" })}</strong>
      <ActionButton aria-label="Mês seguinte" onClick={() => move(1)}>→</ActionButton>
      <ActionButton onClick={() => { const today = new Date(); setMonth(new Date(today.getFullYear(), today.getMonth(), 1)); setDay(dayKey(today)); setAgendaFocus((value) => value + 1); }}>Hoje</ActionButton>

    </div>
    {mode === "calendar" && <CalendarGrid month={month} value={day} onChange={setDay} countForDay={(date) => eventsOn(date).filter((event) => !event.cancelled).length}/>}</div>
    {mode === "list" ? <section className="outlook-agenda outlook-agenda-period" aria-label="Lista de eventos do período"><p className="outlook-agenda-range">{formatDate(dates[0])} – {formatDate(dates[41])}</p><div className="outlook-agenda-scroll" ref={agendaScroll} role="region" aria-label="Eventos em lista" tabIndex={0} aria-busy={loading}>{loading && !agendaGroups.length ? <p role="status">A consultar eventos…</p> : !agendaGroups.length ? <p>Sem eventos neste período.</p> : agendaGroups.flatMap((group) => group.events).map((event) => <OutlookEventRow key={event.id} event={event} now={now} busy={busy} onOpen={prepare} highlighted={target?.outlookEventId === event.id}/>)}</div></section> : mode === "agenda" ? <section className="outlook-agenda outlook-agenda-period" aria-label="Agenda do período">
      <p className="outlook-agenda-range">{formatDate(dates[0])} – {formatDate(dates[41])}</p>
      <div className="outlook-agenda-scroll" ref={agendaScroll} role="region" aria-label="Eventos por data" tabIndex={0} aria-busy={loading}>
        {loading && !agendaGroups.length ? <p role="status">A consultar eventos…</p> : agendaGroups.length === 0 ? <p>Sem eventos neste período.</p> : agendaGroups.map((group) => <section className="outlook-agenda-day" data-agenda-day={group.day} key={group.day}>
          <h3>{formatDate(new Date(`${group.day}T12:00:00`))}</h3>
          {group.events.map((event) => <OutlookEventRow key={event.id} event={event} now={now} busy={busy} onOpen={prepare} highlighted={target?.outlookEventId === event.id}/>)}
        </section>)}
      </div>
    </section> : <section className="outlook-agenda" aria-label="Agenda do dia">
      <h3>{formatDate(selectedDate)}</h3>
      {loading && !agenda.length ? <p role="status">A consultar eventos…</p> : agenda.length === 0 && <p>Sem eventos neste dia.</p>}
      {agenda.map((event) => <OutlookEventRow key={event.id} event={event} now={now} busy={busy} onOpen={prepare} highlighted={target?.outlookEventId === event.id}/>)}
    </section>}</div>
    <p className="outlook-calendar-hint">Horários no fuso local do computador. Sincronização automática a cada minuto para os próximos 90 dias; outros meses são consultados ao navegar.</p>
    </>}
  </article>;
}
