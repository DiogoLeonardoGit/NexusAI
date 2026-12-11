import { formatDateTime } from "./dates";
import { api } from "./api";


const CHUNK_INTERVAL_MS = 60_000;

function supportedMimeType() {
  return ["audio/webm;codecs=opus", "audio/webm"].find((type) => MediaRecorder.isTypeSupported(type)) || "";
}

export function recorderFor(stream, source, sessionId, onError, pendingUploads, uploadPath = null) {
  let recorder;
  let timer;
  let stopped = false;
  let chunkStartedAt;

  const startChunk = () => {
    if (stopped) return;
    chunkStartedAt = Date.now();
    recorder = new MediaRecorder(stream, {
      mimeType: supportedMimeType(),
      audioBitsPerSecond: 128_000,
    });
    recorder.addEventListener("dataavailable", async (event) => {
      if (!event.data.size) return;
      const form = new FormData();
      form.append("audio", event.data, `${source}-${Date.now()}.webm`);
      form.append("source", source);
      form.append("started_at", new Date(chunkStartedAt).toISOString());
      form.append("duration_ms", String(Math.max(0, Date.now() - chunkStartedAt)));
      const upload = api(uploadPath || `/sessions/${sessionId}/audio/`, { method: "POST", body: form })
        .catch((error) => onError(error));
      pendingUploads.push(upload);
      await upload;
      pendingUploads.splice(pendingUploads.indexOf(upload), 1);
    });
    recorder.addEventListener("stop", () => {
      clearTimeout(timer);
      if (!stopped) startChunk();
    }, { once: true });
    // Starting without a timeslice ensures every stop emits a self-contained WebM.
    recorder.start();
    timer = setTimeout(() => recorder.state !== "inactive" && recorder.stop(), CHUNK_INTERVAL_MS);
  };

  startChunk();
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      if (!recorder || recorder.state === "inactive") return;
      await new Promise((resolve) => {
        recorder.addEventListener("stop", resolve, { once: true });
        recorder.stop();
      });
    },
  };
}

// Automatic starts need a native activation immediately around getDisplayMedia,
// after any pending active-listening uploads have finished.
function automaticDisplayMedia() {
  return new Promise((resolve, reject) => {
    let finished = false;
    const cleanup = () => {
      finished = true;
      clearTimeout(timer);
      window.removeEventListener("notetaker:request-display-media", request);
    };
    const fail = (error) => { if (finished) return; cleanup(); reject(error); };
    const request = () => {
      try {
        navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }).then((stream) => {
          if (finished) { stream.getTracks().forEach((track) => track.stop()); return; }
          cleanup(); resolve(stream);
        }, fail);
      } catch (error) { fail(error); }
    };
    const timer = setTimeout(() => fail(new Error("A captura automática não respondeu. Usa Iniciar reunião para tentar manualmente.")), 15_000);
    window.addEventListener("notetaker:request-display-media", request, { once: true });
    window.notetaker.activateMeetingCapture().catch(fail);
  });
}

export async function startCapture(onError, microphoneDeviceId = "", automatic = false, preparedSessionId = null) {
  // Acquire media first: a failed permission prompt must not create a duplicate/empty meeting.
  let session = null;
  let microphone;
  let display;
  try {
    microphone = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: microphoneDeviceId ? { exact: microphoneDeviceId } : undefined,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    display = await (automatic ? automaticDisplayMedia() : navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }));
    const systemTracks = display.getAudioTracks();
    if (!systemTracks.length) throw new Error("O Windows não disponibilizou áudio do sistema para esta captura.");
    session = preparedSessionId
      ? await api(`/sessions/${preparedSessionId}/start/`, { method: "POST" })
      : await api("/sessions/", { method: "POST", body: JSON.stringify({ title: `Sessão ${formatDateTime(new Date())}`, started_at: new Date().toISOString() }) });
    const systemAudio = new MediaStream(systemTracks);
    display.getVideoTracks().forEach((track) => track.stop());
    const pendingUploads = [];
    const recorders = [
      recorderFor(microphone, "microphone", session.id, onError, pendingUploads),
      recorderFor(systemAudio, "system", session.id, onError, pendingUploads),
    ];
    return {
      session,
      async stop(onPhase = () => {}) {
        const endedAt = new Date().toISOString();
        onPhase("A parar captura…");
        try {
          await Promise.all(recorders.map((recorder) => recorder.stop()));
        } finally {
          // Release the devices after flushing MediaRecorder, before network waits.
          microphone.getTracks().forEach((track) => track.stop());
          systemAudio.getTracks().forEach((track) => track.stop());
        }
        onPhase("A guardar áudio…");
        await Promise.all(pendingUploads);
        onPhase("A terminar reunião…");
        return api(`/sessions/${session.id}/complete/`, {
          method: "POST",
          body: JSON.stringify({ ended_at: endedAt }),
        });
      },
    };
  } catch (error) {
    microphone?.getTracks().forEach((track) => track.stop());
    display?.getTracks().forEach((track) => track.stop());
    if (session) await api(`/sessions/${session.id}/complete/`, { method: "POST" }).catch(onError);
    throw error;
  }
}

export async function startActiveListening(onError, microphoneDeviceId = "") {
  const microphone = await navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: microphoneDeviceId ? { exact: microphoneDeviceId } : undefined,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  const pendingUploads = [];
  const recorder = recorderFor(
    microphone,
    "microphone",
    null,
    onError,
    pendingUploads,
    "/active-listening/",
  );
  return {
    async stop() {
      try {
        await recorder.stop();
      } finally {
        microphone.getTracks().forEach((track) => track.stop());
      }
      await Promise.all(pendingUploads);
    },
  };
}
