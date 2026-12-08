/**
 * Fast O(n) static ReDoS safety guard for user-supplied regex patterns.
 * Rejects invalid syntax, excessive length, nested quantifiers, and
 * overlapping quantified alternations in a single linear pass.
 */
export const MAX_CUSTOM_REGEX_LENGTH = 512;

function isQuantifierChar(ch) {
  return ch === "*" || ch === "+" || ch === "?" || ch === "{";
}

function parseQuantifier(src, idx) {
  const ch = src[idx];
  if (ch === "*" || ch === "+" || ch === "?") {
    const next = src[idx + 1] === "?" ? idx + 2 : idx + 1;
    return { unbounded: ch !== "?", repeatable: true, next };
  }
  if (ch === "{") {
    const close = src.indexOf("}", idx + 1);
    if (close === -1) return null;
    const body = src.slice(idx + 1, close);
    const m = /^(\d+)(?:,(\d*))?$/.exec(body);
    if (!m) return null;
    const min = Number(m[1]);
    const hasComma = body.includes(",");
    const max = hasComma ? (m[2] === "" ? Infinity : Number(m[2])) : min;
    const next = src[close + 1] === "?" ? close + 2 : close + 1;
    return { unbounded: max === Infinity || max > 1, repeatable: max > 1, next };
  }
  return null;
}

function getBranchPrefixToken(branch) {
  const s = branch.replace(/^\(\?(?:[:=!]|<[=!])/, "").trim();
  if (!s) return "";
  if (s[0] === "\\" && s.length >= 2) return s.slice(0, 2);
  if (s[0] === "[") {
    const end = s.indexOf("]");
    return end > 0 ? s.slice(0, end + 1) : s[0];
  }
  return s[0];
}

function hasOverlappingAlternation(groupBody) {
  const branches = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let i = 0; i < groupBody.length; i++) {
    const ch = groupBody[i];
    if (ch === "\\") { i++; continue; }
    if (inClass) { if (ch === "]") inClass = false; continue; }
    if (ch === "[") { inClass = true; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "|" && depth === 0) {
      branches.push(groupBody.slice(start, i));
      start = i + 1;
    }
  }
  if (branches.length === 0) return false;
  branches.push(groupBody.slice(start));

  const seen = new Set();
  for (const b of branches) {
    if (!b || b === ".*" || b === ".+") return true;
    const tok = getBranchPrefixToken(b);
    if (!tok || tok === "." || tok === "\\w" || tok === "\\d" || tok === "\\s") {
      if (seen.size > 0) return true;
    }
    if (seen.has(tok) || seen.has(".") || seen.has("\\w") || seen.has("\\d") || seen.has("\\s")) {
      return true;
    }
    seen.add(tok);
  }
  return false;
}

export function isSafeRegex(pattern) {
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > MAX_CUSTOM_REGEX_LENGTH) {
    return false;
  }
  try {
    new RegExp(pattern);
  } catch {
    return false;
  }

  // Single-pass stack tracking whether each open group contains a repeatable quantifier
  // or backreference, plus its inner body start index.
  const stack = [{ hasQuant: false, hasAlt: false, start: 0 }];
  let inClass = false;
  let lastAtomWasQuantified = false;
  let quantifierCount = 0;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      const next = pattern[i + 1];
      // Backreferences inside quantified groups can cause exponential backtracking
      if (next >= "1" && next <= "9") {
        stack[stack.length - 1].hasQuant = true;
      }
      i++;
      lastAtomWasQuantified = false;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      lastAtomWasQuantified = false;
      continue;
    }
    if (ch === "(") {
      let bodyStart = i + 1;
      if (pattern[bodyStart] === "?") {
        if (pattern[bodyStart + 1] === "<" && (pattern[bodyStart + 2] === "=" || pattern[bodyStart + 2] === "!")) {
          bodyStart += 3;
        } else if (pattern[bodyStart + 1] === "<") {
          const gt = pattern.indexOf(">", bodyStart + 2);
          if (gt !== -1) bodyStart = gt + 1;
        } else if (":=!".includes(pattern[bodyStart + 1] || "")) {
          bodyStart += 2;
        }
      }
      stack.push({ hasQuant: false, hasAlt: false, start: bodyStart });
      lastAtomWasQuantified = false;
      continue;
    }
    if (ch === "|") {
      stack[stack.length - 1].hasAlt = true;
      lastAtomWasQuantified = false;
      continue;
    }
    if (ch === ")") {
      if (stack.length <= 1) return false;
      const frame = stack.pop();
      const parent = stack[stack.length - 1];
      const q = i + 1 < pattern.length && isQuantifierChar(pattern[i + 1]) ? parseQuantifier(pattern, i + 1) : null;
      if (q) {
        quantifierCount++;
        if (quantifierCount > 32) return false;
        if (q.repeatable) {
          if (frame.hasQuant) return false;
          if (frame.hasAlt && hasOverlappingAlternation(pattern.slice(frame.start, i))) return false;
          parent.hasQuant = true;
        }
        i = q.next - 1;
        lastAtomWasQuantified = true;
      } else {
        if (frame.hasQuant) parent.hasQuant = true;
        lastAtomWasQuantified = false;
      }
      continue;
    }
    if (isQuantifierChar(ch)) {
      const q = parseQuantifier(pattern, i);
      if (q) {
        if (lastAtomWasQuantified) return false;
        quantifierCount++;
        if (quantifierCount > 32) return false;
        if (q.repeatable) stack[stack.length - 1].hasQuant = true;
        i = q.next - 1;
        lastAtomWasQuantified = true;
        continue;
      }
    }
    lastAtomWasQuantified = false;
  }

  return !inClass && stack.length === 1;
}
