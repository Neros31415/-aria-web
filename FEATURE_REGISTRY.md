# OMNIA — Feature Registry

Statuses: PLANNED · IN DEVELOPMENT · IMPLEMENTED · TESTED · VERIFIED · BLOCKED.
TESTED = automated test observed passing (Node unit tests and/or headless Chrome, iPhone 393×852 viewport, mocked providers).
VERIFIED = working against real providers on a physical iPhone. **Nothing is VERIFIED yet.**

Last update: 2026-12-10 — cycle A, branch `omnia/cycle-a` (← cycle-4.1-probe ← cycle-4.1 ← cycle-4 …). Cycle A statuses use NOT_IMPLEMENTED · IMPLEMENTED · SIMULATED · PROVIDER_CONNECTED · REAL_TEST_PASSED · VALIDATED.

## Intelligence (server — `cloudflare/`)
| Feature | Module | Status | Evidence | Limits / blockers | Next |
|---|---|---|---|---|---|
| Compliant model registry, no silent fallback | `omnia-model-registry.mjs` | TESTED | 10 unit tests | Registry in a Worker var | Model manager writing to KV/D1 |
| First real compliant model | config | BLOCKED | — | No abliterated endpoint/key provided | User chooses provider |
| Capability routing (vision, context size, tool calling, mode affinity) | `omnia-intelligence.mjs` `selectRoute` | TESTED | routing tests | Heuristic intent detection | Learned / model-assisted router |
| Streaming (SSE) with pre-first-byte compliant fallback | `streamTurn` + worker `/chat` `stream:true` | TESTED | 3 stream tests + e2e | Mid-stream failure ends the turn (no hidden switch) | Resume support |
| Context management (budget fitting, token estimate) | `fitContext`, `contextBudget` | TESTED | unit | Estimate = chars/3.5, no summarization | Rolling summaries |
| Tool / function calling (validated schemas, client + server tools) | `TOOLS`, `validateToolCall` | TESTED | unit + e2e | Client-tool results are not fed back to the model (one round) | Client→server tool result loop |
| Persistent memory via `memory_save` tool | worker `serverTools` | TESTED (unit, mocked KV) | server-tool test | Same consent + identity-migration gates as before | Memory UI, semantic recall |
| Multimodal input (images, max 2, data-URL, opt-in body size) | `normalizeContent`, worker | TESTED | unit + e2e | Images only; no audio/video input | Compliant STT model |
| Agent profiles + `/agents` catalog | `AGENT_PROFILES`, `describeAgents` | TESTED | unit + e2e | Profiles only; no orchestrator loop yet | Planner/executor runtime |
| App state to the model as untrusted data | `appStateBlock` | TESTED | e2e assertion | 2 KB cap | — |

## HUD (client — `omnia/`)
| Feature | Status | Evidence | Limits | Next |
|---|---|---|---|---|
| Installable PWA, offline shell (cache v2) | TESTED (Chromium) | e2e offline reload | Not tried on a physical iPhone | Device test |
| Translucent HUD, ambient grid, transitions, reduced-motion | IMPLEMENTED | screenshots | Visual only | Device tuning |
| Streaming assistant, live caret, tool action chips | TESTED | e2e | — | Message editing |
| Image attachments (camera/photos, on-device resize, memory-only) | TESTED | e2e (request carries image part + header; thread stored without image) | — | — |
| Task manager (create/complete/delete, due dates, HUD counter, `task_create` tool) | TESTED | e2e | Stored on device only | Server sync |
| Real system indicators (route, latency, tokens, context, SW, storage, WebGL…) | TESTED | e2e | — | Cost tracking |
| Voice commands (device STT → local command parser → model) | IMPLEMENTED | — (no mic in headless) | Device engine is outside the registry → opt-in | Compliant STT/TTS |
| Laboratory: vision analysis (streamed), agents, capability matrix | TESTED | e2e | Generation (image/video/3D/audio) needs compliant media models | Phase 6 |
| Local deterministic commands (short single-intent only) | TESTED | e2e | French patterns | — |

## Map engine (client — `omnia/map*.js`, `geo.js`)
| Feature | Status | Evidence | Limits | Next |
|---|---|---|---|---|
| 3D WebGL renderer (extrusion, monochrome lighting, luminous edges, fog) | TESTED | e2e (81 buildings, 810 triangles) + screenshots | Roofs of holed polygons ignore holes | Hole-aware triangulation |
| Terrain relief (Terrarium DEM, wireframe, exaggeration) | TESTED (mocked tile) | e2e | One z14 tile around the centre | Multi-tile |
| Camera: pan, pinch-zoom, twist-rotate, pitch, buttons | IMPLEMENTED | partially (buttons) | Gesture tuning on device | — |
| GPU picking + building inspector | TESTED | e2e pick → inspector | — | — |
| Per-building manipulation: height edit, select, isolate, hide, export | TESTED | e2e (height 48→120 m, volume updated, GeoJSON export) | Edits are session-only | Persist edits |
| Selection: polygon, lasso, rectangle, brush, point, vertex edit; add/subtract/intersect/invert | TESTED | geo unit tests + e2e | — | — |
| Cut-out isolation rendered in 3D (clipped footprints extruded) | TESTED | e2e (11 clipped → 10 buildings in 3D) | — | GLB export |
| Attribute selection (height range, within selection) | TESTED | e2e (17 and 5 buildings) | Heights default to 10 m when OSM has none (flagged) | — |
| Geometry: area, perimeter, footprint, volume, mean/max height | TESTED | unit + e2e | Spherical approximation | — |
| Natural-language map commands (tools + local parser) | TESTED (mocked model) | e2e | Needs a tool-capable compliant model in production | — |
| Export GeoJSON / SVG / PNG | TESTED (GeoJSON) | e2e | GLB missing | Phase 5 |

## Cognitive engine (cycle 3 — `cloudflare/omnia-cognitive.mjs`, `omnia-agent-routes.mjs`)
| Feature | Status | Evidence | Limits / blockers | Next |
|---|---|---|---|---|
| Recursive tool loop (plan → act → observe → correct → answer) | TESTED | unit: loop, self-correction after tool error | Model calls are non-streaming inside the loop | Stream the final answer |
| Executable agents (orchestrator, map-analyst, planner, archivist, assistant) with objectives, tool lists, levels | TESTED | unit + worker e2e | Agent prompts are static | Per-agent tuning |
| Permissions L1–L5 (agent level ∩ user autonomy), schema validation, unknown tools refused | TESTED | unit: denied / invalid / unknown never execute | — | — |
| Confirmation for sensitive tools (memory_forget) | TESTED | worker e2e: refusal keeps memory, approval deletes; browser e2e confirm UI | Only one L5 tool today | More destructive tools behind L5 |
| Delegation / multi-agent orchestration (depth ≤ 2, frame stack) | TESTED | worker e2e: orchestrator → planner → client tool → resume → synthesis | Sequential delegation (no parallel agents) | Parallel sub-runs |
| Client tools inside the loop via signed suspend/resume (HMAC, owner-bound, 15 min TTL) | TESTED | tamper / owner / expiry tests; browser e2e results fed back | Requires `OMNIA_RUN_SECRET` | — |
| Limits: steps 14, tool calls 30, tokens 80k, repeat 3, consecutive errors 4, 25 s slices with auto-resume | TESTED | unit tests per limit | Token count relies on provider usage | Cost budget in € |
| Full action journal (SSE trace + KV `OMNIA_RUNS`, `/agent/runs`) | TESTED | worker e2e: trace persisted across segments; browser runs tab | Requires `OMNIA_RUNS` binding | Retention policy UI |
| Persistent memory: user + per-agent namespaces, lexical search | TESTED | consent gate, namespace isolation, ranking tests | Lexical (no embeddings model) | Compliant embeddings |
| Automatic conversation summarization (compliant model) + persisted summary | TESTED | worker e2e; browser e2e (client sends summary + recent turns) | Summary quality depends on model | — |
| Safe arithmetic tool (no eval) | TESTED | unit incl. rejection cases | — | — |

## Multimodal layer (cycle 3 — `cloudflare/omnia-media.mjs`, Lab)
| Feature | Status | Evidence | Limits | Next |
|---|---|---|---|---|
| Unified media contract + `/media/capabilities` (compliant routing per modality) | TESTED | unit + worker test | — | — |
| Image generation (OpenAI-compatible `/images/generations`) | TESTED (mocked provider) | unit + browser e2e | Needs a compliant image model | Image editing adapter |
| Speech-to-text (`/audio/transcriptions`, multipart) | TESTED (mocked) | unit | Recording UI untested in headless (no mic) | Device test |
| Text-to-speech (`/audio/speech`) | TESTED (mocked) | unit | — | — |
| Video, 3D reconstruction, image editing | PLANNED (contract only) | unit: explicit 501 `adapter_not_implemented` | No standard wire format | Provider-specific async adapters |

## Map engine (cycle 3)
| Feature | Status | Evidence | Limits | Next |
|---|---|---|---|---|
| GLB export (per-building nodes, OSM ids, heights, Y-up meters) | TESTED | unit (round-trip, bounds) + browser e2e (edited height in file) | No terrain mesh in GLB | Terrain mesh export |
| Multi-tile relief (3×3 Terrarium tiles, 97×97 grid, partial-load tolerant) | TESTED (mocked tiles) | browser e2e 9/9 tiles | z14 only | Adaptive zoom |
| Session persistence (IndexedDB: geometry, edits, hidden, selection, view) | TESTED | browser e2e: reload keeps height 150 m and hidden element | Device-local | Server sync |
| Touch: pinch/twist 2D & 3D, double-tap zoom, long-press inspect | TESTED (CDP touch events) | browser e2e | Not yet on a physical device | Device tuning |

## Real provider (cycle 4 — `cloudflare/omnia-provider.mjs`)
| Feature | Status | Evidence | Limits / blockers | Next |
|---|---|---|---|---|
| Unlid OpenAI-compatible adapter (shared by /chat, streaming, agents) | TESTED (local HTTP mock) | `tests/omnia-unlid.test.mjs` | No real call yet | Probe with real key |
| Server-side auth, key never sent to browser | TESTED | key absent from SSE, /models, errors | — | — |
| Idempotent retries (same Idempotency-Key), backoff, retry-after, timeouts | TESTED | timeout→retry, 502→429→200, long retry-after refused | — | — |
| Error classes (401, 402, 404, 429 rate/budget, 503 model_paused, 400 context) | TESTED | per-code tests | — | — |
| Strict identity (exact id / explicit aliases, missing identity rejected) | TESTED | unit + HTTP + streaming first chunk | Real echo string unconfirmed | Probe |
| Native tool_calls, tool results round-trip, multi-step | TESTED | requests inspected on the mock | — | — |
| Usage + cost (cached/reasoning tokens, provider-reported cost wins) and per-run cost budget | TESTED | cost arithmetic + cost_budget_exhausted | Prices are config, re-check | — |
| Unlid model connected on staging | BLOCKED → **disabled (cycle A)** | — | PAID under a 0 € budget; provider `enabled:false` | Human spending decision |

## Cycle A — financial safety & multi-provider foundation (`docs/OMNIA-CYCLE-A.md`)
| Feature | Status | Evidence | Limits |
|---|---|---|---|
| Budget Guard (0 € default, server-side, fail-closed) | IMPLEMENTED | `tests/omnia-budget.test.mjs` (unit + Worker/transport/agents/media paths) | per-isolate lock; KV eventual consistency |
| Access classes FREE_PERMANENT / FREE_TRIAL / PAID / LOCAL / UNKNOWN | IMPLEMENTED | idem | — |
| Free-tier quotas, tariff-change detection, decision journal | IMPLEMENTED | idem | minute quota per isolate |
| Pinned model never replaced; auto fallback traced (`switch`) | IMPLEMENTED | `tests/omnia-routing.test.mjs` | — |
| Central registry (providers + models, taxonomy) | IMPLEMENTED | registry/providers tests | config-driven (Worker var) |
| Provider Manager + OpenRouter adapter | IMPLEMENTED, not connected | `tests/omnia-providers.test.mjs` (mocked) | no key, no real call |
| Simulation mode (no key) | SIMULATED | labelled, zero network calls verified | dev only; refused by preflight |
| `/api/v1/*` read-only API | IMPLEMENTED | Worker tests | — |
| Image / video engine contracts (jobs, files, content policy) | IMPLEMENTED (contracts) — engines NOT_IMPLEMENTED | `tests/omnia-engines.test.mjs` | no GPU backend |
| Any real provider | NOT_IMPLEMENTED | — | needs `OPENROUTER_API_KEY` (cycle B) |

## Not started
Automation engine · research engine · data workspace · desktop companion · image/video/3D generation · permission levels L1–L5 runtime.
