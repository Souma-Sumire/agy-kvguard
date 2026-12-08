/**
 * Zero-polling, event-driven CDP bridge for the inline KV-cache timer widget.
 * Discovers targets via browser-level `Target.setDiscoverTargets` and watches
 * `DevToolsActivePort` with `fs.watch` — zero `setInterval` timers.
 */
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const BINDING_NAME = "__agyKvguardTimerCall";

function getAntigravityProfileDir() {
  if (process.env.AGY_KVGUARD_HOST_PROFILE) return process.env.AGY_KVGUARD_HOST_PROFILE;
  const home = homedir();
  if (process.platform === "win32") {
    return join(process.env.APPDATA || join(home, "AppData", "Roaming"), "Antigravity");
  }
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", "Antigravity");
  }
  return join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "Antigravity");
}

function httpGetJson(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path: reqPath, method: "GET" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
        if (body.length > 1048576) req.destroy(new Error("Response too large"));
      });
      res.on("end", () => {
        try {
          if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode}`);
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(2000, () => req.destroy(new Error("Discovery timeout")));
    req.end();
  });
}

function isValidPageUrl(rawUrl) {
  try {
    const page = new URL(rawUrl);
    return (page.protocol === "http:" || page.protocol === "https:") && LOOPBACK.has(page.hostname);
  } catch {
    return false;
  }
}

function isValidTarget(target, port) {
  try {
    const ws = new URL(target.webSocketDebuggerUrl);
    return (
      target.type === "page" &&
      isValidPageUrl(target.url) &&
      ws.protocol === "ws:" &&
      LOOPBACK.has(ws.hostname) &&
      Number(ws.port) === port
    );
  } catch {
    return false;
  }
}

async function resolveCdpPort() {
  let port = Number(process.env.AGY_KVGUARD_CDP_PORT || 0);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    const portFile = join(getAntigravityProfileDir(), "DevToolsActivePort");
    const text = await readFile(portFile, "utf8");
    port = Number(text.split(/\r?\n/)[0]);
  }
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 0;
}

class CdpSession {
  constructor(target, widgetSource, onRequest, onClose) {
    this.id = target.id;
    this.url = target.webSocketDebuggerUrl;
    this.widgetSource = widgetSource;
    this.onRequest = onRequest;
    this.onClose = onClose;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
    this.frameId = null;
    this.closed = false;
    this.mounted = false;
  }

  async open() {
    if (!globalThis.WebSocket) throw new Error("Node WebSocket unavailable");
    this.ws = new globalThis.WebSocket(this.url);
    this.ws.addEventListener("message", (ev) => this.#onMessage(ev));
    this.ws.addEventListener("close", () => this.close());
    await new Promise((resolve, reject) => {
      const onOpen = () => { cleanup(); resolve(); };
      const onErr = () => { cleanup(); this.close(); reject(new Error("CDP connect error")); };
      const cleanup = () => {
        this.ws?.removeEventListener("open", onOpen);
        this.ws?.removeEventListener("error", onErr);
      };
      this.ws.addEventListener("open", onOpen, { once: true });
      this.ws.addEventListener("error", onErr, { once: true });
    });

    await this.command("Runtime.enable");
    await this.command("Page.enable");
    await this.command("Runtime.addBinding", { name: BINDING_NAME });
    const tree = await this.command("Page.getFrameTree").catch(() => null);
    this.frameId = tree?.frameTree?.frame?.id || null;
    await this.inject();
  }

  command(method, params = {}) {
    if (this.closed || this.ws?.readyState !== 1) {
      return Promise.reject(new Error("CDP disconnected"));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 5000);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async inject() {
    if (this.closed) return;
    try {
      await this.command("Runtime.evaluate", { expression: this.widgetSource });
      this.mounted = true;
    } catch {
      this.mounted = false;
    }
  }

  pushEvent(payload) {
    if (this.closed || !this.mounted) return;
    void this.command("Runtime.evaluate", {
      expression: `window.__agyKvguardTimerBridge?.push?.(${JSON.stringify(payload)})`
    }).catch(() => {});
  }

  #onMessage(ev) {
    let msg;
    try {
      if (typeof ev.data !== "string" || ev.data.length > 2097152) return;
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.id) {
      const item = this.pending.get(msg.id);
      if (!item) return;
      this.pending.delete(msg.id);
      clearTimeout(item.timer);
      if (msg.error) item.reject(new Error(msg.error.message || "CDP error"));
      else item.resolve(msg.result || {});
      return;
    }
    const p = msg.params || {};
    if (msg.method === "Runtime.executionContextsCleared") {
      this.mounted = false;
    } else if (msg.method === "Page.frameNavigated" && p.frame && !p.frame.parentId) {
      this.frameId = p.frame.id;
      this.mounted = false;
    } else if (
      msg.method === "Runtime.executionContextCreated" &&
      p.context?.auxData?.isDefault &&
      (!this.frameId || p.context.auxData.frameId === this.frameId) &&
      !this.mounted
    ) {
      void this.inject();
    } else if (msg.method === "Runtime.bindingCalled" && p.name === BINDING_NAME) {
      void this.#handleBindingCall(p);
    }
  }

  async #handleBindingCall(params) {
    let req;
    try {
      req = JSON.parse(params.payload);
      if (!Number.isSafeInteger(req?.id)) return;
    } catch {
      return;
    }
    let result;
    try {
      result = await this.onRequest(req.type, req.input || {});
    } catch (err) {
      result = { ok: false, error: String(err?.message || err || "request_failed") };
    }
    if (this.closed) return;
    const expr = `window.__agyKvguardTimerBridge?.resolve(${req.id},${JSON.stringify(result)})`;
    try {
      await this.command("Runtime.evaluate", {
        expression: expr,
        ...(params.executionContextId ? { contextId: params.executionContextId } : {})
      });
    } catch {}
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error("CDP closed"));
    }
    this.pending.clear();
    try { this.ws?.close(); } catch {}
    if (this.onClose) this.onClose(this.id);
  }
}

export class CdpBridge {
  constructor({ widgetSource, onRequest }) {
    this.widgetSource = widgetSource;
    this.onRequest = onRequest;
    this.sessions = new Map();
    this.browserWs = null;
    this.portWatcher = null;
    this.activePort = 0;
    this.stopped = false;
    this.connecting = false;
  }

  start() {
    this.stopped = false;
    const profileDir = getAntigravityProfileDir();
    try {
      this.portWatcher = fs.watch(profileDir, { persistent: false }, (_ev, filename) => {
        if (!filename || String(filename) === "DevToolsActivePort") {
          void this.connect();
        }
      });
      this.portWatcher.on?.("error", () => {});
    } catch {}
    void this.connect();
  }

  async connect() {
    if (this.stopped || this.connecting) return;
    this.connecting = true;
    try {
      const port = await resolveCdpPort().catch(() => 0);
      if (!port) return;
      if (port !== this.activePort && this.browserWs) {
        try { this.browserWs.close(); } catch {}
        this.browserWs = null;
      }
      this.activePort = port;

      // Attach to all currently open valid page targets
      const targets = await httpGetJson(port, "/json/list").catch(() => []);
      if (Array.isArray(targets)) {
        for (const t of targets) {
          if (isValidTarget(t, port)) void this.#attachTarget(t);
        }
      }

      // Subscribe to browser-level Target events so new tabs are discovered reactively (0 polling)
      if (!this.browserWs || this.browserWs.readyState > 1) {
        const ver = await httpGetJson(port, "/json/version").catch(() => null);
        if (ver?.webSocketDebuggerUrl && globalThis.WebSocket) {
          this.#openBrowserSocket(ver.webSocketDebuggerUrl, port);
        }
      }
    } finally {
      this.connecting = false;
    }
  }

  #openBrowserSocket(wsUrl, port) {
    const ws = new globalThis.WebSocket(wsUrl);
    this.browserWs = ws;
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ id: 1, method: "Target.setDiscoverTargets", params: { discover: true } }));
    });
    ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data || "")); } catch { return; }
      const info = msg.params?.targetInfo;
      if (
        (msg.method === "Target.targetCreated" || msg.method === "Target.targetInfoChanged") &&
        info?.type === "page" &&
        info.targetId &&
        isValidPageUrl(info.url) &&
        !this.sessions.has(info.targetId)
      ) {
        void this.#attachTarget({
          id: info.targetId,
          type: "page",
          url: info.url,
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${info.targetId}`
        });
      } else if (msg.method === "Target.targetDestroyed" && msg.params?.targetId) {
        const s = this.sessions.get(msg.params.targetId);
        if (s) s.close();
      }
    });
    ws.addEventListener("close", () => {
      if (this.browserWs === ws) this.browserWs = null;
    });
    ws.addEventListener("error", () => {});
  }

  async #attachTarget(target) {
    if (this.stopped || this.sessions.has(target.id)) return;
    const session = new CdpSession(target, this.widgetSource, this.onRequest, (id) => {
      this.sessions.delete(id);
    });
    this.sessions.set(target.id, session);
    try {
      await session.open();
    } catch {
      session.close();
    }
  }

  broadcastPush(payload = { type: "refresh" }) {
    for (const session of this.sessions.values()) {
      session.pushEvent(payload);
    }
  }

  stop() {
    this.stopped = true;
    if (this.portWatcher) {
      try { this.portWatcher.close(); } catch {}
      this.portWatcher = null;
    }
    if (this.browserWs) {
      try { this.browserWs.close(); } catch {}
      this.browserWs = null;
    }
    for (const session of this.sessions.values()) {
      session.close();
    }
    this.sessions.clear();
  }
}
