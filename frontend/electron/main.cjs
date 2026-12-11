const { app, BrowserWindow, Menu, Notification, Tray, desktopCapturer, dialog, ipcMain, nativeImage, session, powerSaveBlocker, safeStorage, shell } = require("electron");
const { randomBytes, createHash } = require("crypto");
const { spawn } = require("child_process");
const os = require("os");
const path = require("path");
const { MeetingDetector } = require("./meeting-detector.cjs");
const { setupOutlook, readOutlookJson } = require("./outlook.cjs");

const isDev = !app.isPackaged;
// Keep development shortcuts and taskbar grouping separate from the installed app.
const appUserModelId = isDev ? "local.nexusai.app.dev" : "local.nexusai.app";
const apiToken = randomBytes(32).toString("hex");
const apiBase = "http://127.0.0.1:8765/api";
let mainWindow;
let tray;
let captureState = "paused";
let trayControls = { ready: false, recording: false, listeningEnabled: false, busy: false };
let captureStartPermitUntil = 0;
let automaticMeetingMode = "off";
let scheduledMeetingTimer = null;
let scheduledMeetingPoll = false;
let pendingScheduledMeeting = null;
const offeredScheduledMeetings = new Map();
const backendProcesses = [];
const appDisplayName = "Nexus AI";
const userDataPath = path.join(app.getPath("appData"), appDisplayName);
let powerSaveBlockerId = null;
const activeNotifications = new Set();
const taskReminderNotices = new Map();
let captureReminder = null;
let captureStartNotice = null;

/** Retire only the matching automatic-start prompt, including Action Center copies. */
function dismissCaptureStart(requestId) {
  if (!captureStartNotice || (requestId && captureStartNotice.requestId !== requestId)) return;
  const { notification } = captureStartNotice;
  captureStartNotice = null;
  notification.close();
  activeNotifications.delete(notification);
}

// Retire old prompts, including those already stored in Windows Action Center.
function dismissCaptureReminder() {
  const previous = captureReminder;
  captureReminder = null;
  if (previous) {
    previous.close();
    activeNotifications.delete(previous);
  }
}
const meetingDetector = new MeetingDetector((state) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("meeting:detection", state);
});

function updatePowerSaveBlocker(enabled) {
  const shouldBlock = Boolean(enabled);
  if (shouldBlock && powerSaveBlockerId === null) {
    powerSaveBlockerId = powerSaveBlocker.start("prevent-display-sleep");
  } else if (!shouldBlock && powerSaveBlockerId !== null) {
    powerSaveBlocker.stop(powerSaveBlockerId);
    powerSaveBlockerId = null;
  }
}

app.setPath("userData", userDataPath);
app.setName(appDisplayName);

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();

app.on("second-instance", () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

function appIcon(extension = "ico") {
  // Windows shell icons need a real filesystem path outside the ASAR archive.
  if (app.isPackaged) return path.join(process.resourcesPath, "icons", `icon.${extension}`);
  return path.join(__dirname, "..", "build", `icon.${extension}`);
}

// Temporary bounded diagnostics contain only icon metadata, never process env.
function recordIconDiagnostic(details) {
  const fs = require("fs");
  try {
    const folder = path.join(app.getPath("userData"), "diagnostics");
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, "window-icons.jsonl");
    if (fs.existsSync(file) && fs.statSync(file).size > 1024 * 1024) {
      fs.rmSync(file + ".1", { force: true });
      fs.renameSync(file, file + ".1");
    }
    fs.appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), ...details }) + "\n");
  } catch {
    console.error("Could not write window icon diagnostics.");
  }
}

// Compare resources decoded by Electron with the icon exposed by Windows.
async function diagnoseWindowIcons() {
  const fs = require("fs");
  const resources = {};
  for (const extension of ["ico", "png"]) {
    const file = appIcon(extension);
    const image = nativeImage.createFromPath(file);
    resources[extension] = {
      exists: fs.existsSync(file), empty: image.isEmpty(), size: image.getSize(),
      fileHash: fs.existsSync(file) ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null,
    };
  }
  recordIconDiagnostic({ event: "window-created", packaged: app.isPackaged,
    electron: process.versions.electron, resources, configuredAppId: appUserModelId });
  try {
    const image = await app.getFileIcon(process.execPath, { size: "normal" });
    recordIconDiagnostic({ event: "windows-executable-icon", empty: image.isEmpty(),
      size: image.getSize(), imageHash: createHash("sha256").update(image.toPNG()).digest("hex") });
  } catch {
    recordIconDiagnostic({ event: "windows-executable-icon", failed: true });
  }
  diagnoseNativeWindowIcon();
}

// Read the live HWND icons without changing window state or Windows caches.
function diagnoseNativeWindowIcon() {
  const handle = mainWindow.getNativeWindowHandle();
  const windowId = handle.length === 8 ? handle.readBigUInt64LE().toString() : handle.readUInt32LE().toString();
  const script = `
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class WindowIconProbe {
 [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr wp, IntPtr lp, uint flags, uint timeout, out IntPtr result);
 [DllImport("user32.dll", EntryPoint="GetClassLongPtrW")] public static extern IntPtr GetClassLongPtr(IntPtr h, int index);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern uint PrivateExtractIcons(string file,int index,int x,int y,IntPtr[] icons,uint[] ids,uint count,uint flags);
 [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr icon);
}
'@
function Get-IconDigest($icon) {
 $bitmap = $icon.ToBitmap()
 $stream = New-Object System.IO.MemoryStream
 $hasher = [Security.Cryptography.SHA256]::Create()
 try {
  $bitmap.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
  return @{ width=$bitmap.Width; height=$bitmap.Height; hash=[BitConverter]::ToString($hasher.ComputeHash($stream.ToArray())) }
 } finally { $hasher.Dispose(); $stream.Dispose(); $bitmap.Dispose() }
}
$window = [IntPtr]([long]$env:NOTETAKER_DIAG_WINDOW)
$results = @{}
foreach ($kind in @(0,1,2)) {
 $iconHandle = [IntPtr]::Zero
 [void][WindowIconProbe]::SendMessageTimeout($window,127,[IntPtr]$kind,[IntPtr]::Zero,2,1000,[ref]$iconHandle)
 $results["window_"+$kind] = if ($iconHandle -ne [IntPtr]::Zero) { Get-IconDigest ([Drawing.Icon]::FromHandle($iconHandle)) } else { $null }
}
foreach ($index in @(-14,-34)) {
 $iconHandle = [WindowIconProbe]::GetClassLongPtr($window,$index)
 $results["class_"+$index] = if ($iconHandle -ne [IntPtr]::Zero) { Get-IconDigest ([Drawing.Icon]::FromHandle($iconHandle)) } else { $null }
}
foreach ($size in @(16,32,48)) {
 $icons = New-Object IntPtr[] 1
 $ids = New-Object uint32[] 1
 [void][WindowIconProbe]::PrivateExtractIcons($env:NOTETAKER_DIAG_ICON,0,$size,$size,$icons,$ids,1,0)
 if ($icons[0] -ne [IntPtr]::Zero) {
  try { $results["expected_"+$size] = Get-IconDigest ([Drawing.Icon]::FromHandle($icons[0])) }
  finally { [void][WindowIconProbe]::DestroyIcon($icons[0]) }
 }
}
$results | ConvertTo-Json -Depth 4 -Compress
`;
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script], {
    windowsHide: true,
    env: { ...process.env, NOTETAKER_DIAG_WINDOW: windowId, NOTETAKER_DIAG_ICON: appIcon() },
  });
  let output = "";
  const timeout = setTimeout(() => child.kill(), 15000);
  child.stdout.on("data", (data) => { if (output.length < 16384) output += data.toString(); });
  // Never persist PowerShell's raw errors, which can include local paths.
  child.stderr.resume();
  child.on("error", () => { clearTimeout(timeout); recordIconDiagnostic({ event: "native-window-icons", failed: true }); });
  child.on("close", (code) => {
    clearTimeout(timeout);
    try {
      if (code !== 0) throw new Error("Probe failed");
      recordIconDiagnostic({ event: "native-window-icons", icons: JSON.parse(output) });
    } catch {
      recordIconDiagnostic({ event: "native-window-icons", failed: true, exitCode: code });
    }
  });
}

function backendCommand(worker = false) {
  if (app.isPackaged) {
    return {
      executable: path.join(process.resourcesPath, "backend", "notetaker-backend.exe"),
      args: worker ? ["--worker"] : [],
    };
  }
  const projectRoot = path.resolve(__dirname, "..", "..");
  return {
    executable: process.env.NOTETAKER_PYTHON || path.join(projectRoot, ".venv", "Scripts", "python.exe"),
    args: worker ? ["manage.py", "process_jobs"] : ["-m", "config.server"],
    cwd: path.join(projectRoot, "backend"),
  };
}

function startBackend() {
  const projectRoot = path.resolve(__dirname, "..", "..");
  const dataDir = isDev ? path.join(projectRoot, "data") : app.getPath("userData");
  if (!isDev) {
    const fs = require("fs");
    const database = path.join(dataDir, "notetaker.sqlite3");
    if (!fs.existsSync(database)) {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.copyFileSync(path.join(process.resourcesPath, "backend-template", "notetaker.sqlite3"), database);
    }
  }
  const gitlabCredential = readGitLabToken();
  const env = {
    ...process.env,
    NOTETAKER_API_TOKEN: apiToken,
    NOTETAKER_DATA_DIR: dataDir,
    NOTETAKER_DIAGNOSTICS: "1",
    NOTETAKER_GITLAB_TOKEN: gitlabCredential.token,
    NOTETAKER_GITLAB_TOKEN_ORIGIN: gitlabCredential.base_url,
    WHISPER_MODEL: isDev
      ? path.join(projectRoot, "models", "faster-whisper-medium")
      : path.join(process.resourcesPath, "models", "faster-whisper-medium"),
    DIARIZATION_SEGMENTATION_MODEL: isDev
      ? path.join(projectRoot, "models", "sherpa-onnx-pyannote-segmentation-3-0", "model.onnx")
      : path.join(process.resourcesPath, "models", "sherpa-onnx-pyannote-segmentation-3-0", "model.onnx"),
    DIARIZATION_EMBEDDING_MODEL: isDev
      ? path.join(projectRoot, "models", "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx")
      : path.join(process.resourcesPath, "models", "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx"),
  };
  for (const command of [backendCommand(), backendCommand(true)]) {
    const child = spawn(command.executable, command.args, {
      cwd: command.cwd,
      env,
      windowsHide: true,
    });

    backendProcesses.push(child);
    if (command.args.includes("--worker") || command.args.includes("process_jobs")) {
      child.once("spawn", () => {
        try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); }
        catch (error) { console.warn("Unable to lower processing priority:", error.message); }
      });
    }

    child.stdout.on("data", (data) => {
      console.log(`[backend stdout] ${data.toString()}`);
    });

    child.stderr.on("data", (data) => {
      console.error(`[backend stderr] ${data.toString()}`);
    });

    child.on("exit", (code, signal) => {
      console.error(`[backend exit] code=${code} signal=${signal}`);
    });

    child.on("error", (error) => {
      console.error("[backend process error]", error);
    });
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: "#0d1117",
    icon: appIcon(),
    show: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      // Match one native Zoom Out step; menu and keyboard controls remain available.
      zoomFactor: 1.2 ** -0.5,
    },
  });
  if (process.platform === "win32") {
    mainWindow.setAppDetails({
      appId: appUserModelId,
      appIconPath: appIcon(),
      appIconIndex: 0,
      relaunchDisplayName: appDisplayName,
    });
    diagnoseWindowIcons().catch(() => recordIconDiagnostic({ event: "window-diagnostics", failed: true }));
  }
  mainWindow.webContents.on("did-fail-load", (_event, code, description, url) => {
    console.error(`Failed to load ${url}: ${code} ${description}`);
  });
  if (isDev) mainWindow.loadURL("http://127.0.0.1:5173");
  else mainWindow.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  mainWindow.on("close", (event) => {
    if (!app.isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// Native clicks dispatch fixed commands; the renderer owns the capture lifecycle.
function sendTrayCommand(action) {
  if (!mainWindow || mainWindow.isDestroyed() || !trayControls.ready || trayControls.busy) return;
  if (action === "start-meeting") {
    if (trayControls.recording) return;
    // One native activation is allowed after pending microphone uploads finish.
    captureStartPermitUntil = Date.now() + 120000;
    showMainWindow();
  } else if (action === "stop-meeting") {
    if (!trayControls.recording) return;
  } else if (action === "toggle-listening") {
    if (trayControls.recording) return;
    if (!trayControls.listeningEnabled) showMainWindow();
  } else return;
  trayControls = { ...trayControls, busy: true };
  tray?.rebuild();
  mainWindow.webContents.send("tray:command", action);
}

function createTray() {
  // Pass the multi-resolution ICO path to Windows instead of flattening it to 16px.
  const windowsIcon = appIcon();
  const useWindowsIcon = process.platform === "win32" && !nativeImage.createFromPath(windowsIcon).isEmpty();
  const icon = useWindowsIcon ? windowsIcon : nativeImage.createFromPath(appIcon("png"));
  if (!useWindowsIcon && icon.isEmpty()) throw new Error("Não foi possível carregar o ícone da bandeja.");
  tray = new Tray(icon);
  tray.setToolTip(appDisplayName);
  const rebuild = () => tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Abrir Nexus AI", click: showMainWindow },
    { label: "Iniciar reunião", enabled: trayControls.ready && !trayControls.busy && !trayControls.recording, click: () => sendTrayCommand("start-meeting") },
    ...(trayControls.recording ? [{ label: "Terminar gravação", enabled: !trayControls.busy, click: () => sendTrayCommand("stop-meeting") }] : []),
    { label: trayControls.listeningEnabled ? "Desativar escuta ativa" : "Ativar escuta ativa", enabled: trayControls.ready && !trayControls.busy && !trayControls.recording, click: () => sendTrayCommand("toggle-listening") },
    { type: "separator" },
    { label: "Sair", click: () => { app.isQuitting = true; app.quit(); } },
  ]));
  tray.rebuild = rebuild;
  rebuild();
  tray.on("double-click", showMainWindow);
}

app.whenReady().then(() => {
  if (!hasSingleInstanceLock) return;
  app.setAppUserModelId(appUserModelId);
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(["media", "notifications"].includes(permission));
  });
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    const sources = await desktopCapturer.getSources({ types: ["screen"] });
    callback({ video: sources[0], audio: "loopback" });
  });
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const allowed = /^(file:|blob:|devtools:|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/)/.test(details.url);
    callback({ cancel: !allowed });
  });
  startBackend();
  createWindow();
  createTray();
  setupOutlook({ app, ipcMain, safeStorage, shell, Notification, getWindow: () => mainWindow,
    localApi: async (route, method = "GET", body) => {
      const response = await fetch(apiBase + route, {
        method, redirect: "error", signal: AbortSignal.timeout(30000),
        headers: { Accept: "application/json", "X-Local-Token": apiToken, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const source = `Serviço local Outlook ${route}`;
      const result = await readOutlookJson(response, source);
      if (!response.ok) {
        const detail = typeof result === "string" ? result : typeof result?.detail === "string" ? result.detail : Array.isArray(result) ? result.filter((item) => typeof item === "string").join(" ") : "Não foi possível atualizar a integração Outlook no serviço local.";
        throw new Error(`${source} (HTTP ${response.status}): ${detail}`);
      }
      return result;
    },
  });
});

ipcMain.handle("config:get", () => ({ apiBase, apiToken, version: app.getVersion() }));
/** Read the existing local calendar/session API without exposing its token. */
async function meetingCalendarRequest(route) {
  const response = await fetch(apiBase + route, {
    redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { Accept: "application/json", "X-Local-Token": apiToken },
  });
  const result = await readOutlookJson(response, "Calendário de reuniões automáticas");
  if (!response.ok) throw new Error(result?.detail || "Não foi possível consultar o calendário de reuniões.");
  return result;
}

/** Restrict scheduled capture to timed, available occurrences currently in progress. */
function availableScheduledMeeting(event, now = Date.now()) {
  return event && !event.all_day && !event.cancelled && event.available !== false &&
    event.details?.response !== "declined" && Date.parse(event.starts_at) <= now && now < Date.parse(event.ends_at);
}

/** Offer each occurrence once, near its start, without interrupting another capture. */
async function pollScheduledMeetings() {
  if (automaticMeetingMode !== "scheduled" || scheduledMeetingPoll || !mainWindow || mainWindow.isDestroyed() ||
      mainWindow.webContents.isLoading() || !trayControls.ready || trayControls.busy || trayControls.recording) return;
  const now = Date.now();
  if (pendingScheduledMeeting && pendingScheduledMeeting.expiresAt > now) return;
  pendingScheduledMeeting = null;
  scheduledMeetingPoll = true;
  try {
    const config = await meetingCalendarRequest("/outlook/");
    if (!config.enabled) return;
    const query = new URLSearchParams({ start: new Date(now - 60000).toISOString(), end: new Date(now + 1).toISOString() });
    const events = await meetingCalendarRequest(`/outlook/events/?${query}`);
    if (!Array.isArray(events)) throw new Error("Lista de reuniões agendadas inválida.");
    for (const [key, endsAt] of offeredScheduledMeetings) if (endsAt < now) offeredScheduledMeetings.delete(key);
    const candidates = events.filter((event) => availableScheduledMeeting(event, now) && Date.parse(event.starts_at) >= now - 60000)
      .sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at) || a.id - b.id);
    for (const event of candidates) {
      const key = `${event.id}:${event.starts_at}`;
      if (offeredScheduledMeetings.has(key)) continue;
      if (event.session) {
        const session = await meetingCalendarRequest(`/sessions/${event.session}/`);
        if (session.status !== "scheduled") continue;
      }
      if (automaticMeetingMode !== "scheduled" || trayControls.busy || trayControls.recording || mainWindow.isDestroyed()) return;
      const offer = { event, requestId: randomBytes(16).toString("hex"), expiresAt: Date.now() + 120000, authorized: false };
      offeredScheduledMeetings.set(key, Date.parse(event.ends_at));
      pendingScheduledMeeting = offer;
      mainWindow.webContents.send("meeting:scheduled", { event, requestId: offer.requestId });
      break;
    }
  } finally { scheduledMeetingPoll = false; }
}

/** Apply one automatic-start mode and keep scheduled polling independent of window focus. */
ipcMain.handle("meeting:automatic:set-mode", (event, mode) => {
  if (event.sender !== mainWindow?.webContents || !["off", "scheduled", "detected"].includes(mode)) throw new Error("Pedido inválido.");
  if (mode !== automaticMeetingMode) {
    automaticMeetingMode = mode;
    pendingScheduledMeeting = null;
    clearInterval(scheduledMeetingTimer);
    scheduledMeetingTimer = null;
    if (mode === "scheduled") {
      const poll = () => pollScheduledMeetings().catch((error) => console.error("[scheduled meetings]", error.message));
      scheduledMeetingTimer = setInterval(poll, 15000);
      poll();
    }
  }
  return meetingDetector.setEnabled(mode === "detected");
});

/** Authorize only an occurrence offered by the main process, rechecking live calendar state. */
ipcMain.handle("meeting:scheduled:authorize", async (event, requestId) => {
  const pending = pendingScheduledMeeting;
  if (event.sender !== mainWindow?.webContents || automaticMeetingMode !== "scheduled" || !pending ||
      pending.requestId !== requestId || pending.authorized || pending.expiresAt <= Date.now() || trayControls.recording) throw new Error("O início agendado já não está disponível.");
  const config = await meetingCalendarRequest("/outlook/");
  const calendarEvent = await meetingCalendarRequest(`/outlook/events/${pending.event.id}/`);
  if (!config.enabled || !availableScheduledMeeting(calendarEvent) || calendarEvent.starts_at !== pending.event.starts_at) throw new Error("Esta reunião já não está disponível para iniciar automaticamente.");
  if (calendarEvent.session) {
    const session = await meetingCalendarRequest(`/sessions/${calendarEvent.session}/`);
    if (session.status !== "scheduled") throw new Error("Esta reunião já foi iniciada.");
  }
  if (automaticMeetingMode !== "scheduled" || pendingScheduledMeeting !== pending || pending.expiresAt <= Date.now() || trayControls.recording) throw new Error("O início agendado foi cancelado.");
  pending.authorized = true;
});

/** Revoke the matching scheduled offer when its prompt is cancelled or dismissed. */
ipcMain.handle("meeting:scheduled:dismiss", (event, requestId) => {
  if (event.sender !== mainWindow?.webContents) throw new Error("Pedido inválido.");
  if (pendingScheduledMeeting?.requestId === requestId) pendingScheduledMeeting = null;
});

ipcMain.handle("meeting:detection:set", (event, enabled) => {
  if (event.sender !== mainWindow?.webContents || typeof enabled !== "boolean") throw new Error("Pedido inválido.");
  return meetingDetector.setEnabled(enabled);
});
// Preserve one explicit button start while active-listening uploads finish.
ipcMain.handle("meeting:capture:authorize", (event) => {
  if (event.sender !== mainWindow?.webContents) throw new Error("Pedido inválido.");
  captureStartPermitUntil = Date.now() + 120000;
});
// Grant activation after a detected call, an explicit start or an authorized calendar occurrence.
// No renderer-supplied JavaScript crosses this bridge.
ipcMain.handle("meeting:capture:activate", async (event) => {
  const detectedCall = meetingDetector.enabled && meetingDetector.state.calls.length && !meetingDetector.state.error;
  const explicitStart = Date.now() < captureStartPermitUntil;
  const scheduledStart = automaticMeetingMode === "scheduled" && pendingScheduledMeeting?.authorized && pendingScheduledMeeting.expiresAt > Date.now() && Date.parse(pendingScheduledMeeting.event.ends_at) > Date.now();
  if (event.sender !== mainWindow?.webContents || (!detectedCall && !explicitStart && !scheduledStart)) {
    throw new Error("Não existe um início de reunião autorizado. Usa Iniciar reunião para tentar novamente.");
  }
  captureStartPermitUntil = 0;
  if (scheduledStart) pendingScheduledMeeting = null;
  await mainWindow.webContents.executeJavaScript("window.dispatchEvent(new Event('notetaker:request-display-media')); void 0;", true);
});

// The token is encrypted by Windows and is never returned to the renderer.
function readGitLabToken() {
  const fs = require("fs");
  const tokenPath = path.join(app.getPath("userData"), "gitlab-token.enc");
  if (!fs.existsSync(tokenPath)) return { token: "", base_url: "" };
  try {
    if (!safeStorage.isEncryptionAvailable()) throw new Error("Encryption unavailable");
    const credential = JSON.parse(safeStorage.decryptString(fs.readFileSync(tokenPath)));
    const origin = new URL(credential.base_url);
    if (typeof credential.token !== "string" || origin.protocol !== "https:" || origin.origin !== credential.base_url) throw new Error("Invalid credential binding");
    return credential;
  } catch {
    console.error("Não foi possível desbloquear o token GitLab. Introduz novamente o token nas definições.");
    return { token: "", base_url: "" };
  }
}

// Only a masked hint crosses IPC; the saved token remains in the main process.
ipcMain.handle("gitlab:token-preview", (event) => {
  if (event.sender !== mainWindow?.webContents) throw new Error("Pedido de credencial inválido.");
  const { token } = readGitLabToken();
  return token.length > 6 ? `${token.slice(0, 3)}****${token.slice(-3)}` : token ? "****" : "";
});

ipcMain.handle("gitlab:token", async (event, value) => {
  if (event.sender !== mainWindow?.webContents || typeof value !== "string" || value.length > 4096 || /[\r\n]/.test(value)) {
    throw new Error("Pedido de credencial inválido.");
  }
  if (value.trim() && !safeStorage.isEncryptionAvailable()) throw new Error("Proteção de credenciais Windows indisponível.");
  const fs = require("fs");
  const tokenPath = path.join(app.getPath("userData"), "gitlab-token.enc");
  const token = value.trim();
  const settingsResponse = await fetch(apiBase + "/gitlab/", { headers: { "X-Local-Token": apiToken } });
  if (!settingsResponse.ok) throw new Error("Não foi possível consultar a configuração GitLab.");
  const config = await settingsResponse.json();
  const response = await fetch(apiBase + "/gitlab/credentials/", {
    method: "POST", headers: { "X-Local-Token": apiToken, "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
  if (!response.ok) throw new Error("Não foi possível guardar a credencial no backend local.");
  fs.mkdirSync(app.getPath("userData"), { recursive: true });
  if (token) fs.writeFileSync(tokenPath, safeStorage.encryptString(JSON.stringify({ token, base_url: config.base_url })));
  else if (fs.existsSync(tokenPath)) fs.unlinkSync(tokenPath);
  return { has_token: Boolean(token) };
});

ipcMain.handle("gitlab:open", async (event, value) => {
  if (event.sender !== mainWindow?.webContents) throw new Error("Pedido inválido.");
  const url = new URL(value);
  const response = await fetch(apiBase + "/gitlab/", { headers: { "X-Local-Token": apiToken } });
  if (!response.ok) throw new Error("Não foi possível consultar a configuração GitLab.");
  const config = await response.json();
  if (url.protocol !== "https:" || url.origin !== config.base_url || url.username || url.password) throw new Error("Ligação GitLab inválida.");
  await shell.openExternal(url.href);
});
ipcMain.handle("notification:capture:dismiss", (event) => {
  if (event.sender !== mainWindow?.webContents) return false;
  dismissCaptureReminder();
  return true;
});
ipcMain.handle("notification:capture-start:dismiss", (event, requestId) => {
  if (event.sender !== mainWindow?.webContents || typeof requestId !== "string") return false;
  dismissCaptureStart(requestId);
  return true;
});
/** Use authenticated loopback requests for native reminder actions while the window is minimized. */
async function reminderRequest(id, action = "") {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("Lembrete inválido.");
  const response = await fetch(`${apiBase}/reminders/${id}/${action ? `${action}/` : ""}`, {
    method: action ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { "X-Local-Token": apiToken, Accept: "application/json" },
  });
  const result = await readOutlookJson(response, "Serviço local de lembretes");
  if (!response.ok) throw new Error(typeof result?.detail === "string" ? result.detail : "Não foi possível atualizar o lembrete.");
  return result;
}

ipcMain.handle("notification:show", async (event, payload) => {
  if (event.sender !== mainWindow?.webContents) return false;
  if (!Notification.isSupported()) return false;
  const isCaptureReminder = payload.target?.kind === "capture-reminder";
  const isCaptureStart = payload.target?.kind === "capture-start" && typeof payload.target.request_id === "string";
  const reminderId = payload.target?.reminder_id;
  const isTaskReminder = payload.target?.kind === "task" && Number.isSafeInteger(reminderId);
  let recurring = false;
  if (isTaskReminder) {
    const reminder = await reminderRequest(reminderId);
    // Superseded, cancelled and silenced claims need neither a notification nor another delivery attempt.
    if (reminder.task !== payload.target.object_id || reminder.silenced_at || reminder.status === "cancelled" || ["done", "cancelled"].includes(reminder.task_status) || reminder.notified_at !== payload.target.claimed_at) return { skipped: true };
    recurring = reminder.repeat_interval_minutes > 0;
  }
  if (isCaptureReminder) dismissCaptureReminder();
  if (isCaptureStart) dismissCaptureStart();
  const notification = new Notification({
    title: payload.title, body: payload.body,
    ...(isCaptureReminder ? {
      actions: [{ type: "button", text: "Sim" }, { type: "button", text: "Não" }],
    } : isCaptureStart ? { actions: [{ type: "button", text: "Cancelar gravação" }] }
      : recurring ? { actions: [{ type: "button", text: "Silenciar lembrete" }] } : {}),
  });
  if (isCaptureReminder) captureReminder = notification;
  if (isCaptureStart) captureStartNotice = { notification, requestId: payload.target.request_id };
  // Retain each notification until Windows dismisses it or delivers its click.
  activeNotifications.add(notification);
  if (isTaskReminder) {
    if (!taskReminderNotices.has(reminderId)) taskReminderNotices.set(reminderId, new Set());
    taskReminderNotices.get(reminderId).add(notification);
  }
  const release = () => {
    activeNotifications.delete(notification);
    const notices = taskReminderNotices.get(reminderId);
    notices?.delete(notification);
    if (notices && !notices.size) taskReminderNotices.delete(reminderId);
  };
  notification.on("close", release);
  notification.on("failed", release);
  if (isCaptureStart) notification.on("action", (details) => {
    if (details.actionIndex !== 0 || captureStartNotice?.notification !== notification) return;
    dismissCaptureStart(payload.target.request_id);
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("notification:action", {
      ...payload.target, action: "cancel",
    });
  });
  if (isCaptureReminder) notification.on("action", (details) => {
    // Only the latest prompt can affect the current recording.
    if (captureReminder !== notification || ![0, 1].includes(details.actionIndex)) return;
    dismissCaptureReminder();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("notification:action", {
        ...payload.target, action: details.actionIndex === 0 ? "stop" : "continue",
      });
    }
  });
  if (recurring) notification.on("action", async (details) => {
    if (details.actionIndex !== 0) return;
    try {
      await reminderRequest(reminderId, "silence");
      for (const notice of [...(taskReminderNotices.get(reminderId) || [])]) notice.close();
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("notification:action", { kind: "task-reminder", reminder_id: reminderId });
    } catch (failure) {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("notification:action", { kind: "task-reminder", error: failure.message });
    }
  });
  notification.on("click", () => {
    release();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    mainWindow.webContents.send("notification:open", payload.target || {});
  });
  if (!isTaskReminder) { notification.show(); return true; }
  // A failed native delivery releases its durable reservation in the renderer for retry.
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { notification.close(); release(); resolve(false); }, 10000);
    notification.once("show", () => { clearTimeout(timer); resolve(true); });
    notification.once("failed", () => { clearTimeout(timer); resolve(false); });
    try { notification.show(); }
    catch (failure) { clearTimeout(timer); release(); reject(failure); }
  });
});
ipcMain.handle("export:pdf", async (_event, { defaultPath }) => {
  const suggestedPath = defaultPath
    ? (path.isAbsolute(defaultPath) ? defaultPath : path.join(app.getPath("documents"), defaultPath))
    : path.join(app.getPath("documents"), `nexus-${Date.now()}.pdf`);
  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath: suggestedPath,
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  if (result.canceled || !result.filePath) return null;
  const data = await mainWindow.webContents.printToPDF({ printBackground: true });
  require("fs").writeFileSync(result.filePath, data);
  return result.filePath;
});
ipcMain.handle("export:text", async (_event, { content, defaultPath }) => {
  const isHtml = path.extname(defaultPath || "").toLowerCase() === ".html";
  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath: defaultPath || path.join(app.getPath("documents"), `nexus-${Date.now()}.md`),
    filters: [isHtml
      ? { name: "HTML", extensions: ["html"] }
      : { name: "Markdown", extensions: ["md"] }],
  });
  if (result.canceled || !result.filePath) return null;
  require("fs").writeFileSync(result.filePath, content, "utf8");
  return result.filePath;
});
ipcMain.on("capture:state", (_event, state) => {
  captureState = ["active-listening", "meeting"].includes(state) ? state : "paused";
  tray?.rebuild();
});

// Accept control state only from this window, never from other renderer senders.
ipcMain.on("tray:state", (event, state) => {
  if (event.sender !== mainWindow?.webContents || !state ||
      ["recording", "listeningEnabled", "busy"].some((key) => typeof state[key] !== "boolean")) return;
  trayControls = { ready: true, recording: state.recording, listeningEnabled: state.listeningEnabled, busy: state.busy };
  if (!state.busy) captureStartPermitUntil = 0;
  tray?.rebuild();
});

ipcMain.on("display-awake:set", (_event, enabled) => {
  updatePowerSaveBlocker(enabled);
});
ipcMain.handle("login:get", () => app.getLoginItemSettings().openAtLogin);
ipcMain.handle("login:set", (_event, enabled) => {
  app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
  return app.getLoginItemSettings().openAtLogin;
});

app.on("before-quit", () => {
  app.isQuitting = true;
  clearInterval(scheduledMeetingTimer);
  dismissCaptureReminder();
  meetingDetector.setEnabled(false);
  backendProcesses.forEach((process) => process.kill());
});
app.on("window-all-closed", () => {});
