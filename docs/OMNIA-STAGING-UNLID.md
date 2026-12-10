> **Cycle A (2026-12-10) — Unlid désactivé par défaut.** Budget global 0 € : Unlid est classé `PAID` et son fournisseur est `enabled: false` dans `wrangler.omnia-staging.json`. Son adaptateur, ses tests et cette procédure sont conservés. La sonde réelle Unlid est refusée par le Budget Guard (`BLOCKED paid_endpoints_disabled`, aucune requête envoyée) tant qu'un humain n'a pas défini les variables `OMNIA_UNLID_PROBE_AUTHORIZED=true` et `OMNIA_PROBE_BUDGET_EUR` (voir `.github/workflows/omnia-probe.yml`). Le workflow `omnia-staging.yml` (probe/deploy) reste inutilisable : il n'est pas sur `main`, et sa sonde Unlid serait bloquée. Voir `docs/OMNIA-CYCLE-A.md`.

# OMNIA — Unlid on staging (cycle 4)

Status: **prepared, not deployed.** Production (`aria-brain`) is never targeted.

## 1. Provider facts (checked 2026-12-09, unlid.ai)
| Item | Value |
|---|---|
| Base URL | `https://api.unlid.ai/v1` (OpenAI-compatible `/chat/completions`, `/models`) |
| Auth | `Authorization: Bearer ul-…` |
| Model | `deepseek-v4.1-flash-abliterated` — DeepSeek V4.1 Flash (1017), abliterated, FP8; distinct from `…-uncensored` and `…-abliterated-fast` |
| Context / max output | 1,048,576 / 131k tokens |
| Capabilities | tools, reasoning, streaming (vision announced, **not enabled in OMNIA until tested**) |
| Price per 1M tokens | $0.13 in · $0.48 out · $0.02 cached in (prices vary over time — re-check before verifying) |
| Errors | 400 `context_length_exceeded` · 401 bad key · 402 balance · 429 rate/budget (`retry-after`, `key_budget_exceeded`, `account_budget_exceeded`) · 502 upstream · 503 `model_paused` |
| Latency | status page avg ≈ 28 s for this model → `timeoutMs: 90000` |
| Trace | `x-unlid-trace-id` response header (logged in attempts) |
| Retention | bodies kept only to serve; metadata (model, tokens, cost, latency) kept |

Unknowns to confirm with the probe: exact `model` string echoed in responses (identity is strict), reasoning field name, whether reasoning must be replayed with tool calls (`replayReasoning`, default off).

## 2. Configuration
**Worker config:** `wrangler.omnia-staging.json` (name pinned to `aria-brain-staging`, existing bindings reproduced: `ARIA_USERS`, `ARIA_MEMORY`, `ARIA_AUTHZ_DB`, `AI`, `ARIA_AUTH_MODE`).

| Name | Kind | Where | Notes |
|---|---|---|---|
| `OMNIA_MODEL_REGISTRY` | var (JSON) | config file | Unlid entry ships `verification.status: "unverified"` |
| `OMNIA_RUN_MAX_COST_USD` | var | config file | `0.25` per agent run |
| `OMNIA_PROVIDER_KEY_UNLID` | **secret** | Cloudflare | never in files, logs or the browser |
| `OMNIA_RUN_SECRET` | **secret** | Cloudflare | ≥ 32 random chars, signs suspended runs |
| `OMNIA_RUNS` | KV binding | to create | name suggestion `OMNIA_RUNS_STAGING` |
| `OPENAI_API_KEY`, `ARIA_ACCESS_TOKEN` | existing secrets | unchanged | secrets survive deploys; OpenAI is no longer called by `/chat` |

**GitHub repository secrets** (Settings → Secrets and variables → Actions, works from a phone):
`UNLID_API_KEY`, `OMNIA_RUN_SECRET`, `CLOUDFLARE_API_TOKEN` (Workers Scripts:Edit + KV + D1 read, account-scoped), `CLOUDFLARE_ACCOUNT_ID`, `OMNIA_STAGING_TOKEN` (a staging session token for the smoke test).

## 2bis. Blocage constaté le 2026-12-10 et procédure de sonde réelle
- **`omnia-staging.yml` ne peut pas être lancé** : GitHub n'autorise `workflow_dispatch` que pour un fichier présent sur la branche par défaut (`main`). L'API répond `404 workflow omnia-staging.yml not found on the default branch`. Le bouton « Run workflow » n'apparaît donc pas.
- **Contournement sans toucher `main`** : `.github/workflows/omnia-probe.yml` lance uniquement la sonde (aucun déploiement, aucun accès Cloudflare) sur push vers `omnia/cycle-4.1-probe` ou `omnia/probe/**`.
- **Secret absent** : la première exécution (run 48431004182) a trouvé `UNLID_API_KEY` vide dans l'environnement `staging` comme au niveau du dépôt.
- **Pour lancer la sonde réelle** : ajouter `UNLID_API_KEY` (Settings → Secrets and variables → Actions, ou Environments → staging), puis Actions → le run « OMNIA Unlid probe » en échec → *Re-run all jobs*. Les secrets sont lus au moment de la relance.
- Lecture du résultat : `PASS`/`FAIL` par contrôle ; `INFO stream reasoning delta` signifie que le fournisseur n'expose pas de delta de raisonnement en streaming. Ce n'est pas un échec et cela ne prouve pas que le modèle ne raisonne pas.

## 3. Staging-only procedure (all from GitHub → Actions → "OMNIA staging (manual only)", branch `omnia/cycle-4`)
1. **Create the KV namespace** `OMNIA_RUNS_STAGING` (Cloudflare dashboard → Storage → KV) and copy its ID.
2. **probe** — checks catalog, strict identity, streaming (identity, content, termination; reasoning = INFO), native tool round-trip, usage. All blocking checks must PASS.
3. **preflight** with `runs_kv_id` — runs the 146 tests, then refuses if the config targets another Worker, drops a live binding, contains a placeholder or a key, or routes to a non-compliant model.
4. **deploy** with `runs_kv_id`, `confirm = DEPLOY-STAGING`, and `mark_verified = true` only if you accept the model after the probe (recorded with date, actor and run id). Deploy re-runs probe + preflight first, sets the two secrets, then deploys to `aria-brain-staging` only.
5. **smoke** — `/health`, `/models` (routable, no secret), `/chat`, `/chat` stream, `/agent/run` tool loop, `/agent/runs` journal.

Rollback: Cloudflare dashboard → Workers → aria-brain-staging → Deployments → roll back to the previous version (the current one is version 26, `c1387164…`).

## 4. Smoke-test pass criteria
All 7 checks PASS; agent run shows a `calculate` observation and a cost; no `ul-` string appears in any response; `/models` lists only compliant models.
