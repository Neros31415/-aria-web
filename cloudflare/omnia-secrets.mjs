// OMNIA secret hygiene (V7). Two layers:
//   1. provider-controlled strings (identity, trace ids) are reduced to a safe charset
//      and stripped of anything that looks like a credential before being kept;
//   2. every outbound payload (JSON responses, SSE events) is scrubbed of the actual
//      secret values configured in the Worker environment, whole or truncated.
// Provider error messages are never kept at all (see classifyError).

// Environment variables whose values are secrets (names only; values are never logged).
const SECRET_NAME = /^(OMNIA_PROVIDER_KEY_[A-Z0-9_]+|OMNIA_RUN_SECRET|ARIA_ACCESS_TOKEN|[A-Z0-9_]*_(API_KEY|SECRET|TOKEN|SERVICE_ROLE_KEY))$/;
const MIN_SECRET = 12;   // shorter values are not treated as secrets (would redact ordinary words)
const MIN_FRAGMENT = 12; // a leaked prefix of at least this many characters is redacted
const REDACTED = "[redacted]";
// Credential shapes redacted even when the value is not configured here.
const KEY_SHAPES = /(?<![A-Za-z0-9])(sk-or-v1-[A-Za-z0-9_-]{6,}|sk-[A-Za-z0-9_-]{16,}|ul-[A-Za-z0-9_-]{16,}|Bearer\s*[A-Za-z0-9._~+/=-]{8,})/gi;

export function secretValues(env) {
  const out = [];
  for (const [name, value] of Object.entries(env || {})) {
    if (typeof value === "string" && value.length >= MIN_SECRET && SECRET_NAME.test(name)) out.push(value);
  }
  return out;
}

/**
 * Remove configured secret values (whole or any leaked prefix ≥ 12 chars). With { shapes: true }
 * credential-shaped tokens are removed too (only for short provider-controlled strings: on free
 * text the shapes would also hit ordinary words).
 */
export function redactSecrets(text, env, { shapes = false } = {}) {
  if (typeof text !== "string" || !text) return text;
  let out = text;
  for (const secret of secretValues(env)) {
    const head = secret.slice(0, MIN_FRAGMENT);
    let i = out.indexOf(head);
    while (i >= 0) {
      let j = MIN_FRAGMENT;
      while (j < secret.length && out[i + j] === secret[j]) j++;
      out = out.slice(0, i) + REDACTED + out.slice(i + j);
      i = out.indexOf(head, i + REDACTED.length);
    }
  }
  return shapes ? out.replace(KEY_SHAPES, REDACTED) : out;
}

/** Provider-controlled short string (model identity, trace id): safe charset, bounded, redacted. */
export function sanitizeProviderString(value, env, max = 120) {
  if (typeof value !== "string" || !value) return null;
  const cleaned = redactSecrets(value, env, { shapes: true }).replace(/[^A-Za-z0-9._:/@+\-[\]]/g, "").slice(0, max);
  return redactSecrets(cleaned, env, { shapes: true }) || null;
}
