const { contextBridge, ipcRenderer } = require("electron");


contextBridge.exposeInMainWorld("notetaker", {
  outlookStatus: () => ipcRenderer.invoke("outlook:status"),
  openOutlookMeeting: (id) => ipcRenderer.invoke("outlook:open", id),
  setOutlookEnabled: (enabled) => ipcRenderer.invoke("outlook:enabled", enabled),
  configureOutlook: (value) => ipcRenderer.invoke("outlook:configure", value),
  connectOutlook: () => ipcRenderer.invoke("outlook:connect"),
  cancelOutlookLogin: () => ipcRenderer.invoke("outlook:cancel"),
  disconnectOutlook: () => ipcRenderer.invoke("outlook:disconnect"),
  syncOutlook: (range) => ipcRenderer.invoke("outlook:sync", range),
  setMeetingDetection: (enabled) => ipcRenderer.invoke("meeting:detection:set", enabled),
  setAutomaticMeetingMode: (mode) => ipcRenderer.invoke("meeting:automatic:set-mode", mode),
  authorizeScheduledMeeting: (requestId) => ipcRenderer.invoke("meeting:scheduled:authorize", requestId),
  dismissScheduledMeeting: (requestId) => ipcRenderer.invoke("meeting:scheduled:dismiss", requestId),
  // Forward only the calendar occurrence offered by the main process.
  onScheduledMeeting: (callback) => {
    const listener = (_event, offer) => callback(offer);
    ipcRenderer.on("meeting:scheduled", listener);
    return () => ipcRenderer.removeListener("meeting:scheduled", listener);
  },
  // Only a current user gesture can authorize a delayed manual capture.
  authorizeMeetingCapture: () => {
    if (!navigator.userActivation.isActive) return Promise.reject(new Error("Usa Iniciar reunião para tentar novamente."));
    return ipcRenderer.invoke("meeting:capture:authorize");
  },
  activateMeetingCapture: () => ipcRenderer.invoke("meeting:capture:activate"),
  onMeetingDetection: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("meeting:detection", listener);
    return () => ipcRenderer.removeListener("meeting:detection", listener);
  },
  saveGitLabToken: (token) => ipcRenderer.invoke("gitlab:token", token),
  gitLabTokenPreview: () => ipcRenderer.invoke("gitlab:token-preview"),
  openGitLab: (url) => ipcRenderer.invoke("gitlab:open", url),
  config: () => ipcRenderer.invoke("config:get"),
  onNotificationOpen: (callback) => {
    const listener = (_event, target) => callback(target);
    ipcRenderer.on("notification:open", listener);
    return () => ipcRenderer.removeListener("notification:open", listener);
  },
  notify: (payload) => ipcRenderer.invoke("notification:show", payload),
  dismissCaptureReminder: () => ipcRenderer.invoke("notification:capture:dismiss"),
  dismissCaptureStart: (requestId) => ipcRenderer.invoke("notification:capture-start:dismiss", requestId),
  onNotificationAction: (callback) => {
    const listener = (_event, action) => callback(action);
    ipcRenderer.on("notification:action", listener);
    return () => ipcRenderer.removeListener("notification:action", listener);
  },
  exportPdf: (options) => ipcRenderer.invoke("export:pdf", options),
  exportText: (options) => ipcRenderer.invoke("export:text", options),
  setCaptureState: (state) => ipcRenderer.send("capture:state", state),
  setTrayState: (state) => ipcRenderer.send("tray:state", state),
  onTrayCommand: (callback) => {
    const listener = (_event, action) => callback(action);
    ipcRenderer.on("tray:command", listener);
    return () => ipcRenderer.removeListener("tray:command", listener);
  },
  setDisplayAwake: (enabled) => ipcRenderer.send("display-awake:set", enabled),
  getLaunchAtLogin: () => ipcRenderer.invoke("login:get"),
  setLaunchAtLogin: (enabled) => ipcRenderer.invoke("login:set", enabled),
});
