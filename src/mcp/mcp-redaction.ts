const MAX_REDACT_DEPTH = 32;

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bctm_mcp_[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g,
  /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|client[_-]?secret|password|x-csrf-token|x-sag-principal-assertion)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{6,}['"]?/gi,
];

const SENSITIVE_KEY_RE =
  /^(?:authorization|cookie|cookies|set-cookie|x[-_]?csrf[-_]?token|x[-_]?sag[-_]?principal[-_]?assertion|x[-_]?api[-_]?key|x[-_]?auth[-_]?token|api[_-]?keys?|secret[_-]?keys?|access[_-]?tokens?|refresh[_-]?tokens?|token|secret|secrets|password|passwords|passphrase|credential|credentials|client[_-]?secrets?|mcpKeySecret)$/i;

/**
 * Redact common API keys, Bearer tokens, JWTs, and auth secrets using flat O(N) regexes.
 */
export function redactSecrets(input: string): string {
  if (!input) {
    return '';
  }
  let output = input;
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, '[REDACTED]');
  }
  return output;
}

function redactAllLeaves(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (depth > MAX_REDACT_DEPTH) {
    return '[REDACTED]';
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);
    try {
      return value.map((item) => redactAllLeaves(item, depth + 1, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (typeof value === 'object' && value !== null) {
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);
    try {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
          continue;
        }
        out[redactSecrets(k)] = redactAllLeaves(v, depth + 1, seen);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  if (value === null || value === undefined || value === '') {
    return value;
  }
  return '[REDACTED]';
}

/**
 * Recursively sanitize strings and strip unsafe prototype keys (`__proto__`, `constructor`, `prototype`).
 */
export function sanitizeAndRedactValue(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (depth > MAX_REDACT_DEPTH) {
    return '[TRUNCATED_DEPTH]';
  }
  if (typeof value === 'string') {
    return redactSecrets(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (value === null || value === undefined || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);
    try {
      return value.map((item) => sanitizeAndRedactValue(item, depth + 1, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return '[CIRCULAR]';
    seen.add(value);
    try {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
          continue;
        }
        const safeKey = redactSecrets(k);
        const isPlainChildObj =
          typeof v === 'object' && v !== null && !Array.isArray(v);
        const isSensitive =
          SENSITIVE_KEY_RE.test(safeKey) ||
          (safeKey.toLowerCase() === 'headers' && isPlainChildObj);
        if (isSensitive && v !== null && v !== undefined && v !== '') {
          out[safeKey] = redactAllLeaves(v, depth + 1, seen);
        } else {
          out[safeKey] = sanitizeAndRedactValue(v, depth + 1, seen);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  if (typeof value === 'function') {
    return '[Function]';
  }
  if (typeof value === 'symbol') {
    return redactSecrets(value.toString());
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  return '';
}
