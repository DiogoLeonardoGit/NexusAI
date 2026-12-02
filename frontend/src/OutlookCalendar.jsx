import { formatDate, formatDateTime } from "./dates";
import ActionButton from "./ActionButton";
import { useEffect, useMemo, useState } from "react";
import { api } from "./api";
import { CalendarGrid } from "./DateTimePicker";

function dayKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** Keep today's overview current using the existing offline Outlook calendar. */
export function UpcomingMeetings({ onOpen, onError }) {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("upcomingMeetingsCollapsed") === "true");
  const [events, setEvents] = useState([]), [loading, setLoading] = useState(true), [busy, setBusy] = useState(null), [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    // Each refresh uses a fresh range so midnight and changed meeting times are reflected.
    const load = async () => {
      const now = new Date(), end = new Date(now); end.setDate(end.getDate() + 7);
      try {
        const items = await api(`/outlook/events/?${new URLSearchParams({ start: now.toISOString(), end: end.toISOString() })}`, { signal: controller.signal });
        if (!controller.signal.aborted) { setEvents(items.filter((item) => !item.cancelled && new Date(item.ends_at) > new Date()).sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at))); setError(""); }
      } catch (failure) { if (!controller.signal.aborted) setError(failure.message); }
      finally { if (!controller.signal.aborted) setLoading(false); }
    };
    load(); const timer = setInterval(load, 60000);
    return () => { controller.abort(); clearInterval(timer); };
  }, []);
  // Preparing uses the existing idempotent endpoint and never starts a recording.
  const open = async (event) => {
    if (busy) return;
    setBusy(event.id);
    try { await api(`/outlook/events/${event.id}/prepare/`, { method: "POST" }); await onOpen({ kind: "outlook", object_id: event.id }); }
    catch (failure) { onError(failure.message); }
    finally { setBusy(null); }
  };
  return <article className="card upcoming-meetings"><div className="outlook-calendar-heading"><h2>Reuniões em curso e próximas</h2><ActionButton type="button" className="text-button" aria-expanded={!collapsed} onClick={() => { localStorage.setItem("upcomingMeetingsCollapsed", String(!collapsed)); setCollapsed(!collapsed); }}>{collapsed ? "Expandir" : "Recolher"}</ActionButton></div>
    {!collapsed && <>
    {loading ? <p role="status"><span className="spinner"/>A consultar o calendário…</p> : error ? <p role="status">Calendário indisponível: {error}</p> : !events.length ? <p>Sem reuniões nos próximos sete dias.</p> : events.slice(0, 8).map((event) => <div className="outlook-event" key={event.id}>
      <strong>{event.title}</strong><p>{new Date(event.starts_at) <= new Date() && <strong>Em curso · </strong>}{event.all_day ? `${formatDate(event.starts_at)} · Todo o dia` : `${formatDateTime(event.starts_at)} – ${new Date(event.ends_at).toLocaleTimeString("pt-PT", { hour: "2-digit", minute: "2-digit" })}`}</p>
      <ActionButton type="button" disabled={Boolean(busy)} onClick={() => open(event)}>{busy === event.id && <span className="spinner"/>}{event.session ? "Abrir reunião e notas" : "Preparar reunião"}</ActionButton>
    </div>)}
    </>}
  </article>;
}

export default function OutlookCalendar({ onPrepare, onError, target }) {
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("outlookCalendarCollapsed") === "true");
  const [month, setMonth] = useState(() => new Date(new Date().getFullYear(), new Date().getMonth(), 1));
  const [day, setDay] = useState(() => dayKey(new Date()));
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
    setBusy("");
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
      finally { loading = false; if (!controller.signal.aborted) setBusy(""); }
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
  return <article className="card outlook-calendar">
    <div className="outlook-calendar-heading"><h2>Calendário Outlook</h2>
      <div className="calendar-actions"><ActionButton type="button" className="text-button" aria-expanded={!collapsed} onClick={() => { localStorage.setItem("outlookCalendarCollapsed", String(!collapsed)); setCollapsed(!collapsed); }}>{collapsed ? "Expandir calendário" : "Recolher calendário"}</ActionButton><ActionButton type="button" className="secondary-action" disabled={!status?.connected || !status?.enabled || Boolean(busy) || status?.busy} onClick={refresh}>{busy === "sync" ? "A sincronizar…" : "Atualizar"}</ActionButton></div>
    </div>
    {!collapsed && <>
    {!status?.connected && <p>Liga a conta Outlook nas Definições para sincronizar o calendário.</p>}
    {status?.connected && !status.enabled && <p>Integração Outlook desativada. Estás a consultar o calendário guardado.</p>}
    {(error || status?.error) && <p role="alert">{error || status.error}</p>}
    <div className="outlook-calendar-layout"><div className="outlook-calendar-month">
    <div className="outlook-calendar-navigation calendar-navigation">
      <ActionButton aria-label="Mês anterior" onClick={() => move(-1)}>←</ActionButton>
      <strong aria-live="polite">{month.toLocaleDateString("pt-PT", { month: "long", year: "numeric" })}</strong>
      <ActionButton aria-label="Mês seguinte" onClick={() => move(1)}>→</ActionButton>
      <ActionButton onClick={() => { const today = new Date(); setMonth(new Date(today.getFullYear(), today.getMonth(), 1)); setDay(dayKey(today)); }}>Hoje</ActionButton>
    </div>
    <CalendarGrid month={month} value={day} onChange={setDay} countForDay={(date) => eventsOn(date).filter((event) => !event.cancelled).length}/></div><section className="outlook-agenda" aria-label="Agenda do dia">
      <h3>{formatDate(selectedDate)}</h3>
      {agenda.length === 0 && <p>Sem eventos neste dia.</p>}
      {agenda.map((event) => <div key={event.id} className={`outlook-event ${event.cancelled ? "cancelled" : ""} ${target?.outlookEventId === event.id ? "highlighted-segment" : ""}`}>
        <strong>{event.title}</strong>
        <p>{event.all_day ? "Todo o dia" : `${new Date(event.starts_at).toLocaleTimeString("pt-PT", { hour: "2-digit", minute: "2-digit" })} – ${new Date(event.ends_at).toLocaleTimeString("pt-PT", { hour: "2-digit", minute: "2-digit" })}`}{event.cancelled && " · Cancelada no Outlook"}</p>
        <ActionButton disabled={Boolean(busy) || (event.cancelled && !event.session)} onClick={() => prepare(event)}>{busy === String(event.id) ? "A abrir…" : event.session ? "Abrir reunião e notas" : "Preparar reunião"}</ActionButton>
      </div>)}
    </section></div>
    <p className="outlook-calendar-hint">Horários no fuso local do computador. Sincronização automática a cada minuto para os próximos 90 dias; outros meses são consultados ao navegar.</p>
    </>}
  </article>;
}
