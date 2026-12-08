/**
 * Fast structural JSON/NDJSON crusher for large CLI & MCP outputs.
 */
import { truncateUtf8Safe } from "./stable-json.js";

export function isJsonLike(text) {
  if (typeof text !== "string") return false;
  const s = text.trimStart();
  return s.startsWith("{") || s.startsWith("[");
}

function summarizeValue(val, depth, maxDepth, maxArr, maxKeys) {
  if (val === null || typeof val !== "object") {
    if (typeof val === "string" && val.length > 240) {
      return `${val.slice(0, 200)}... (+${val.length - 200} chars)`;
    }
    return val;
  }
  if (depth >= maxDepth) {
    return Array.isArray(val) ? `[Array(${val.length})]` : `{Object(${Object.keys(val).length} keys)}`;
  }
  if (Array.isArray(val)) {
    const out = [];
    const limit = Math.min(val.length, maxArr);
    for (let i = 0; i < limit; i++) {
      out.push(summarizeValue(val[i], depth + 1, maxDepth, maxArr, maxKeys));
    }
    if (val.length > limit) out.push(`... (+${val.length - limit} items)`);
    return out;
  }
  const keys = Object.keys(val);
  const out = {};
  const limit = Math.min(keys.length, maxKeys);
  for (let i = 0; i < limit; i++) {
    out[keys[i]] = summarizeValue(val[keys[i]], depth + 1, maxDepth, maxArr, maxKeys);
  }
  if (keys.length > limit) out.__truncated_keys__ = `+${keys.length - limit} keys`;
  return out;
}

export function smartCrushJson(rawText, { maxBytes = 6000, maxDepth = 4, maxArrayItems = 6, maxObjectKeys = 24 } = {}) {
  if (typeof rawText !== "string") return null;
  const trimmed = rawText.trim();
  if (!trimmed || !isJsonLike(trimmed)) return null;
  if (Buffer.byteLength(trimmed, "utf8") <= maxBytes) {
    return { crushed: false, text: trimmed };
  }

  // Try standard JSON first
  try {
    const parsed = JSON.parse(trimmed);
    const summary = summarizeValue(parsed, 0, maxDepth, maxArrayItems, maxObjectKeys);
    const serialized = JSON.stringify(summary, null, 2);
    return { crushed: true, text: truncateUtf8Safe(serialized, maxBytes) };
  } catch {}

  // Try NDJSON (line-delimited JSON)
  const lines = trimmed.split(/\r?\n/).filter(Boolean);
  if (lines.length >= 2) {
    const samples = [];
    let validCount = 0;
    for (const line of lines) {
      if (!isJsonLike(line)) continue;
      try {
        const obj = JSON.parse(line);
        validCount++;
        if (samples.length < maxArrayItems) {
          samples.push(summarizeValue(obj, 0, Math.min(3, maxDepth), 4, 16));
        }
      } catch {}
    }
    if (validCount >= 2) {
      const header = `[NDJSON crushed: ${validCount}/${lines.length} objects, showing first ${samples.length}]`;
      const body = `${header}\n${JSON.stringify(samples, null, 2)}`;
      return { crushed: true, text: truncateUtf8Safe(body, maxBytes) };
    }
  }
  return null;
}
