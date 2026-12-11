import { useRef, useState } from "react";

/** Show progress and block repeat clicks while an asynchronous action is pending. */
export default function ActionButton({ onClick, disabled, children, ...props }) {
  const [pending, setPending] = useState(false), locked = useRef(false);
  const click = async (event) => {
    if (disabled || locked.current) return;
    const result = onClick?.(event);
    if (!result || typeof result.then !== "function") return;
    locked.current = true; setPending(true);
    try { await result; }
    finally { locked.current = false; setPending(false); }
  };
  return <button {...props} disabled={disabled || pending} aria-busy={pending || props["aria-busy"] || undefined} onClick={click}>
    {pending && <span className="spinner button-pending" aria-hidden="true"/>}{children}
  </button>;
}
