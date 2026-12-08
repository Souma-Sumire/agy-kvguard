/**
 * Fast, cached repository import-hub detector for SessionStart.
 */
import fs from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "out", "target", ".next", ".nuxt",
  "__pycache__", ".venv", "venv", "vendor", "coverage", ".cache", ".turbo"
]);
const SRC_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx", ".py", ".go", ".rs", ".vue", ".svelte"]);
const IMPORT_RE = /(?:import\s+(?:[\s\S]*?\s+from\s+)?|require\s*\(\s*|export\s+(?:\*|\{[\s\S]*?\})\s+from\s+)["'](\.[^"']+)["']/g;

function readGitHeadSha(workspaceDir) {
  try {
    const headPath = path.join(workspaceDir, ".git", "HEAD");
    const head = fs.readFileSync(headPath, "utf8").trim();
    if (!head.startsWith("ref:")) return head.slice(0, 16);
    const refFile = path.join(workspaceDir, ".git", head.slice(4).trim());
    return fs.readFileSync(refFile, "utf8").trim().slice(0, 16);
  } catch {
    return "";
  }
}

function collectFiles(root, maxFiles) {
  const files = [];
  const queue = [root];
  while (queue.length > 0 && files.length < maxFiles) {
    const dir = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") && e.name !== ".github") continue;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) queue.push(path.join(dir, e.name));
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (SRC_EXTS.has(ext)) {
          files.push(path.join(dir, e.name));
          if (files.length >= maxFiles) break;
        }
      }
    }
  }
  return files;
}

export function computeRepoHotspots(workspaceDir, { maxFiles = 120, maxHubs = 5 } = {}) {
  const root = path.resolve(workspaceDir);
  const files = collectFiles(root, maxFiles);
  if (files.length < 3) return { fileCount: files.length, hubs: [], formatted: "" };

  const relSet = new Set(files.map((f) => path.relative(root, f).replace(/\\/g, "/")));
  const inDegree = new Map();

  for (const absFile of files) {
    let text;
    try {
      const st = fs.statSync(absFile);
      if (st.size > 256 * 1024) continue;
      text = fs.readFileSync(absFile, "utf8");
    } catch {
      continue;
    }
    const dir = path.dirname(absFile);
    IMPORT_RE.lastIndex = 0;
    let m;
    while ((m = IMPORT_RE.exec(text))) {
      const base = path.resolve(dir, m[1]);
      const candidates = [base, `${base}.js`, `${base}.ts`, `${base}.mjs`, `${base}.tsx`, `${base}.jsx`, path.join(base, "index.js"), path.join(base, "index.ts")];
      for (const c of candidates) {
        const rel = path.relative(root, c).replace(/\\/g, "/");
        if (relSet.has(rel)) {
          inDegree.set(rel, (inDegree.get(rel) || 0) + 1);
          break;
        }
      }
    }
  }

  const hubs = [...inDegree.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxHubs);

  if (hubs.length === 0) return { fileCount: files.length, hubs: [], formatted: "" };
  const formatted = `Core hubs (${files.length} src files): ${hubs.map(([f, c]) => `${f} (${c})`).join(", ")}`;
  return { fileCount: files.length, hubs, formatted };
}

export function getCachedRepoHotspots(workspaceDir, store, opts = {}) {
  if (!workspaceDir) return "";
  const root = path.resolve(workspaceDir);
  const sha = readGitHeadSha(root);
  const cacheKey = `repo_hubs:${process.platform === "win32" ? root.toLowerCase() : root}`;
  if (store && typeof store.getMeta === "function") {
    try {
      const raw = store.getMeta(cacheKey);
      if (raw) {
        const cached = JSON.parse(raw);
        const fresh = sha ? cached.sha === sha : Date.now() - (cached.ts || 0) < 300_000;
        if (fresh && typeof cached.formatted === "string") return cached.formatted;
      }
    } catch {}
  }

  const res = computeRepoHotspots(root, opts);
  if (store && typeof store.setMeta === "function") {
    try {
      store.setMeta(cacheKey, JSON.stringify({ sha, ts: Date.now(), formatted: res.formatted }));
    } catch {}
  }
  return res.formatted;
}
