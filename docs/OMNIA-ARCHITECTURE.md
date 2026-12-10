# OMNIA — Architecture & decisions (cycle 1)

## Foundation audit
| Candidate | Finding |
|---|---|
| `Neros31415/-aria-web` `main` | Minimal static PWA + ARIA Factory workflow (GitHub Actions → PR). |
| `feat/aria-brain-staging-integration` | **Selected.** Cloudflare Worker `aria-brain-staging` with session/KV auth, D1 authorization, consented memory, input validation, 73 passing tests. |
| `Neros31415/Project-one` | Empty repository. |
| Cloudflare account | Workers `aria-brain`, `aria-brain-staging`, `aria-nexus-staging`, `aria-companion-preview` — untouched. |

## Layout
```
omnia/                      PWA (served next to the existing app, e.g. /-aria-web/omnia/)
  index.html omnia.css omnia.js   shell, boot, HUD, 3 environments, chat
  map.js                    canvas vector map, tools, export, undo/redo (lazy-loaded)
  geo.js                    geometry engine (Greiner–Hormann booleans, clipping, geodesic measures)
  sw.js manifest.webmanifest icons/
cloudflare/
  aria-brain-staging.mjs    existing Worker; /chat now routes ONLY through the registry; new GET /models
  omnia-model-registry.mjs  compliance layer + OpenAI-compatible router
tests/                      node --test (legacy + omnia)
```

## Decisions
1. **Progressive rebuild.** OMNIA lives in `omnia/`; the existing ARIA UI and Worker routes keep working. Rollback = redeploy the previous Worker version / revert the branch.
2. **Model policy enforced server-side.** The hard-coded OpenAI call was removed from `/chat`. Bindings (`OPENAI_API_KEY`, etc.) are left in place, unread by chat, never deleted.
3. **Registry as Worker var** (`OMNIA_MODEL_REGISTRY`, JSON, non-secret). Keys are separate secrets named `OMNIA_PROVIDER_KEY_*`, referenced by name. "Verified" is a human decision recorded with a date; the router never infers compliance from provider marketing.
4. **OpenAI-compatible `/chat/completions`** as the single wire format (vLLM, llama.cpp server, Ollama, most hosted open-weight providers). Structured turn parsed tolerantly; unknown actions are rejected.
5. **No build step / no dependencies** for the PWA (network-restricted environment, iOS-first performance). Next.js migration not justified yet.
6. **Credentials never in web storage**: access token in memory only.
7. **Device voice** is outside the compliant registry → disabled unless the user explicitly opts in.

## Configuration
See `.env.example`.

## Deployment (not performed — requires authorization)
1. Merge `omnia/foundation` → deploy Worker to **staging** only (`wrangler deploy` with existing bindings + `OMNIA_MODEL_REGISTRY` + key secret).
2. Publish GitHub Pages; open `https://neros31415.github.io/-aria-web/omnia/` in Safari → Partager → Sur l'écran d'accueil.
3. Validate on a physical iPhone (safe areas, keyboard, standalone launch, offline).

---

# Cycle 2 (branch `omnia/cycle-2`, based on `omnia/foundation`)

## GitHub 403 — diagnosis
- `git push` is refused by the session's GitHub gateway with: *"Claude doesn't have GitHub access to Neros31415/-aria-web"*.
- The repository itself reports push/admin permissions for the account; the block is the **Claude GitHub App not being installed (or linked) for this repository**.
- Fix (owner action): install the app on `Neros31415/-aria-web` at https://github.com/apps/claude/installations/select_target, or reconnect GitHub from claude.ai → Settings → Connectors.
- Until then, work is preserved as commits on local branches + a git bundle (`omnia-branches.bundle`) delivered with each cycle.

## Integration plan (no merge without explicit authorization)
1. Push `omnia/foundation` (cycle 1) and `omnia/cycle-2` (cycle 2 on top) — new branches only, nothing overwritten.
2. Open one PR `omnia/cycle-2 → feat/aria-brain-staging-integration` (or a new `omnia/integration` branch), never into `main`.
3. CI (`.github/workflows/omnia-checks.yml`) runs syntax checks + 105 Node tests.
4. Staging deployment of the Worker only after authorization; production untouched.

## Intelligence core
```
client ──POST /chat {stream:true, messages, mode, model?, appState, memoryConsent}──► worker
worker: auth → validation (text + images) → memory gates → instructions
        → streamTurn(): analyzeRequest → selectRoute (compliant only) → fitContext
        → provider /chat/completions (stream, tools if model.toolCalling)
        → SSE to client: route · delta · tool · done | error
        server tools (memory_save) executed in-loop (≤3 rounds); client tools forwarded
client: renders deltas, executes client tools on real app state, shows action chips
```
Routing: hard filters = compliance, modality (vision if images), context window; soft ordering = requested model, tool calling when the request looks actionable, mode affinity (`modes` field), registry priority.

## Map engine
`map.js` (2D, state owner: features, region, selectedIds, hidden, heights) ← shared → `map3d.js` (WebGL view: extrusion, terrain, picking). 3D rebuilds only when a geometry signature changes.

---

# Cycle 3 — Cognitive engine (branch `omnia/cycle-3`)

```
POST /agent/run {agent, autonomy 1–5, messages, summary?, memoryConsent, clientId, appState}
  → [summary if history > ~3.5k tokens: compliant model, persisted with consent]
  → drive(run): frame stack (depth ≤ 2)
       model step (compliant + toolCalling only) → tool_calls queued
       each call: permission (agent tools ∩ level ≤ min(agent level, autonomy)) → schema validation
                  → loop guard (same call ×3) → execute:
                     server: calculate · plan_update · memory_search/save · delegate (push frame)
                     sensitive (L5): suspend kind=confirm
                     client (map/UI): suspend kind=client_tools
       limits: steps 14 · tool calls 30 · tokens 80k · 4 consecutive errors · 25 s slice → yield
  → SSE: run · summary · step · model · thought · plan · tool_call · observation · delegate · delegate_result
         · confirm · suspend{state=HMAC(run)} · answer · done | error
POST /agent/continue {state, results | approvals}  (state verified: signature, owner, TTL)
GET  /agent/runs, /agent/runs/:id  (journal in KV OMNIA_RUNS)
```
Agents: orchestrator (L3, delegates), map-analyst (L2, map tools), planner (L2), archivist (L5, memory incl. forget), assistant (L2).

# Multimodal contract
`GET /media/capabilities`, `POST /media/{image-generation|audio-stt|audio-tts|image-editing|video-generation|3d}`.
Implemented adapters: OpenAI-compatible images / transcriptions / speech. Others return 501 until a provider adapter exists. All routed through the compliant registry by modality.

# Map
GLB writer (`omnia/glb.js`), 3×3 relief tiles, IndexedDB session (`omnia/store.js`), touch gestures (pinch/twist, double-tap, long-press).

---

# Cycle A — Budget Guard, Provider Manager, pinned selection (branch `omnia/cycle-a`)
See `docs/OMNIA-CYCLE-A.md` (architecture, rules, statuses, risks) and `docs/OMNIA-CYCLE-A-AUDIT.md` (audit).
Every provider call is checked twice: by class in the registry (`complianceIssues` → `policyIssues`) and by
`authorize()` inside the transport right before the network. Default budget is 0 €: only FREE_PERMANENT
(declared zero price) and LOCAL (loopback) endpoints can be called.
