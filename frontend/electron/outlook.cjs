// OAuth and Graph stay in the main process; the renderer only receives calendar metadata.
const fs = require("fs");
const path = require("path");
const http = require("http");
const { randomBytes, createHash } = require("crypto");

function setupOutlook({ app, ipcMain, safeStorage, shell, Notification, getWindow, localApi }) {
  const credentialPath = path.join(app.getPath("userData"), "outlook.enc");
  let credential = { client_id: "", tenant: "common" };
  let error = "";
  let busy = false;
  let checkingReminders = false;
  let cancelLogin = null;
  try {
    if (fs.existsSync(credentialPath)) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error("A proteção de credenciais Windows está indisponível.");
      credential = JSON.parse(safeStorage.decryptString(fs.readFileSync(credentialPath)));
    }
  } catch {
    error = "Não foi possível desbloquear a ligação Outlook. Configura novamente a conta.";
  }

  function persist(next) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error("A proteção de credenciais Windows está indisponível.");
    fs.mkdirSync(path.dirname(credentialPath), { recursive: true });
    const temporary = credentialPath + ".tmp";
    fs.writeFileSync(temporary, safeStorage.encryptString(JSON.stringify(next)));
    fs.renameSync(temporary, credentialPath);
    credential = next;
  }

  function validateConfiguration(value) {
    if (!value || typeof value.client_id !== "string" || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value.client_id)) {
      throw new Error("Indica um Client ID válido do Microsoft Entra.");
    }
    if (typeof value.tenant !== "string" || !/^(common|organizations|consumers|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(value.tenant)) {
      throw new Error("Indica common, organizations, consumers ou o Tenant ID.");
    }
    return { client_id: value.client_id, tenant: value.tenant };
  }

  async function tokenRequest(parameters) {
    const config = validateConfiguration(credential);
    const response = await fetch(`https://login.microsoftonline.com/${config.tenant}/oauth2/v2.0/token`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30000),
      body: new URLSearchParams({ client_id: config.client_id, ...parameters }),
    });
    const result = await response.json();
    if (!response.ok || typeof result.access_token !== "string") {
      throw new Error(result.error === "invalid_grant" ? "A autorização Outlook expirou. Volta a ligar a conta." : "A Microsoft não autorizou a ligação. Verifica a configuração e as permissões da aplicação.");
    }
    return result;
  }

  async function accessToken() {
    if (!credential.refresh_token) throw new Error("Liga primeiro a conta Outlook.");
    if (credential.expires_at > Date.now() + 60000) return credential.access_token;
    const result = await tokenRequest({ grant_type: "refresh_token", refresh_token: credential.refresh_token });
    persist({ ...credential, access_token: result.access_token, refresh_token: result.refresh_token || credential.refresh_token, expires_at: Date.now() + result.expires_in * 1000 });
    return credential.access_token;
  }

  async function graph(url, token) {
    // Calendar integration is read-only: Graph requests always use GET and no request body.
    const parsed = new URL(url);
    if (parsed.origin !== "https://graph.microsoft.com" || !parsed.pathname.startsWith("/v1.0/") || parsed.username || parsed.password) {
      throw new Error("A Microsoft devolveu um endereço de calendário inválido.");
    }
    const response = await fetch(parsed, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${token}`, Prefer: 'outlook.timezone="UTC", IdType="ImmutableId"' },
    });
    if (!response.ok) throw new Error(response.status === 401 ? "Volta a ligar a conta Outlook para renovar a autorização." : "Não foi possível consultar o Outlook. Verifica a ligação e as permissões do calendário.");
    return response.json();
  }

  async function status() {
    let backend = {};
    try { backend = await localApi("/outlook/"); }
    catch (nextError) { backend = { error: nextError.message }; }
    return { client_id: credential.client_id || "", tenant: credential.tenant || "common", connected: Boolean(credential.refresh_token), name: credential.name || "", busy, last_sync_at: backend.last_sync_at || null, error: error || backend.error || "" };
  }

  async function exclusive(operation) {
    if (busy) throw new Error("A ligação Outlook está ocupada. Tenta novamente dentro de instantes.");
    busy = true;
    try { const result = await operation(); error = ""; return result; }
    catch (nextError) { error = nextError.message; throw nextError; }
    finally { busy = false; }
  }

  function authorize() {
    // A bounded loopback callback plus state and PKCE protects the desktop public client.
    return new Promise((resolve, reject) => {
      const state = randomBytes(32).toString("base64url");
      const verifier = randomBytes(48).toString("base64url");
      let redirectUri;
      let finished = false;
      const finish = (failure, code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        cancelLogin = null;
        server.close();
        if (failure) reject(failure);
        else resolve({ code, redirect_uri: redirectUri, code_verifier: verifier });
      };
      const server = http.createServer((request, response) => {
        let url;
        try { url = new URL(request.url, "http://localhost"); }
        catch { response.writeHead(400).end("Pedido inválido."); return; }
        if (request.method !== "GET" || url.pathname !== "/callback" || url.searchParams.get("state") !== state || request.headers.host !== new URL(redirectUri).host) {
          response.writeHead(400).end("Pedido inválido.");
          return;
        }
        const code = url.searchParams.get("code");
        response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'" });
        response.end(code ? "Conta autorizada. Podes voltar ao Nexus AI." : "A autorização foi cancelada. Podes voltar ao Nexus AI.");
        finish(code ? null : new Error("A autorização Outlook foi cancelada."), code);
      });
      const timer = setTimeout(() => finish(new Error("A ligação Outlook expirou. Tenta novamente.")), 180000);
      cancelLogin = () => finish(new Error("A ligação Outlook foi cancelada."));
      server.on("error", () => finish(new Error("Não foi possível abrir o retorno local de autenticação.")));
      server.listen(0, "127.0.0.1", () => {
        redirectUri = `http://localhost:${server.address().port}/callback`;
        const url = new URL(`https://login.microsoftonline.com/${credential.tenant}/oauth2/v2.0/authorize`);
        url.search = new URLSearchParams({
          client_id: credential.client_id, response_type: "code", redirect_uri: redirectUri,
          response_mode: "query", scope: "offline_access User.Read Calendars.ReadBasic", state,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", prompt: "select_account",
        }).toString();
        shell.openExternal(url.toString()).catch(() => finish(new Error("Não foi possível abrir o browser para autenticar.")));
      });
    });
  }

  function range(value) {
    const start = value?.start ? new Date(value.start) : new Date(Date.now() - 7 * 86400000);
    const end = value?.end ? new Date(value.end) : new Date(Date.now() + 90 * 86400000);
    if (!Number.isFinite(+start) || !Number.isFinite(+end) || end <= start || end - start > 120 * 86400000) throw new Error("Intervalo de calendário inválido.");
    return { start: start.toISOString(), end: end.toISOString() };
  }

  async function synchronize(value) {
    const dates = range(value);
    const token = await accessToken();
    const events = [];
    let url = new URL("https://graph.microsoft.com/v1.0/me/calendarView");
    url.search = new URLSearchParams({ startDateTime: dates.start, endDateTime: dates.end, "$top": "500", "$select": "id,subject,start,end,isAllDay,isCancelled" }).toString();
    const pages = new Set();
    while (url) {
      if (pages.has(String(url)) || pages.size >= 1000) throw new Error("A resposta do calendário excedeu o limite de páginas.");
      pages.add(String(url));
      const result = await graph(url, token);
      if (!Array.isArray(result.value)) throw new Error("A Microsoft devolveu um calendário inválido.");
      for (const item of result.value) {
        const utc = (date) => {
          if (date?.timeZone !== "UTC" || typeof date.dateTime !== "string") throw new Error("O Outlook devolveu um fuso horário inesperado.");
          const parsed = new Date(/[zZ]$|[+-]\d\d:\d\d$/.test(date.dateTime) ? date.dateTime : date.dateTime + "Z");
          if (!Number.isFinite(+parsed)) throw new Error("O Outlook devolveu uma data inválida.");
          return parsed.toISOString();
        };
        events.push({ remote_id: item.id, title: (item.subject || "Reunião sem título").slice(0, 240), starts_at: utc(item.start), ends_at: utc(item.end), all_day: item.isAllDay === true, cancelled: item.isCancelled === true });
      }
      if (events.length > 20000) throw new Error("O calendário excedeu o limite de eventos por sincronização.");
      url = result["@odata.nextLink"] || null;
    }
    // Only publish after every page succeeded; an interrupted fetch cannot cancel cached events.
    await localApi("/outlook/", "PATCH", { enabled: true, account_id: credential.account_id, name: credential.name });
    return localApi("/outlook/sync/", "POST", { ...dates, account_id: credential.account_id, events });
  }

  function handle(name, callback) {
    ipcMain.handle(`outlook:${name}`, (event, value) => {
      if (event.sender !== getWindow()?.webContents) throw new Error("Pedido Outlook inválido.");
      return callback(value);
    });
  }
  handle("status", status);
  handle("configure", (value) => exclusive(async () => {
    const next = validateConfiguration(value);
    await localApi("/outlook/", "PATCH", { enabled: false });
    persist(next);
    return { saved: true };
  }));
  handle("connect", () => exclusive(async () => {
    validateConfiguration(credential);
    await localApi("/outlook/"); // Check the schema before opening a sign-in window.
    const callback = await authorize();
    const result = await tokenRequest({ grant_type: "authorization_code", ...callback });
    if (!result.refresh_token) throw new Error("A Microsoft não autorizou acesso offline. Verifica as permissões.");
    const user = await graph("https://graph.microsoft.com/v1.0/me?$select=id,displayName,mail,userPrincipalName", result.access_token);
    if (typeof user.id !== "string" || !user.id) throw new Error("Não foi possível identificar a conta Outlook.");
    persist({ ...credential, account_id: user.id, name: user.mail || user.userPrincipalName || user.displayName || "Outlook", access_token: result.access_token, refresh_token: result.refresh_token, expires_at: Date.now() + result.expires_in * 1000 });
    await synchronize();
    return { connected: true };
  }));
  handle("cancel", () => { cancelLogin?.(); return true; });
  handle("disconnect", () => exclusive(async () => {
    await localApi("/outlook/", "PATCH", { enabled: false });
    persist({ client_id: credential.client_id, tenant: credential.tenant });
    return { connected: false };
  }));
  handle("sync", (value) => exclusive(() => synchronize(value)));

  // Native scheduling continues while the window is minimized and claims survive app restarts.
  const retainedNotifications = new Set();
  async function reminders() {
    if (checkingReminders || busy || !credential.refresh_token || !Notification.isSupported()) return;
    checkingReminders = true;
    try {
      const due = await localApi("/outlook/events/due/");
      for (const event of due) {
        const claim = await localApi(`/outlook/events/${event.id}/notified/`, "POST", { stage: event.stage, starts_at: event.starts_at });
        if (!claim.claimed) continue;
        const release = async () => {
          try { await localApi(`/outlook/events/${event.id}/release/`, "POST", { stage: event.stage, starts_at: event.starts_at, claimed_at: claim.claimed_at }); }
          catch (nextError) { error = nextError.message; }
        };
        try {
          const notification = new Notification({ title: event.stage === "before" ? "Reunião dentro de 5 minutos" : "A reunião começa agora", body: event.title });
          retainedNotifications.add(notification);
          notification.on("close", () => retainedNotifications.delete(notification));
          notification.on("failed", () => { retainedNotifications.delete(notification); release(); });
          notification.on("click", () => {
            retainedNotifications.delete(notification);
            const window = getWindow();
            if (!window || window.isDestroyed()) return;
            if (window.isMinimized()) window.restore();
            window.show(); window.focus();
            window.webContents.send("notification:open", { kind: "outlook", object_id: event.id });
          });
          notification.show();
        } catch (nextError) { await release(); throw nextError; }
      }
    } catch (nextError) { error = nextError.message; }
    finally { checkingReminders = false; }
  }
  const syncTimer = setInterval(() => {
    if (credential.refresh_token && !busy) exclusive(() => synchronize()).catch(() => { /* status exposes the error */ });
  }, 60000);
  const reminderTimer = setInterval(reminders, 10000);
  const initialTimer = setTimeout(() => {
    if (credential.refresh_token && !busy) exclusive(() => synchronize()).catch(() => { /* status exposes the error */ });
  }, 5000);
  app.once("before-quit", () => { clearInterval(syncTimer); clearInterval(reminderTimer); clearTimeout(initialTimer); cancelLogin?.(); });
}

module.exports = { setupOutlook };
