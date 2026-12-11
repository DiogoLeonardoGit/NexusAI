import { useEffect, useId, useRef, useState } from "react";
import ActionButton from "./ActionButton";

/** Mask the displayed value only; forms always save the original, editable state. */
export default function MaskedSettingInput({ label, value = "", onChange, disabled, hasValue = false, maskedValue = "", type = "text", ...props }) {
  const id = useId(), [editing, setEditing] = useState(false);
  const field = useRef(null);
  // Select the real value after React replaces the masked preview in the input.
  useEffect(() => { if (editing) { field.current?.focus(); field.current?.select(); } }, [editing]);
  const preview = value ? value.length > 6 ? `${value.slice(0, 3)}****${value.slice(-3)}` : "****" : hasValue ? maskedValue || "****" : "";
  return <div className="masked-setting" onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setEditing(false); }}>
    <label htmlFor={id}>{label}</label><div className="masked-setting-control">
      <input {...props} ref={field} id={id} type={editing ? type : "text"} value={editing ? value : preview} readOnly={!editing} disabled={disabled} autoComplete="off" spellCheck={false} onChange={(event) => { if (editing) onChange(event); }}/>
      <ActionButton type="button" className="secondary-action" disabled={disabled} aria-label={`${editing ? "Ocultar" : "Editar"} ${label}`} aria-expanded={editing} onClick={() => setEditing((current) => !current)}>{editing ? "Ocultar" : "Editar"}</ActionButton>
    </div>
  </div>;
}
