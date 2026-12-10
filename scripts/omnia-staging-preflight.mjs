// OMNIA — staging preflight. Refuses to proceed if the deployment config would:
//   · target anything other than aria-brain-staging
//   · drop a binding that the live staging Worker currently has
//   · contain a placeholder ID or a secret-looking value
//   · route to a non-compliant model
//   · lack a durable spend/quota ledger (KV binding OMNIA_LEDGER)
//   · relax the 0 € budget policy (budgets, paid / promotional / unknown-price endpoints, auto top-up, simulation)
// Usage: CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… node scripts/omnia-staging-preflight.mjs
import { readFileSync } from "node:fs";
import { describeRegistry, COMPLIANT_CLASSIFICATIONS } from "../cloudflare/omnia-model-registry.mjs";

// The deployed configuration must carry the zero-budget policy explicitly.
export const ZERO_BUDGET_VARS = Object.freeze({ OMNIA_MONTHLY_BUDGET: "0", OMNIA_DAILY_BUDGET: "0", OMNIA_AUTO_TOPUP: "false", OMNIA_PAID_ENDPOINTS_ENABLED: "false", OMNIA_UNKNOWN_PRICE_ALLOWED: "false", OMNIA_PROMOTIONAL_ENDPOINTS_ENABLED: "false" });

export function checkConfig(cfg, liveBindings = null) {
  const errors = [];
  if (cfg.name !== "aria-brain-staging") errors.push("le nom du Worker doit être aria-brain-staging");
  const text = JSON.stringify(cfg);
  const placeholders = (cfg.kv_namespaces || []).filter((b) => /REPLACE_WITH/.test(String(b.id))).map((b) => b.binding);
  if (placeholders.length || /REPLACE_WITH/.test(text)) errors.push(`identifiant à remplacer encore présent (${placeholders.join(", ") || "?"})`);
  // Without a durable ledger, free-tier quotas and pricing blocks are lost when the Worker restarts.
  if (!(cfg.kv_namespaces || []).some((b) => b.binding === "OMNIA_LEDGER")) errors.push("binding KV OMNIA_LEDGER absent : quotas et blocages tarifaires non persistants");
  if (/ul-[A-Za-z0-9]{8,}|sk-[A-Za-z0-9]{8,}/.test(text)) errors.push("valeur ressemblant à une clé API dans la config");
  const declared = new Set([
    ...(cfg.kv_namespaces || []).map((b) => b.binding), ...(cfg.d1_databases || []).map((b) => b.binding),
    ...(cfg.ai ? [cfg.ai.binding] : []), ...Object.keys(cfg.vars || {})
  ]);
  if (liveBindings) for (const b of liveBindings) {
    if (b.type === "secret_text") continue; // secrets survive deploys
    if (!declared.has(b.name)) errors.push(`binding existant non repris : ${b.name} (${b.type})`);
  }
  for (const [k, v] of Object.entries(ZERO_BUDGET_VARS)) if (String(cfg.vars?.[k]) !== v) errors.push(`politique budget 0 € non respectée : ${k} doit valoir "${v}"`);
  if (String(cfg.vars?.OMNIA_SIMULATION ?? "false") === "true") errors.push("OMNIA_SIMULATION ne doit pas être activé dans une config déployée");
  const reg = describeRegistry({ ...(cfg.vars || {}), OMNIA_MODEL_REGISTRY: cfg.vars?.OMNIA_MODEL_REGISTRY, OMNIA_PROVIDER_KEY_UNLID: "present-at-runtime", OMNIA_PROVIDER_KEY_OPENROUTER: "present-at-runtime" });
  if (reg.errors.length) errors.push("registre invalide : " + reg.errors.join(","));
  for (const m of reg.models) if (!COMPLIANT_CLASSIFICATIONS.includes(m.classification)) errors.push("modèle non conforme dans le registre : " + m.id);
  for (const m of reg.models) if (m.routable && !["FREE_PERMANENT", "LOCAL"].includes(m.access)) errors.push("modèle payant ou inconnu routable : " + m.id);
  const notes = reg.models.map((m) => `${m.id}: ${m.routable ? "routable" : "non routable (" + m.issues.join(",") + ")"}`);
  return { ok: errors.length === 0, errors, notes };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = JSON.parse(readFileSync(new URL("../wrangler.omnia-staging.json", import.meta.url), "utf8"));
  let live = null;
  const { CLOUDFLARE_API_TOKEN: tok, CLOUDFLARE_ACCOUNT_ID: acct } = process.env;
  if (tok && acct) {
    const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acct}/workers/scripts/aria-brain-staging/settings`, { headers: { Authorization: "Bearer " + tok } });
    const j = await r.json();
    if (!j.success) { console.error("FAIL lecture des bindings live :", JSON.stringify(j.errors)); process.exit(1); }
    live = j.result.bindings || [];
    console.log("bindings live :", live.map((b) => `${b.name}:${b.type}`).join(", "));
  } else console.log("(pas de jeton Cloudflare : comparaison avec le Worker live ignorée)");
  const out = checkConfig(cfg, live);
  out.notes.forEach((n) => console.log("registre —", n));
  out.errors.forEach((e) => console.error("FAIL", e));
  console.log(out.ok ? "PREFLIGHT OK" : "PREFLIGHT REFUSÉ");
  process.exit(out.ok ? 0 : 1);
}
