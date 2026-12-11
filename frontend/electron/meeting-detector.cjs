const { spawn } = require("child_process");
const { createInterface } = require("readline");
const path = require("path");
const { readFileSync } = require("fs");

// Keep UI Automation outside Electron: a stalled provider must not block the app.
class MeetingDetector {
  constructor(onState) {
    this.onState = onState;
    this.enabled = false;
    this.state = { calls: [], error: "" };
    this.samples = new Map();
    this.unknown = new Set();
    this.sessionSequence = 0;
  }

  publish(error = "") {
    this.state = { calls: [...this.samples.values()].filter((item) => item.active).map(({ id, name, sessionId, confirmed }) => ({ id, name, sessionId, confirmed: confirmed !== false && !this.unknown.has(id) })), error };
    this.onState(this.state);
  }

  invalidateObservation() {
    // Unknown/error gaps break consecutive presence/absence evidence.
    for (const item of this.samples.values()) {
      item.hits = 0;
      item.absentSince = null;
      item.confirmed = false;
    }
  }

  setEnabled(enabled) {
    this.enabled = enabled;
    if (!enabled) {
      clearTimeout(this.retry);
      this.retry = null;
      clearInterval(this.watchdog);
      const child = this.child;
      this.child = null;
      child?.kill();
      this.samples.clear();
      this.unknown.clear();
      this.publish();
    } else if (!this.child && !this.retry) this.start();
    return this.state;
  }

  start() {
    if (process.platform !== "win32") {
      this.publish("A deteção automática de reuniões requer Windows.");
      return;
    }
    const executable = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    // Electron can read inside app.asar; PowerShell cannot open paths in it.
    // Pass the bundled script in memory, without copying executable files.
    const script = readFileSync(path.join(__dirname, "meeting-detector.ps1"), "utf8");
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const child = spawn(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    let lastSample = Date.now();
    let consecutiveQueryErrors = 0;
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (this.child !== child) return;
      try {
        const sample = JSON.parse(line);
        if (!Array.isArray(sample.calls)) throw new Error("Invalid detector response");
        lastSample = Date.now();
        // Unknown observations never rearm a manually stopped meeting.
        if (sample.error) {
          // Retry transient failures silently, preserving the last confirmed calls.
          consecutiveQueryErrors += 1;
          this.invalidateObservation();
          this.publish(consecutiveQueryErrors >= 3 ? "Não foi possível consultar as chamadas Teams/Webex. A deteção voltará a tentar." : "");
          return;
        }
        consecutiveQueryErrors = 0;
        this.unknown = new Set(sample.unknown || []);
        const calls = sample.calls.filter((call) => ["teams", "webex"].includes(call.id));
        const present = new Set(calls.map((call) => call.id));
        // Remember explicit end evidence without changing the existing 30-second
        // absence grace period. A later call gets its own cancellation identity.
        for (const id of sample.ended || []) {
          const item = this.samples.get(id);
          if (item) item.ended = true;
        }
        for (const call of calls) {
          const previous = this.samples.get(call.id);
          const item = previous && !previous.ended ? previous : { ...call, sessionId: ++this.sessionSequence, hits: 0, misses: 0, active: false };
          item.hits += 1; item.absentSince = null; item.confirmed = true;
          if (item.hits >= 2) item.active = true;
          this.samples.set(call.id, item);
        }
        for (const [id, item] of this.samples) {
          if (present.has(id)) continue;
          item.hits = 0; item.confirmed = false;
          // Hidden/shared-screen controls are unknown, never evidence of an ended call.
          if (this.unknown.has(id)) { item.absentSince = null; continue; }
          item.absentSince ??= Date.now();
          if (Date.now() - item.absentSince >= 30_000) this.samples.delete(id);
        }
        this.publish();
      } catch (error) {
        console.error("[meeting detector]", error.message);
        this.invalidateObservation();
        this.publish("Resposta inválida da deteção de reuniões.");
      }
    });
    child.stderr.on("data", () => {
      if (this.child === child) {
        this.invalidateObservation();
        this.publish("Não foi possível executar a deteção de reuniões.");
      }
    });
    const finish = () => {
      if (this.child !== child) return;
      this.child = null;
      lines.close();
      clearInterval(this.watchdog);
      if (!this.enabled) return;
      this.invalidateObservation();
      this.publish("Deteção de reuniões indisponível. A reiniciar…");
      this.retry = setTimeout(() => { this.retry = null; if (this.enabled) this.start(); }, 10_000);
    };
    child.on("error", finish);
    child.on("exit", finish);
    this.watchdog = setInterval(() => {
      // Allow the 15-second polling interval plus slow UI Automation providers.
      if (Date.now() - lastSample > 60_000) child.kill();
    }, 5000);
  }
}

module.exports = { MeetingDetector };
