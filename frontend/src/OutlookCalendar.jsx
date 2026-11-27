import { useEffect, useMemo, useState } from "react";
import { api } from "./api";

function dayKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export default function OutlookCalendar({ onPrepare, onError, target }) {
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
        if (needsSync && connection?.connected && !connection.busy) {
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
      <button disabled={!status?.connected || Boolean(busy) || status?.busy} onClick={refresh}>{busy === "sync" ? "A sincronizar…" : "Atualizar"}</button>
    </div>
    {!status?.connected && <p>Liga a conta Outlook nas Definições para sincronizar o calendário.</p>}
    {(error || status?.error) && <p role="alert">{error || status.error}</p>}
    <div className="outlook-calendar-navigation">
      <button aria-label="Mês anterior" onClick={() => move(-1)}>←</button>
      <strong aria-live="polite">{month.toLocaleDateString("pt-PT", { month: "long", year: "numeric" })}</strong>
      <button aria-label="Mês seguinte" onClick={() => move(1)}>→</button>
      <button onClick={() => { const today = new Date(); setMonth(new Date(today.getFullYear(), today.getMonth(), 1)); setDay(dayKey(today)); }}>Hoje</button>
    </div>
    <div className="outlook-calendar-layout"><div className="outlook-calendar-grid" role="group" aria-label="Dias do calendário">
      {["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"].map((label) => <span className="outlook-weekday" key={label}>{label}</span>)}
      {dates.map((date) => {
        const key = dayKey(date);
        const count = eventsOn(date).filter((event) => !event.cancelled).length;
        return <button key={key} aria-pressed={day === key} aria-current={key === dayKey(new Date()) ? "date" : undefined} aria-label={`${date.toLocaleDateString("pt-PT")}${count ? `, ${count} eventos` : ""}`} className={`${date.getMonth() !== month.getMonth() ? "outside-month" : ""} ${day === key ? "selected" : ""}`} onClick={() => setDay(key)}>
          <span>{date.getDate()}</span>{count > 0 && <small>{count} {count === 1 ? "evento" : "eventos"}</small>}
        </button>;
      })}
    </div><section className="outlook-agenda" aria-label="Agenda do dia">
      <h3>{selectedDate.toLocaleDateString("pt-PT", { weekday: "long", day: "numeric", month: "long" })}</h3>
      {agenda.length === 0 && <p>Sem eventos neste dia.</p>}
      {agenda.map((event) => <div key={event.id} className={`outlook-event ${event.cancelled ? "cancelled" : ""} ${target?.outlookEventId === event.id ? "highlighted-segment" : ""}`}>
        <strong>{event.title}</strong>
        <p>{event.all_day ? "Todo o dia" : `${new Date(event.starts_at).toLocaleTimeString("pt-PT", { hour: "2-digit", minute: "2-digit" })} – ${new Date(event.ends_at).toLocaleTimeString("pt-PT", { hour: "2-digit", minute: "2-digit" })}`}{event.cancelled && " · Cancelada no Outlook"}</p>
        <button disabled={Boolean(busy) || (event.cancelled && !event.session)} onClick={() => prepare(event)}>{busy === String(event.id) ? "A abrir…" : event.session ? "Abrir reunião e notas" : "Preparar reunião"}</button>
      </div>)}
    </section></div>
    <p className="outlook-calendar-hint">Horários no fuso local do computador. Sincronização automática a cada minuto para os próximos 90 dias; outros meses são consultados ao navegar.</p>
  </article>;
}
