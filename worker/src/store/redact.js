// Masks secrets before anything reaches the permanent log.
// Each rule keeps enough context (the key name, the scheme) for the event to stay readable.
const RULES = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED:private-key]'],
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/g, '[REDACTED:api-key]'],
  [/\btskey-[a-z]+-[A-Za-z0-9_-]{8,}/g, '[REDACTED:tailscale-key]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED:aws-key]'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, '[REDACTED:github-token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}\b/g, '[REDACTED:github-token]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED:slack-token]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED:google-key]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED:jwt]'],
  [/\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1$2[REDACTED]'],
  // scheme://user:password@host
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)(@)/gi, '$1[REDACTED]$3'],
];

// name=value / name: value where the name says secret; numbers and short values are left alone
// (so "max_tokens: 4096" stays readable)
const KV = /\b([\w.-]*?(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)s?[\w-]*)(\s*[=:]\s*)(["']?)([^\s"'&;,]+)/gi;

function redactString(s) {
  let out = s;
  for (const [re, rep] of RULES) out = out.replace(re, rep);
  out = out.replace(KV, (m, name, sep, q, value) => {
    if (value.length < 6 || /^\d+$/.test(value) || value.startsWith('[REDACTED')) return m;
    return `${name}${sep}${q}[REDACTED]`;
  });
  return out;
}

/** Returns { value, redacted } for a string or any JSON value (strings are masked recursively). */
export function redact(value) {
  let changed = false;
  const walk = (v) => {
    if (typeof v === 'string') {
      const r = redactString(v);
      if (r !== v) changed = true;
      return r;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, x] of Object.entries(v)) {
        // a key that names a secret masks its whole value
        if (/^(password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|authorization)$/i.test(k) && typeof x === 'string' && x) {
          o[k] = '[REDACTED]';
          changed = true;
        } else {
          o[k] = walk(x);
        }
      }
      return o;
    }
    return v;
  };
  const out = walk(value);
  return { value: out, redacted: changed };
}
