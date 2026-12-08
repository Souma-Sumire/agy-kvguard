/**
 * Fast, compact multi-language code outline extractor for large-file read guards.
 */
import path from "node:path";
import { truncateUtf8Safe } from "./stable-json.js";

export const OUTLINE_SCHEMA_VERSION = 3;

const JS_TS_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"]);
const CLIKE_EXTS = new Set([".c", ".cc", ".cpp", ".cxx", ".h", ".hpp", ".java", ".cs", ".kt", ".swift", ".dart", ".php"]);
const SFC_EXTS = new Set([".vue", ".svelte", ".html", ".htm"]);

function findBraceEnd(lines, startIdx) {
  let depth = 0;
  let seenOpen = false;
  const maxScan = Math.min(lines.length, startIdx + 2000);
  for (let i = startIdx; i < maxScan; i++) {
    const line = lines[i];
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (ch === "/" && line[j + 1] === "/") break;
      if (ch === "'" || ch === '"' || ch === "`") {
        const q = ch;
        j++;
        while (j < line.length && line[j] !== q) {
          if (line[j] === "\\") j++;
          j++;
        }
        continue;
      }
      if (ch === "{") { depth++; seenOpen = true; }
      else if (ch === "}") {
        depth--;
        if (seenOpen && depth <= 0) return i + 1;
      }
    }
    if (!seenOpen && i > startIdx + 4) return startIdx + 1;
  }
  return startIdx + 1;
}

function findIndentEnd(lines, startIdx) {
  const baseIndent = (lines[startIdx] || "").match(/^(\s*)/)[1].length;
  let end = startIdx + 1;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = lines[i].match(/^(\s*)/)[1].length;
    if (indent <= baseIndent) break;
    end = i + 1;
  }
  return end;
}

export function extractTsJsSymbols(lines) {
  const out = [];
  const fnRe = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/;
  const clsRe = /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?(class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;
  const varFnRe = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/;
  const methRe = /^ {2}(?:(?:public|private|protected|static|async|readonly|override|get|set)\s+)*([A-Za-z_$#][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{/;
  const SKIP = new Set(["if", "for", "while", "switch", "catch", "return", "throw"]);

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw || raw[0] === "/" || raw[0] === "*") continue;
    const trimmed = raw.trim();
    let m;
    if ((m = fnRe.exec(trimmed)) && !raw.startsWith(" ")) {
      out.push({ kind: "function", name: m[1], startLine: i + 1, endLine: findBraceEnd(lines, i) });
    } else if ((m = clsRe.exec(trimmed)) && !raw.startsWith(" ")) {
      out.push({ kind: m[1], name: m[2], startLine: i + 1, endLine: findBraceEnd(lines, i) });
    } else if ((m = varFnRe.exec(trimmed)) && !raw.startsWith(" ")) {
      out.push({ kind: "function", name: m[1], startLine: i + 1, endLine: findBraceEnd(lines, i) });
    } else if ((m = methRe.exec(raw)) && !SKIP.has(m[1])) {
      out.push({ kind: "method", name: m[1], startLine: i + 1, endLine: findBraceEnd(lines, i) });
    }
  }
  return out;
}

export function extractPythonSymbols(lines) {
  const out = [];
  const re = /^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (!m) continue;
    const kind = m[2] === "class" ? "class" : m[1].length > 0 ? "method" : "function";
    out.push({ kind, name: m[3], startLine: i + 1, endLine: findIndentEnd(lines, i) });
  }
  return out;
}

export function extractGdScriptSymbols(lines) {
  const out = [];
  const re = /^(\s*)(?:static\s+)?(func|class|signal)\s+([A-Za-z_]\w*)/;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (!m) continue;
    out.push({ kind: m[2], name: m[3], startLine: i + 1, endLine: m[2] === "signal" ? i + 1 : findIndentEnd(lines, i) });
  }
  return out;
}

export function extractGoSymbols(lines) {
  const out = [];
  const fnRe = /^func\s+(?:\([^)]+\)\s+)?([A-Za-z_]\w*)\s*\(/;
  const tyRe = /^type\s+([A-Za-z_]\w*)\s+(struct|interface)/;
  for (let i = 0; i < lines.length; i++) {
    const m1 = fnRe.exec(lines[i]);
    if (m1) { out.push({ kind: "func", name: m1[1], startLine: i + 1, endLine: findBraceEnd(lines, i) }); continue; }
    const m2 = tyRe.exec(lines[i]);
    if (m2) out.push({ kind: m2[2], name: m2[1], startLine: i + 1, endLine: findBraceEnd(lines, i) });
  }
  return out;
}

export function extractRustSymbols(lines) {
  const out = [];
  const re = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(fn|struct|enum|trait|impl|mod)\s+([A-Za-z_]\w*)/;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (m) out.push({ kind: m[1], name: m[2], startLine: i + 1, endLine: findBraceEnd(lines, i) });
  }
  return out;
}

export function extractCLikeSymbols(lines) {
  const out = [];
  const typeRe = /^\s*(?:(?:public|private|protected|internal|abstract|final|static|export)\s+)*(class|struct|interface|enum|namespace)\s+([A-Za-z_]\w*)/;
  const fnRe = /^(?:[\w:<>*&\s]+?)\s+([A-Za-z_~][\w:~]*)\s*\([^;]*\)\s*(?:const\s*)?\{/;
  const SKIP = new Set(["if", "for", "while", "switch", "catch", "else"]);
  for (let i = 0; i < lines.length; i++) {
    const m1 = typeRe.exec(lines[i]);
    if (m1) { out.push({ kind: m1[1], name: m1[2], startLine: i + 1, endLine: findBraceEnd(lines, i) }); continue; }
    const m2 = fnRe.exec(lines[i]);
    if (m2 && !SKIP.has(m2[1])) out.push({ kind: "function", name: m2[1], startLine: i + 1, endLine: findBraceEnd(lines, i) });
  }
  return out;
}

export function extractShellSymbols(lines) {
  const out = [];
  const re = /^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{/;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (m) out.push({ kind: "function", name: m[1], startLine: i + 1, endLine: findBraceEnd(lines, i) });
  }
  return out;
}

export function extractMarkdownSymbols(lines) {
  const out = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*```/.test(lines[i])) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = /^(#{1,4})\s+(.+?)\s*#*$/.exec(lines[i]);
    if (m) out.push({ kind: `h${m[1].length}`, name: m[2].slice(0, 80), startLine: i + 1, endLine: i + 1 });
  }
  for (let i = 0; i < out.length; i++) {
    out[i].endLine = i + 1 < out.length ? out[i + 1].startLine - 1 : lines.length;
  }
  return out;
}

export function extractJsonYamlSymbols(lines, ext) {
  const out = [];
  const isJson = ext === ".json" || ext === ".jsonc";
  const re = isJson ? /^ {2}"([^"]{1,64})"\s*:/ : /^([A-Za-z0-9_.-]{1,64})\s*:/;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (m) out.push({ kind: "key", name: m[1], startLine: i + 1, endLine: i + 1 });
  }
  return out;
}

export function extractCssSymbols(lines) {
  const out = [];
  const re = /^(@media\b[^{]+|@keyframes\s+[\w-]+|[.#]?[A-Za-z_][\w-]{1,60}[^{]*)\{/;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (m) out.push({ kind: "rule", name: m[1].trim().slice(0, 60), startLine: i + 1, endLine: findBraceEnd(lines, i) });
  }
  return out;
}

export function extractSfcSymbols(lines) {
  const out = [];
  const re = /^<(script|style|template)\b[^>]*>/i;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i].trim());
    if (m) out.push({ kind: m[1].toLowerCase(), name: `<${m[1].toLowerCase()}>`, startLine: i + 1, endLine: i + 1 });
  }
  return out;
}

export function extractDiffSymbols(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(?:diff --git a\/\S+ b\/(\S+)|\+\+\+ b\/(\S+))/.exec(lines[i]);
    if (m) out.push({ kind: "file", name: m[1] || m[2], startLine: i + 1, endLine: i + 1 });
  }
  return out;
}

export function extractSymbolsFromLines(filePath, lines) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  const list = Array.isArray(lines) ? lines : [];
  if (JS_TS_EXTS.has(ext)) return extractTsJsSymbols(list);
  if (ext === ".py" || ext === ".pyi") return extractPythonSymbols(list);
  if (ext === ".gd") return extractGdScriptSymbols(list);
  if (ext === ".go") return extractGoSymbols(list);
  if (ext === ".rs") return extractRustSymbols(list);
  if (CLIKE_EXTS.has(ext)) return extractCLikeSymbols(list);
  if (ext === ".sh" || ext === ".bash" || ext === ".zsh") return extractShellSymbols(list);
  if (ext === ".md" || ext === ".mdx") return extractMarkdownSymbols(list);
  if (ext === ".json" || ext === ".jsonc" || ext === ".yaml" || ext === ".yml") return extractJsonYamlSymbols(list, ext);
  if (ext === ".css" || ext === ".scss" || ext === ".less") return extractCssSymbols(list);
  if (SFC_EXTS.has(ext)) return extractSfcSymbols(list);
  if (ext === ".diff" || ext === ".patch") return extractDiffSymbols(list);
  return [];
}

export function formatSymbolLine(sym, { bracketLines = false } = {}) {
  const range = sym.endLine && sym.endLine > sym.startLine ? `L${sym.startLine}-L${sym.endLine}` : `L${sym.startLine}`;
  return bracketLines ? `[${range}] ${sym.kind} ${sym.name}` : `${range} [${sym.kind}] ${sym.name}`;
}

export function selectOutlineSymbols(symbols, maxCount = 60) {
  if (!Array.isArray(symbols)) return [];
  return symbols.slice(0, Math.max(1, maxCount));
}

export function computeWaterFillBudgets(totalBudget, sizes) {
  if (!Array.isArray(sizes) || sizes.length === 0) return [];
  const fair = Math.max(1, Math.floor(totalBudget / sizes.length));
  return sizes.map((s) => Math.min(s, fair));
}

export function renderOutlineWithinBudget(fileName, totalLines, symbols, maxBytes = 3400, minKeep = 1, opts = {}) {
  const header = `Outline: ${fileName} (${totalLines} lines)`;
  const list = Array.isArray(symbols) ? symbols : [];
  if (list.length === 0) return header;
  const out = [header];
  let used = Buffer.byteLength(header, "utf8");
  let kept = 0;
  for (const sym of list) {
    const line = formatSymbolLine(sym, opts);
    const b = Buffer.byteLength(line, "utf8") + 1;
    if (used + b > maxBytes - 48 && kept >= minKeep) {
      out.push(`... (+${list.length - kept} more symbols)`);
      break;
    }
    out.push(line);
    used += b;
    kept++;
  }
  return truncateUtf8Safe(out.join("\n"), maxBytes);
}
