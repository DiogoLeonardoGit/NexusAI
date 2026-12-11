import ActionButton from "./ActionButton";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePopupOwners } from "./Popup";

// Searchable label picker. A portal keeps the menu visible inside organization popovers.
export default function MultiSelect({ options, value = [], onChange, disabled, label = "Etiquetas", placeholder = "Selecionar etiquetas…", emptyMessage = "Cria etiquetas em Projetos.", searchLabel = "Pesquisar etiquetas", noResultsMessage = "Nenhuma etiqueta encontrada.", selectionSummary, onSelectAll }) {
  const [open, setOpen] = useState(false), [query, setQuery] = useState(""), [position, setPosition] = useState({});
  const trigger = useRef(null), opener = useRef(null), menu = useRef(null), search = useRef(null), pending = useRef(false);
  const id = useId();
  const owners = usePopupOwners();
  const selected = options.filter((option) => value.includes(option.id));
  const filtered = options.filter((option) => option.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  useLayoutEffect(() => {
    if (!open) return;
    const place = (event) => {
      if (event?.type === "scroll" && menu.current?.contains(event.target)) return;
      const box = trigger.current.getBoundingClientRect();
      const width = Math.min(Math.max(box.width, 280), window.innerWidth - 24);
      const above = window.innerHeight - box.bottom < 240 && box.top > 240;
      setPosition({ position: "fixed", width, left: Math.max(12, Math.min(box.left, window.innerWidth - width - 12)),
        top: above ? undefined : box.bottom + 6, bottom: above ? window.innerHeight - box.top + 6 : undefined,
        maxHeight: Math.max(80, Math.min(340, (above ? box.top : window.innerHeight - box.bottom) - 18)) });
    };
    const outside = (event) => {
      if (!trigger.current?.contains(event.target) && !menu.current?.contains(event.target)) setOpen(false);
    };
    place();
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);
  useEffect(() => { if (!open) setQuery(""); }, [open]);
  // Focus after layout, without scrolling the page to the portalled search field.
  useEffect(() => { if (open) search.current?.focus({ preventScroll: true }); }, [open]);
  // Clear the search on selection so the next label can be searched immediately.
  const toggle = async (option) => {
    if (disabled || pending.current) return;
    pending.current = true;
    const removing = value.includes(option.id);
    if (!removing) {
      setQuery("");
      search.current?.focus({ preventScroll: true });
    }
    try { await onChange(removing ? value.filter((id) => id !== option.id) : [...value, option.id]); }
    finally { pending.current = false; }
  };
  const close = () => { setOpen(false); opener.current?.focus({ preventScroll: true }); };
  // Keep the chips interactive for scrolling without forwarding a second click from a surrounding label.
  const openFromLabels = (event) => {
    event.preventDefault();
    if (disabled || !options.length) return;
    opener.current?.focus({ preventScroll: true });
    setOpen((current) => !current);
  };
  return <span className="custom-select multi-select">
    <span ref={trigger} className="select-trigger multi-select-trigger" aria-disabled={Boolean(disabled)} onKeyDown={(event) => { if (event.key === "Escape") close(); }}>
      {/* The opener precedes chip buttons so clicking a surrounding label never removes a tag. */}
      <button ref={opener} type="button" className="multi-select-open" role="combobox" disabled={disabled || !options.length} aria-label={label} aria-expanded={open} aria-haspopup="dialog" aria-controls={open ? id : undefined} onClick={() => setOpen(!open)} onKeyDown={(event) => { if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); } }}/>
      <span className="selected-labels" onClick={openFromLabels}>{selectionSummary || (selected.length ? selected.map((option) => <span className="label-chip" key={option.id}><i style={{ backgroundColor: option.color || "#6699cc" }}/>{option.name}<ActionButton type="button" className="tag-remove" disabled={disabled} aria-label={`Remover ${option.name}`} onClick={(event) => { event.stopPropagation(); return toggle(option); }}><span aria-hidden="true">×</span></ActionButton></span>) : placeholder)}</span><span aria-hidden="true">▾</span>
    </span>
    {open && createPortal(<div ref={menu} id={id} data-popup-owners={owners} role="dialog" aria-label={label} className="select-menu multi-select-menu" style={{ position: "fixed", ...position }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); close(); } }}>
      <input ref={search} type="search" aria-label={searchLabel} placeholder={`${searchLabel}…`} value={query} onChange={(event) => setQuery(event.target.value)}/>
      {onSelectAll && <ActionButton type="button" className="text-button" disabled={disabled} onClick={onSelectAll}>Todos</ActionButton>}
      <div className="multi-select-options">{filtered.map((option) => <label className="select-option" key={option.id}>
        <input type="checkbox" disabled={disabled} checked={value.includes(option.id)} onChange={() => toggle(option)}/>
        <i className="label-color" style={{ backgroundColor: option.color || "#6699cc" }}/><span>{option.name}</span>
      </label>)}{!filtered.length && <p className="muted">{noResultsMessage}</p>}</div>
      <ActionButton type="button" className="text-button" onClick={close}>Concluir</ActionButton>
    </div>, document.body)}
    {!options.length && <small>{emptyMessage}</small>}
  </span>;
}
