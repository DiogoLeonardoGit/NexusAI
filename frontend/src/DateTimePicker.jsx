import { useContext, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { PopupOwners, useOutsideDismiss } from "./Popup";
import Select from "./Select";
import { formatDate, formatDateTime, localDate } from "./dates";

/** Format a date for local calendar values without converting it to UTC. */
export function calendarDay(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** Share the same accessible, styled month grid across Outlook and task deadlines. */
export function CalendarGrid({ month, value, onChange, countForDay, min, max }) {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  first.setDate(1 - (first.getDay() + 6) % 7);
  return <div className="calendar-grid" role="group" aria-label="Dias do calendário">
    {["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"].map((day) => <span className="calendar-weekday" key={day}>{day}</span>)}
    {Array.from({ length: 42 }, (_, index) => {
      const date = new Date(first.getFullYear(), first.getMonth(), first.getDate() + index), key = calendarDay(date), count = countForDay?.(date) || 0;
      return <button type="button" key={key} disabled={Boolean((min && key < min) || (max && key > max))} aria-label={`${formatDate(date)}${count ? `, ${count} eventos` : ""}`} aria-pressed={value === key} aria-current={key === calendarDay(new Date()) ? "date" : undefined} className={`calendar-day ${date.getMonth() !== month.getMonth() ? "outside-month" : ""} ${value === key ? "selected" : ""}`} onClick={() => onChange(key)}>
        <span>{date.getDate()}</span>{count > 0 && <small>{count} {count === 1 ? "evento" : "eventos"}</small>}
      </button>;
    })}
  </div>;
}

/** Select a local deadline with a React calendar and the application's time selectors. */
export default function DateTimePicker({ value = "", onChange, disabled, label = "Data limite", dateOnly = false, min, max }) {
  const [open, setOpen] = useState(false), [month, setMonth] = useState(() => new Date());
  const [position, setPosition] = useState({});
  const trigger = useRef(null), popup = useRef(null), id = useId(), parents = useContext(PopupOwners), owners = [...parents, id];
  useOutsideDismiss(popup, open, () => setOpen(false), id);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  useEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = trigger.current.getBoundingClientRect(), width = Math.min(336, window.innerWidth - 24), above = window.innerHeight - rect.bottom < 450 && rect.top > 450;
      setPosition({ position: "fixed", width, left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)), top: above ? undefined : rect.bottom + 8, bottom: above ? window.innerHeight - rect.top + 8 : undefined, maxHeight: Math.max(180, (above ? rect.top : window.innerHeight - rect.bottom) - 20) });
    };
    place(); window.addEventListener("resize", place); window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [open]);
  const day = value.slice(0, 10), hour = value.slice(11, 13) || "09", minute = value.slice(14, 16) || "00";
  // Retain the chosen time when changing days and vice versa.
  const update = (date = day || calendarDay(new Date()), h = hour, m = minute) => onChange({ target: { value: dateOnly ? date : `${date}T${h}:${m}` } });
  return <span className="custom-select date-time-picker"><button ref={trigger} data-popup-owners={owners.join(" ")} type="button" className="select-trigger" disabled={disabled} aria-label={label} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} onClick={(event) => { event.stopPropagation(); if (!open) setMonth(value ? localDate(value) : new Date()); setOpen(!open); }}>
    <span>{value ? (dateOnly ? formatDate(value) : formatDateTime(value)) : dateOnly ? "dd/mm/yyyy" : "Escolher data e hora"}</span><span aria-hidden="true">▦</span>
  </button>{open && createPortal(<PopupOwners.Provider value={owners}><div ref={popup} id={id} data-popup-owners={owners.join(" ")} role="dialog" aria-label={label} className="date-time-popup" style={position} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setOpen(false); trigger.current?.focus(); } }}>
    <div className="calendar-navigation"><button type="button" aria-label="Mês anterior" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}>‹</button><strong>{month.toLocaleDateString("pt-PT", { month: "long", year: "numeric" })}</strong><button type="button" aria-label="Mês seguinte" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}>›</button></div>
    <CalendarGrid month={month} value={day} min={min} max={max} onChange={(date) => update(date)}/>
    {!dateOnly && <div className="date-time-hours"><label>Hora<Select value={hour} onChange={(event) => update(undefined, event.target.value)}>{Array.from({ length: 24 }, (_, n) => String(n).padStart(2, "0")).map((n) => <option key={n} value={n}>{n}</option>)}</Select></label><label>Minutos<Select value={minute} onChange={(event) => update(undefined, undefined, event.target.value)}>{Array.from({ length: 60 }, (_, n) => String(n).padStart(2, "0")).map((n) => <option key={n} value={n}>{n}</option>)}</Select></label></div>}
    <div className="calendar-actions"><button type="button" className="text-button" onClick={() => { onChange({ target: { value: "" } }); setOpen(false); }}>Limpar</button><button type="button" className="secondary-action" onClick={() => { setOpen(false); trigger.current?.focus(); }}>Concluir</button></div>
  </div></PopupOwners.Provider>, document.body)}</span>;
}

/** Reuse the same calendar for date-only filters and summaries, including range limits. */
export function DatePicker(props) {
  return <DateTimePicker {...props} dateOnly/>;
}
