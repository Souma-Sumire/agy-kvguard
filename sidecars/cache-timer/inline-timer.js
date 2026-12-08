(() => {
  const WIDGET_VERSION = 17;
  if (window.__agyKvguardInlineTimerInstalled && window.__agyKvguardInlineTimerVersion === WIDGET_VERSION) return;
  if (typeof window.__agyKvguardInlineTimerCleanup === "function") {
    try { window.__agyKvguardInlineTimerCleanup(); } catch {}
  }
  window.__agyKvguardInlineTimerInstalled = true;
  window.__agyKvguardInlineTimerVersion = WIDGET_VERSION;

  const WIDGET_ATTR = "data-agy-kvguard-cache-timer";
  const GUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const CONV_MODEL_STORAGE_PREFIX = "agy-kvguard:conv-model:";
  const MODEL_VENDOR_RE = /\b(claude|gemini|gpt|deepseek|llama|qwen|grok|mistral)\b/gi;
  const CLAUDE_FAMILY_RE = /\b(opus|sonnet|haiku)\b/gi;
  const GEMINI_CODENAME_RE = /\b(neon|carbon|argon|hydrogen|helix|flash)\b/gi;
  const EFFORT_TIER_RE = /\b(minimal|low|medium|high|xhigh|max|none|off|thinking)\b/gi;
  const EFFORT_CONTROL_RE = /\b(minimal|low|medium|high|xhigh|max|thinking|effort|reasoning)\b|思考/i;
  const ZH_EFFORT_MAP = [
    [/极高|超高/g, " xhigh "],
    [/极低|最小/g, " minimal "],
    [/思考/g, " thinking "],
    [/关闭|无/g, " none "],
    [/低/g, " low "],
    [/中/g, " medium "],
    [/高/g, " high "]
  ];
  const convModelMemory = new Map();

  function normalizeModelId(name) {
    return String(name || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  }

  function extractEffortSet(text) {
    let mapped = String(text || "");
    for (const [re, token] of ZH_EFFORT_MAP) mapped = mapped.replace(re, token);
    return extractTokenSet(mapped, EFFORT_TIER_RE);
  }

  function extractTokenSet(text, re) {
    const out = new Set();
    const normalized = String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, " ");
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(normalized)) !== null) out.add(m[1]);
    return out;
  }

  function setsDisjoint(a, b) {
    if (a.size === 0 || b.size === 0) return false;
    for (const item of a) {
      if (b.has(item)) return false;
    }
    return true;
  }

  function isModelFamilyConflict(uiModel, backendModel) {
    const a = normalizeModelId(uiModel);
    const b = normalizeModelId(backendModel);
    if (!a || !b || a === b) return false;
    if ((a.length >= 5 && b.includes(a)) || (b.length >= 5 && a.includes(b))) return false;
    return (
      setsDisjoint(extractTokenSet(uiModel, MODEL_VENDOR_RE), extractTokenSet(backendModel, MODEL_VENDOR_RE)) ||
      setsDisjoint(extractTokenSet(uiModel, CLAUDE_FAMILY_RE), extractTokenSet(backendModel, CLAUDE_FAMILY_RE)) ||
      setsDisjoint(extractTokenSet(uiModel, GEMINI_CODENAME_RE), extractTokenSet(backendModel, GEMINI_CODENAME_RE)) ||
      setsDisjoint(extractEffortSet(uiModel), extractEffortSet(backendModel))
    );
  }

  function readUiModelName(modelEl) {
    if (!modelEl?.isConnected) return "";
    const raw = (modelEl.innerText || modelEl.textContent || "").replace(/\s+/g, " ").trim();
    if (raw) return raw;
    return String(modelEl.getAttribute("aria-label") || modelEl.getAttribute("title") || "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function readAriaModelName(el) {
    if (!el?.isConnected) return "";
    const raw = String(el.getAttribute("aria-label") || el.getAttribute("title") || "")
      .replace(/\s+/g, " ")
      .trim();
    if (!raw) return "";
    const currentMatch = raw.match(/(?:current|当前)\s*[:：]\s*([^.。]+)/i);
    return (currentMatch ? currentMatch[1] : raw).trim();
  }

  function collectEffortControls(composer) {
    if (!composer?.row?.isConnected) return [];
    const out = [];
    const candidates = composer.row.querySelectorAll(
      '[data-testid*="thinking"],[data-testid*="effort"],[data-testid*="reasoning"],button[role="combobox"][aria-haspopup],button[aria-haspopup="listbox"],button[aria-haspopup="menu"]'
    );
    for (const el of candidates) {
      if (el === composer.model || el.closest(`[${WIDGET_ATTR}]`) || !isVisible(el)) continue;
      const label = readUiModelName(el) || readAriaModelName(el);
      if (!label) continue;
      const hint = `${el.getAttribute("data-testid") || ""} ${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""} ${label}`;
      if (!EFFORT_CONTROL_RE.test(hint)) continue;
      out.push(el);
    }
    return out;
  }

  function readComposerModelSignature(composer) {
    const main = readUiModelName(composer?.model);
    if (!main || !composer?.row?.isConnected) return main;
    const extras = [];
    for (const el of collectEffortControls(composer)) {
      const label = readUiModelName(el);
      if (label && !normalizeModelId(main).includes(normalizeModelId(label))) extras.push(label);
    }
    return extras.length ? `${main} · ${extras.join(" · ")}` : main;
  }

  function readComposerAriaSignature(composer) {
    const main = readAriaModelName(composer?.model);
    if (!composer?.row?.isConnected) return main;
    const extras = [];
    for (const el of collectEffortControls(composer)) {
      const label = readAriaModelName(el);
      if (label && (!main || !normalizeModelId(main).includes(normalizeModelId(label)))) extras.push(label);
    }
    if (!main) return extras.join(" · ");
    return extras.length ? `${main} · ${extras.join(" · ")}` : main;
  }

  function loadConvModelBaseline(convId) {
    if (!convId) return null;
    if (convModelMemory.has(convId)) return convModelMemory.get(convId);
    try {
      const raw = localStorage.getItem(CONV_MODEL_STORAGE_PREFIX + convId);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && typeof parsed.uiModel === "string") {
        convModelMemory.set(convId, parsed);
        return parsed;
      }
    } catch {}
    return null;
  }

  function saveConvModelBaseline(convId, entry) {
    if (!convId || !entry?.uiModel) return;
    convModelMemory.set(convId, entry);
    try {
      localStorage.setItem(CONV_MODEL_STORAGE_PREFIX + convId, JSON.stringify(entry));
    } catch {}
  }

  let nextReqId = 1;
  const inflight = new Map();
  const widgets = new Map();

  window.__agyKvguardTimerBridge = {
    resolve(id, payload) {
      const entry = inflight.get(id);
      if (!entry) return;
      inflight.delete(id);
      entry.resolve(payload);
    },
    push() {
      for (const w of widgets.values()) void w.sync();
    }
  };

  function callHost(type, input = {}) {
    if (typeof window.__agyKvguardTimerCall !== "function") {
      return Promise.resolve({ ok: false, error: "bridge_unavailable" });
    }
    const id = nextReqId++;
    return new Promise((resolve) => {
      inflight.set(id, { resolve });
      try {
        window.__agyKvguardTimerCall(JSON.stringify({ id, type, input }));
      } catch {
        inflight.delete(id);
        resolve({ ok: false, error: "call_failed" });
      }
    });
  }

  function isVisible(el) {
    if (!el?.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
  }

  function isDarkHost() {
    const bg = getComputedStyle(document.body || document.documentElement).backgroundColor;
    const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (!m) return true;
    return (Number(m[1]) * 299 + Number(m[2]) * 587 + Number(m[3]) * 114) / 1000 < 128;
  }

  function findConversationId(composer) {
    const urlMatch = location.pathname.match(/\/c\/([0-9a-f-]{36})/i);
    if (urlMatch) return urlMatch[1];
    const start = composer?.box || composer?.row;
    if (!start) return null;
    for (let el = start, hops = 0; el && el !== document.body && hops < 24; el = el.parentElement, hops++) {
      const attr = el.getAttribute?.("data-cascade-id") || el.getAttribute?.("data-conversation-id");
      if (attr && GUID_RE.test(attr)) return attr.match(GUID_RE)[0];
    }
    const fiberKey = Object.keys(start).find((k) => k.startsWith("__reactFiber$"));
    if (fiberKey) {
      for (let fiber = start[fiberKey], hops = 0; fiber && hops < 40; fiber = fiber.return, hops++) {
        const props = fiber.memoizedProps;
        if (!props || typeof props !== "object") continue;
        for (const key of ["cascadeId", "conversationId", "sessionId"]) {
          const val = props[key];
          if (typeof val === "string" && GUID_RE.test(val)) return val.match(GUID_RE)[0];
        }
      }
    }
    return null;
  }

  function findComposers() {
    const editors = Array.from(
      document.querySelectorAll('[role="combobox"][contenteditable="true"],[role="textbox"][contenteditable="true"]')
    ).filter(isVisible);
    const models = Array.from(
      document.querySelectorAll('[data-testid="model-selector-trigger"],button[role="combobox"][aria-haspopup]')
    ).filter(isVisible);

    const pairs = [];
    for (const model of models) {
      for (const editor of editors) {
        const boxA = model.closest('[data-testid="agent-input-box"]');
        const boxB = editor.closest('[data-testid="agent-input-box"]');
        if (boxA !== boxB) continue;

        let row = model.parentElement;
        let dist = 1;
        while (row?.parentElement && !row.parentElement.contains(editor) && row.parentElement !== document.body) {
          row = row.parentElement;
          dist++;
        }
        if (!row || row === document.body || row.contains(editor) || !row.parentElement?.contains(editor)) continue;
        let branch = model;
        while (branch.parentElement && branch.parentElement !== row) branch = branch.parentElement;
        if (branch.parentElement !== row) continue;

        const rRect = row.getBoundingClientRect();
        if (rRect.width < 120 || rRect.height < 18 || rRect.height > 72) continue;
        pairs.push({ editor, model, row, branch, box: boxB, dist });
      }
    }
    const byBox = new Map();
    for (const p of pairs) {
      const key = p.box || p.editor;
      const cur = byBox.get(key);
      if (!cur || p.dist < cur.dist) byBox.set(key, p);
    }
    return Array.from(byBox.values());
  }

  function fmtSec(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return "00:00";
    const s = Math.floor(sec);
    return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }

  function fmtTokens(n) {
    const num = Number(n || 0);
    if (!Number.isFinite(num) || num <= 0) return "0";
    return num >= 1000 ? `${(num / 1000).toFixed(1)}K` : String(Math.round(num));
  }

  function findSendButton(target, root) {
    const btn = target?.closest?.("button");
    if (!btn || (root && !root.contains(btn))) return null;
    if (btn.closest(`[${WIDGET_ATTR}]`)) return null;
    if (btn.disabled || btn.getAttribute("aria-disabled") === "true") return null;
    const testId = (btn.getAttribute("data-testid") || "").toLowerCase();
    const label = `${btn.getAttribute("aria-label") || ""} ${btn.getAttribute("title") || ""}`.toLowerCase();
    if (/stop|cancel|停止|取消/.test(`${testId} ${label}`)) return null;
    if (testId.includes("send") || /send|发送|提交/.test(label) || btn.type === "submit") return btn;
    return null;
  }

  function querySendButton(root) {
    if (!root) return null;
    for (const btn of root.querySelectorAll("button")) {
      if (findSendButton(btn, root)) return btn;
    }
    return null;
  }

  if (!document.getElementById("agy-kvguard-timer-prop")) {
    const propStyle = document.createElement("style");
    propStyle.id = "agy-kvguard-timer-prop";
    propStyle.textContent = '@property --kv-sec { syntax: "<integer>"; initial-value: 0; inherits: true; }';
    (document.head || document.documentElement).appendChild(propStyle);
  }

  class TimerWidget {
    constructor(composer) {
      this.composer = composer;
      this.host = document.createElement("span");
      this.host.setAttribute(WIDGET_ATTR, "1");
      this.host.style.cssText = "display:inline-flex;align-items:center;position:relative;margin-left:6px;flex:0 0 auto;z-index:20;";
      this.shadow = this.host.attachShadow({ mode: "open" });
      this.open = false;
      this.confirmOpen = false;
      this.pendingSend = null;
      this.bypassGuard = false;
      this.guardAbort = null;
      this.boundEditor = null;
      this.boundContainer = null;
      this.state = null;
      this.syncedAt = 0;
      this.busy = false;
      this.convId = findConversationId(composer) || "";
      this.syncSeq = 0;
      this.#renderBase();
      this.mount(composer);
    }

    #renderBase() {
      const style = document.createElement("style");
      style.textContent = `
        :host { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 11px; line-height: 1; }
        .pill {
          display: inline-flex; align-items: center; gap: 5px;
          height: 22px; padding: 0 8px; border-radius: 999px;
          border: 1px solid var(--bd, rgba(128,128,128,0.28));
          background: var(--bg, rgba(128,128,128,0.1));
          color: var(--fg, inherit); cursor: pointer; user-select: none;
          font-variant-numeric: tabular-nums; transition: background 0.15s, border-color 0.15s;
        }
        .pill:hover { background: var(--bg-hover, rgba(128,128,128,0.18)); }
        .pill.armed {
          border-color: var(--warn-bd, rgba(239,68,68,0.65));
          background: var(--warn-bg, rgba(239,68,68,0.15));
          color: var(--warn-fg, #fca5a5);
        }
        .pill.armed:hover { background: rgba(239,68,68,0.24); }
        .dot { width: 6px; height: 6px; border-radius: 50%; background: #888; flex-shrink: 0; }
        .dot.warm { background: #22c55e; }
        .dot.expiring { background: #f59e0b; }
        .dot.expired { background: #ef4444; }
        @keyframes agy-kv-countdown { from { --kv-sec: var(--kv-from, 0); } to { --kv-sec: 0; } }
        .live-clock {
          --kv-m: calc(round(down, var(--kv-sec) / 60));
          --kv-s: calc(mod(var(--kv-sec), 60));
          counter-reset: kv-m var(--kv-m) kv-s var(--kv-s);
        }
        .live-clock::after {
          content: counter(kv-m, decimal-leading-zero) ":" counter(kv-s, decimal-leading-zero);
        }
        .stepper { display: inline-flex; align-items: center; gap: 6px; }
        .step-btn {
          width: 18px; height: 18px; padding: 0; border-radius: 4px;
          border: 1px solid var(--bd, rgba(128,128,128,0.3));
          background: transparent; color: inherit; font-size: 12px; line-height: 1;
          display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
        }
        .step-btn:hover:not(:disabled) { background: rgba(128,128,128,0.16); }
        .step-btn:disabled { opacity: 0.35; cursor: default; }
        .pop {
          position: absolute; bottom: calc(100% + 8px); left: 0; min-width: 204px;
          padding: 10px 12px; border-radius: 10px;
          background: var(--pop-bg, #1f2024); color: var(--pop-fg, #e5e7eb);
          border: 1px solid var(--bd, rgba(255,255,255,0.12));
          box-shadow: 0 8px 24px rgba(0,0,0,0.28); z-index: 9999;
          display: none; flex-direction: column; gap: 8px;
        }
        .pop.open { display: flex; }
        .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; font-size: 11px; }
        .lbl { opacity: 0.7; }
        .val { font-weight: 600; font-variant-numeric: tabular-nums; }
        .btns { display: flex; gap: 6px; margin-top: 2px; }
        .btn {
          flex: 1; height: 26px; border-radius: 6px; border: 1px solid var(--bd, rgba(128,128,128,0.3));
          background: transparent; color: inherit; font-size: 11px; cursor: pointer;
          transition: background 0.15s;
        }
        .btn:hover:not(:disabled) { background: rgba(128,128,128,0.16); }
        .btn:disabled { opacity: 0.45; cursor: default; }
        .btn.on { border-color: rgba(34,197,94,0.55); color: #22c55e; }
        .btn.warn { border-color: rgba(239,68,68,0.55); color: #ef4444; font-weight: 600; }
        .confirm-pop { min-width: 232px; }
        .confirm-title { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; }
        .confirm-desc { font-size: 11px; line-height: 1.45; opacity: 0.82; }
      `;
      this.shadow.appendChild(style);

      this.pill = document.createElement("button");
      this.pill.type = "button";
      this.pill.className = "pill";
      this.dot = document.createElement("span");
      this.dot.className = "dot";
      this.timerText = document.createElement("span");
      this.timerText.textContent = "--:--";
      this.timerText.addEventListener("animationend", () => this.renderState());
      this.pill.append(this.dot, this.timerText);

      this.pop = document.createElement("div");
      this.pop.className = "pop";
      this.pop.innerHTML = `
        <div class="row"><span class="lbl">KV 缓存倒计时</span><span class="val" id="v-ttl">--</span></div>
        <div class="row"><span class="lbl">上下文</span><span class="val" id="v-ctx">--</span></div>
        <div class="row">
          <span class="lbl">保活次数</span>
          <span class="stepper">
            <button type="button" class="step-btn" id="b-max-dec" title="减少保活上限">-</button>
            <span class="val" id="v-ka">--</span>
            <button type="button" class="step-btn" id="b-max-inc" title="增加保活上限">+</button>
          </span>
        </div>
        <div class="btns">
          <button type="button" class="btn" id="b-warm">立即保活</button>
          <button type="button" class="btn" id="b-auto">自动保活</button>
        </div>
      `;

      this.confirmPop = document.createElement("div");
      this.confirmPop.className = "pop confirm-pop";
      this.confirmPop.innerHTML = `
        <div class="confirm-title"><span class="dot expired"></span><span id="c-title">KV 缓存已过期</span></div>
        <div class="confirm-desc" id="c-desc">继续发送将重新计算上下文缓存。</div>
        <div class="btns">
          <button type="button" class="btn" id="c-cancel">取消</button>
          <button type="button" class="btn warn" id="c-send">继续发送</button>
        </div>
      `;
      this.shadow.append(this.pill, this.pop, this.confirmPop);

      this.confirmPop.addEventListener("click", (e) => e.stopPropagation());
      this.confirmPop.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          this.closeConfirm({ restoreFocus: true });
        }
      });
      this.confirmPop.querySelector("#c-cancel").addEventListener("click", (e) => {
        e.stopPropagation();
        this.closeConfirm({ restoreFocus: true });
      });
      this.confirmPop.querySelector("#c-send").addEventListener("click", (e) => {
        e.stopPropagation();
        this.confirmAndSend();
      });

      this.pill.addEventListener("click", (e) => {
        e.stopPropagation();
        this.open = !this.open;
        this.pop.classList.toggle("open", this.open);
        if (this.open) {
          this.renderState();
          void this.sync();
        }
      });

      this.pop.querySelector("#b-warm").addEventListener("click", async (e) => {
        e.stopPropagation();
        if (this.busy) return;
        this.busy = true;
        this.renderState();
        const convId = findConversationId(this.composer);
        await callHost("manualWarm", { conversationId: convId });
        this.busy = false;
        await this.sync();
      });

      this.pop.addEventListener("click", (e) => e.stopPropagation());

      const adjustMaxKeepalive = async (delta) => {
        if (this.busy) return;
        const ka = this.state?.keepalive || {};
        if (!ka.supported) return;
        const curMax = Math.max(1, Math.min(20, Math.floor(Number(ka.maxCount) || 1)));
        const nextMax = Math.max(1, Math.min(20, curMax + delta));
        if (nextMax === curMax) return;
        this.busy = true;
        this.renderState();
        const convId = findConversationId(this.composer);
        await callHost("setMaxKeepalive", { conversationId: convId, maxCount: nextMax });
        this.busy = false;
        await this.sync();
      };

      this.pop.querySelector("#b-max-dec").addEventListener("click", (e) => {
        e.stopPropagation();
        void adjustMaxKeepalive(-1);
      });
      this.pop.querySelector("#b-max-inc").addEventListener("click", (e) => {
        e.stopPropagation();
        void adjustMaxKeepalive(1);
      });

      this.pop.querySelector("#b-auto").addEventListener("click", async (e) => {
        e.stopPropagation();
        if (this.busy) return;
        this.busy = true;
        const convId = findConversationId(this.composer);
        const nextEnabled = !(this.state?.keepalive?.enabled);
        await callHost("toggleKeepalive", { conversationId: convId, enabled: nextEnabled });
        this.busy = false;
        await this.sync();
      });
    }

    mount(composer) {
      this.composer = composer;
      const { row, branch } = composer;
      if (this.host.parentElement !== row || this.host.previousElementSibling !== branch) {
        if (branch.nextSibling) row.insertBefore(this.host, branch.nextSibling);
        else row.appendChild(this.host);
      }
      this.#applyTheme();
      this.#bindSendGuard(composer);
      if (!this.checkConversationChange()) {
        this.checkModelChange();
      }
    }

    #bindSendGuard(composer) {
      const container = composer.box || composer.row?.parentElement || composer.editor?.parentElement;
      if (this.boundEditor === composer.editor && this.boundContainer === container) return;
      this.guardAbort?.abort();
      this.guardAbort = new AbortController();
      const { signal } = this.guardAbort;
      this.boundEditor = composer.editor;
      this.boundContainer = container;

      window.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
        const editor = this.boundEditor;
        if (!editor || !(e.target === editor || editor.contains(e.target))) return;
        const text = (editor.innerText || editor.textContent || "").trim();
        if (!text) return;
        if (!this.#shouldConfirmExpiredSend()) {
          if (!this.bypassGuard) this.#recordSentBaseline();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        this.openConfirm({ kind: "enter" });
      }, { capture: true, signal });

      window.addEventListener("click", (e) => {
        if (!this.boundContainer || !this.boundContainer.contains(e.target)) return;
        const btn = findSendButton(e.target, this.boundContainer);
        if (!btn) return;
        if (!this.#shouldConfirmExpiredSend()) {
          if (!this.bypassGuard) this.#recordSentBaseline();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        this.openConfirm({ kind: "click", button: btn });
      }, { capture: true, signal });
    }

    #getRemainingSec() {
      const st = this.state;
      if (!st || !st.hasTiming) return null;
      const elapsed = Math.floor((Date.now() - this.syncedAt) / 1000);
      return Math.max(0, Math.floor((st.remainingSec || 0) - elapsed));
    }

    #syncModelBaseline(convId, state) {
      if (!convId || !state) return;
      const ctxTokens = Number(state.contextTokens || 0);
      if (ctxTokens <= 0 && !state.hasTiming) return;
      const uiModel = readComposerModelSignature(this.composer);
      const ariaModel = readComposerAriaSignature(this.composer);
      const effectiveUi = ariaModel ? `${uiModel} ${ariaModel}`.trim() : uiModel;
      const backendModel = String(state.model || "").trim();
      const existing = loadConvModelBaseline(convId);
      if (!existing) {
        if (uiModel && (!backendModel || !isModelFamilyConflict(effectiveUi, backendModel))) {
          saveConvModelBaseline(convId, { uiModel, ariaModel, backendModel });
        }
        return;
      }
      if (ariaModel && !existing.ariaModel && normalizeModelId(uiModel) === normalizeModelId(existing.uiModel)) {
        saveConvModelBaseline(convId, { ...existing, ariaModel });
      }
      if (backendModel) {
        if (!existing.backendModel) {
          const existingEffective = existing.ariaModel ? `${existing.uiModel} ${existing.ariaModel}`.trim() : existing.uiModel;
          if (!isModelFamilyConflict(existingEffective, backendModel)) {
            saveConvModelBaseline(convId, { uiModel: existing.uiModel, ariaModel: existing.ariaModel || ariaModel, backendModel });
          }
        } else if (normalizeModelId(backendModel) !== normalizeModelId(existing.backendModel)) {
          if (uiModel) {
            saveConvModelBaseline(convId, { uiModel, ariaModel, backendModel });
          }
        }
      }
    }

    #getGuardReasons() {
      const st = this.state;
      if (!st) return { armed: false, expired: false, modelChanged: false, fromModel: "", toModel: "" };
      const ctxTokens = Number(st.contextTokens || 0);
      const rem = this.#getRemainingSec();
      const expired = Boolean(st.hasTiming && rem !== null && rem <= 0);

      const convId = this.convId || findConversationId(this.composer) || "";
      const uiModel = readComposerModelSignature(this.composer);
      const ariaModel = readComposerAriaSignature(this.composer);
      const baseline = loadConvModelBaseline(convId);
      const backendModel = String(st.model || "").trim();

      let modelChanged = false;
      let fromModel = "";
      let toModel = uiModel || ariaModel;
      if ((uiModel || ariaModel) && (ctxTokens > 0 || st.hasTiming)) {
        if (baseline?.uiModel) {
          const uiDiff = normalizeModelId(uiModel) !== normalizeModelId(baseline.uiModel);
          const ariaDiff = Boolean(
            ariaModel && baseline.ariaModel && normalizeModelId(ariaModel) !== normalizeModelId(baseline.ariaModel)
          );
          if (uiDiff || ariaDiff) {
            modelChanged = true;
            fromModel = uiDiff ? baseline.uiModel : baseline.ariaModel;
            toModel = uiDiff ? (uiModel || ariaModel) : ariaModel;
          }
        } else if (backendModel && isModelFamilyConflict(`${uiModel} ${ariaModel}`.trim(), backendModel)) {
          modelChanged = true;
          fromModel = backendModel;
        }
      }

      return {
        armed: expired || modelChanged,
        expired,
        modelChanged,
        fromModel,
        toModel
      };
    }

    #isGuardArmed() {
      return this.#getGuardReasons().armed;
    }

    #shouldConfirmExpiredSend() {
      return !this.bypassGuard && this.#isGuardArmed();
    }

    openConfirm(pendingSend) {
      this.pendingSend = pendingSend;
      this.confirmOpen = true;
      if (this.open) {
        this.open = false;
        this.pop.classList.remove("open");
      }
      const ctx = fmtTokens(this.state?.contextTokens || 0);
      const reasons = this.#getGuardReasons();
      const titleEl = this.confirmPop.querySelector("#c-title");
      const descEl = this.confirmPop.querySelector("#c-desc");
      if (reasons.expired && reasons.modelChanged) {
        if (titleEl) titleEl.textContent = "KV 缓存已过期且模型已切换";
        descEl.textContent = `当前上下文 ${ctx}，缓存已过期且模型已由 ${reasons.fromModel} 切换为 ${reasons.toModel}，继续发送将重算缓存。确认继续发送吗？`;
      } else if (reasons.modelChanged) {
        if (titleEl) titleEl.textContent = "模型已切换";
        descEl.textContent = `当前上下文 ${ctx}，从 ${reasons.fromModel} 切换为 ${reasons.toModel} 将导致 KV 缓存全部失效并重算。确认继续发送吗？`;
      } else {
        if (titleEl) titleEl.textContent = "KV 缓存已过期";
        descEl.textContent = `当前上下文 ${ctx}，直接发送将重算缓存。确认继续发送吗？`;
      }
      this.confirmPop.classList.add("open");
      queueMicrotask(() => this.confirmPop.querySelector("#c-send")?.focus());
    }

    closeConfirm({ restoreFocus = false } = {}) {
      if (!this.confirmOpen) return;
      this.confirmOpen = false;
      this.pendingSend = null;
      this.confirmPop.classList.remove("open");
      if (restoreFocus) this.composer?.editor?.focus?.();
    }

    #recordSentBaseline() {
      const convId = this.convId || findConversationId(this.composer) || "";
      const uiModel = readComposerModelSignature(this.composer);
      const ariaModel = readComposerAriaSignature(this.composer);
      if (convId && (uiModel || ariaModel)) {
        saveConvModelBaseline(convId, { uiModel: uiModel || ariaModel, ariaModel, backendModel: String(this.state?.model || "") });
      }
    }

    confirmAndSend() {
      const pending = this.pendingSend;
      this.#recordSentBaseline();
      this.closeConfirm();
      this.renderState();
      this.bypassGuard = true;
      try {
        if (pending?.kind === "click" && pending.button?.isConnected) {
          pending.button.click();
          return;
        }
        const container = this.boundContainer || this.composer?.box || this.composer?.row?.parentElement;
        const sendBtn = querySendButton(container);
        if (sendBtn) { sendBtn.click(); return; }
        const editor = this.composer?.editor;
        if (editor?.isConnected) {
          editor.focus();
          editor.dispatchEvent(new KeyboardEvent("keydown", {
            key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true
          }));
        }
      } finally {
        this.bypassGuard = false;
      }
    }

    checkConversationChange() {
      const nextConvId = findConversationId(this.composer) || "";
      if (nextConvId === this.convId) return false;
      this.convId = nextConvId;
      this.state = null;
      this.syncedAt = 0;
      this.lastUiModel = readComposerModelSignature(this.composer);
      this.lastAriaModel = readComposerAriaSignature(this.composer);
      this.closeConfirm();
      this.renderState();
      void this.sync();
      return true;
    }

    checkModelChange() {
      const curModel = readComposerModelSignature(this.composer);
      const curAria = readComposerAriaSignature(this.composer);
      if (curModel === this.lastUiModel && curAria === this.lastAriaModel) return false;
      this.lastUiModel = curModel;
      this.lastAriaModel = curAria;
      if (!this.#isGuardArmed()) this.closeConfirm();
      this.renderState();
      return true;
    }

    #applyTheme() {
      const dark = isDarkHost();
      this.host.style.setProperty("--fg", dark ? "#d4d4d8" : "#27272a");
      this.host.style.setProperty("--bg", dark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.05)");
      this.host.style.setProperty("--bg-hover", dark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.09)");
      this.host.style.setProperty("--bd", dark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.14)");
      this.host.style.setProperty("--pop-bg", dark ? "#1c1d21" : "#ffffff");
      this.host.style.setProperty("--pop-fg", dark ? "#e4e4e7" : "#18181b");
      this.host.style.setProperty("--warn-fg", dark ? "#fca5a5" : "#dc2626");
      this.host.style.setProperty("--warn-bg", dark ? "rgba(239,68,68,0.16)" : "rgba(239,68,68,0.10)");
      this.host.style.setProperty("--warn-bd", dark ? "rgba(239,68,68,0.65)" : "rgba(220,38,38,0.55)");
    }

    async sync() {
      const seq = ++this.syncSeq;
      const convId = findConversationId(this.composer) || "";
      this.convId = convId;
      if (!convId) {
        this.state = null;
        this.syncedAt = 0;
        this.closeConfirm();
        this.renderState();
        return;
      }
      const res = await callHost("state", { conversationId: convId });
      if (seq !== this.syncSeq) return;
      if ((findConversationId(this.composer) || "") !== convId) return;
      if (res && res.ok) {
        this.state = res;
        this.syncedAt = Date.now();
        this.lastUiModel = readComposerModelSignature(this.composer);
        this.lastAriaModel = readComposerAriaSignature(this.composer);
        this.#syncModelBaseline(convId, res);
        this.renderState();
      }
    }

    renderState() {
      const st = this.state;
      if (!st || !st.hasTiming) {
        this.dot.className = "dot";
        this.pill.classList.remove("armed");
        this.pill.title = "";
        this.timerText.className = "";
        this.timerText.style.animation = "none";
        this.timerText.textContent = "--:--";
        return;
      }

      const rem = this.#getRemainingSec() ?? 0;
      const ttl = Math.max(1, Math.floor(st.effectiveTtlSec || 300));
      const reasons = this.#getGuardReasons();
      const armed = reasons.armed;

      let tone = "warm";
      if (rem <= 0) tone = "expired";
      else if (rem <= 60) tone = "expiring";

      this.dot.className = `dot ${tone}`;
      this.pill.classList.toggle("armed", armed);
      if (reasons.expired && reasons.modelChanged) {
        this.pill.title = `KV 缓存已过期且模型已切换（${reasons.fromModel} → ${reasons.toModel}），发送将二次确认`;
      } else if (reasons.modelChanged) {
        this.pill.title = `模型已切换（${reasons.fromModel} → ${reasons.toModel}），发送将重算缓存并二次确认`;
      } else if (reasons.expired) {
        this.pill.title = `KV 缓存已过期（上下文 ${fmtTokens(st.contextTokens)}），发送将二次确认`;
      } else {
        this.pill.title = "";
      }

      if (rem > 0) {
        this.timerText.textContent = "";
        this.timerText.className = "live-clock";
        this.timerText.style.setProperty("--kv-from", String(rem));
        this.timerText.style.animation = "none";
        void this.timerText.offsetWidth;
        this.timerText.style.animation = `agy-kv-countdown ${rem}s linear forwards`;
      } else {
        this.timerText.className = "";
        this.timerText.style.animation = "none";
        this.timerText.textContent = armed ? "缓存已过期" : "00:00";
      }

      const ka = st.keepalive || {};
      if (this.open) {
        this.pop.querySelector("#v-ttl").textContent = rem > 0 ? `${fmtSec(rem)} / ${fmtSec(ttl)}` : `已过期 (${fmtSec(ttl)})`;
        this.pop.querySelector("#v-ctx").textContent = fmtTokens(st.contextTokens);
        const maxCount = Math.max(1, Math.min(20, Math.floor(Number(ka.maxCount) || 1)));
        this.pop.querySelector("#v-ka").textContent = ka.supported ? `${ka.usedCount || 0} / ${maxCount}` : "不可用";
        const bDec = this.pop.querySelector("#b-max-dec");
        const bInc = this.pop.querySelector("#b-max-inc");
        if (bDec) bDec.disabled = this.busy || !ka.supported || maxCount <= 1;
        if (bInc) bInc.disabled = this.busy || !ka.supported || maxCount >= 20;
        const bWarm = this.pop.querySelector("#b-warm");
        const bAuto = this.pop.querySelector("#b-auto");
        bWarm.disabled = this.busy || !ka.supported || Boolean(ka.inFlight);
        bWarm.textContent = this.busy || ka.inFlight ? "保活中..." : "立即保活";
        bAuto.disabled = this.busy || !ka.supported;
        bAuto.className = `btn ${ka.enabled ? "on" : ""}`;
        bAuto.textContent = ka.enabled ? "自动保活: 开" : "自动保活: 关";
      }
    }

    destroy() {
      this.guardAbort?.abort();
      this.host.remove();
    }
  }

  function reconcile() {
    const composers = findComposers();
    const activeBoxes = new Set();
    for (const c of composers) {
      const key = c.box || c.editor;
      activeBoxes.add(key);
      let w = widgets.get(key);
      if (!w) {
        w = new TimerWidget(c);
        widgets.set(key, w);
        void w.sync();
      } else {
        w.mount(c);
      }
    }
    for (const [key, w] of widgets.entries()) {
      if (!activeBoxes.has(key) || !key.isConnected) {
        w.destroy();
        widgets.delete(key);
      }
    }
  }

  const runtimeAbort = new AbortController();
  document.addEventListener("click", () => {
    for (const w of widgets.values()) {
      if (w.open) {
        w.open = false;
        w.pop.classList.remove("open");
      }
      w.closeConfirm();
    }
  }, { signal: runtimeAbort.signal });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      for (const w of widgets.values()) void w.sync();
    }
  }, { signal: runtimeAbort.signal });

  // Zero-timer microtask coalescing for DOM mutations
  let reconcileQueued = false;
  function scheduleReconcile() {
    if (reconcileQueued) return;
    reconcileQueued = true;
    queueMicrotask(() => {
      reconcileQueued = false;
      reconcile();
    });
  }

  reconcile();
  const obs = new MutationObserver(() => {
    // Fast-path: if every mounted widget is still connected and conversation unchanged, skip full scan
    if (widgets.size > 0) {
      let allHealthy = true;
      for (const [key, w] of widgets.entries()) {
        if (!key.isConnected || !w.host.isConnected) {
          allHealthy = false;
          break;
        }
        w.checkConversationChange();
        w.checkModelChange();
      }
      if (allHealthy) return;
    }
    scheduleReconcile();
  });
  obs.observe(document.body || document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["aria-label", "title"]
  });

  const onRouteChange = () => scheduleReconcile();
  window.addEventListener("popstate", onRouteChange, { signal: runtimeAbort.signal });
  for (const method of ["pushState", "replaceState"]) {
    const orig = history[method];
    if (typeof orig === "function" && !orig.__agyKvguardPatched) {
      const wrapped = function (...args) {
        const ret = orig.apply(this, args);
        onRouteChange();
        return ret;
      };
      wrapped.__agyKvguardPatched = true;
      history[method] = wrapped;
    }
  }

  window.__agyKvguardInlineTimerCleanup = () => {
    runtimeAbort.abort();
    obs.disconnect();
    for (const w of widgets.values()) w.destroy();
    widgets.clear();
    window.__agyKvguardInlineTimerInstalled = false;
  };
})();
