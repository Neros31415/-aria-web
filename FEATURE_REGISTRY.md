# OMNIA — Feature Registry

Statuses: PLANNED · IN DEVELOPMENT · IMPLEMENTED · TESTED · VERIFIED · BLOCKED.
TESTED = automated test observed passing (Node unit tests and/or headless Chrome, iPhone 393×852 viewport, mocked providers).
VERIFIED = working against real providers on a physical iPhone. **Nothing is VERIFIED yet.**

Last update: 2026-12-09 — cycle 2, branch `omnia/cycle-2` (built on `omnia/foundation`).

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

## Not started
Automation engine · research engine · data workspace · desktop companion · image/video/3D generation · permission levels L1–L5 runtime.
