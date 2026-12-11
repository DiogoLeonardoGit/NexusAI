import { useEffect, useId, useLayoutEffect, useRef, useSyncExternalStore } from "react";

let pending = null;
const listeners = new Set();

/** Subscribe the shared dialog to confirmation requests from action handlers. */
function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Return the stable current request for React's external-store subscription. */
function currentRequest() {
  return pending;
}

/** Ask inside the application; reject duplicate actions while a decision is open. */
export function confirmAction(message) {
  if (pending) return Promise.resolve(false);
  return new Promise((resolve) => {
    pending = { message, resolve };
    listeners.forEach((listener) => listener());
  });
}

/** Resolve only the matching request, including cancellation during unmount. */
function finish(request, accepted) {
  if (!request || pending !== request) return;
  pending = null;
  request.resolve(accepted);
  listeners.forEach((listener) => listener());
}

/** Use the existing HTML dialog pattern to contain focus without Electron prompts. */
export default function ConfirmationDialog() {
  const request = useSyncExternalStore(subscribe, currentRequest);
  const dialog = useRef(null);
  const id = useId();
  useLayoutEffect(() => {
    const element = dialog.current;
    if (request && !element.open) element.showModal();
    if (!request && element.open) element.close();
  }, [request]);
  useEffect(() => () => finish(pending, false), []);
  return <dialog ref={dialog} className="confirmation-dialog" aria-labelledby={`${id}-title`} aria-describedby={`${id}-message`}
    onCancel={(event) => { event.preventDefault(); finish(request, false); }}
    onClose={() => { if (!dialog.current?.open) finish(request, false); }}>
    <h2 id={`${id}-title`}>Confirmar ação</h2>
    <p id={`${id}-message`}>{request?.message}</p>
    <div className="confirmation-actions">
      <button type="button" autoFocus onClick={() => finish(request, false)}>Cancelar</button>
      <button type="button" className="save" onClick={() => finish(request, true)}>Confirmar</button>
    </div>
  </dialog>;
}
