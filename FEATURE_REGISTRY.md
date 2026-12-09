# OMNIA — Feature Registry

Statuses: PLANNED · IN DEVELOPMENT · IMPLEMENTED · TESTED · VERIFIED · BLOCKED.
A feature is VERIFIED only after it works against real providers on a real device. Nothing below is VERIFIED yet.

Last update: 2026-12-09 (cycle 1, branch `omnia/foundation`).

| Feature | Module | Status | Tests | Known limitations / blockers | Next action |
|---|---|---|---|---|---|
| Central compliant model registry | `cloudflare/omnia-model-registry.mjs` | TESTED | 10 unit tests | Registry is a Worker var; no UI to add/remove models yet | Model manager UI writing to KV/D1 |
| Strict routing, no silent fallback | registry + worker `/chat` | TESTED | fallback/identity tests | Identity check relies on provider `model` field | Behavioral refusal-test harness per model |
| First verified compliant model | registry config | BLOCKED | — | No abliterated endpoint/key configured; OpenAI key not usable under policy | User picks provider; add `OMNIA_PROVIDER_KEY_*` secret |
| `/models` public registry API | worker | TESTED | auth test | — | Latency/cost history |
| Intelligence modes FAST/THINKING/CREATIVE/ENGINEERING | worker + HUD | TESTED (mocked provider) | e2e | Profiles only change tokens/temperature | Per-mode model assignment |
| Modes DEEP RESEARCH / AUTONOMOUS / MULTIMODAL | — | PLANNED | — | Need research tools, agent runtime | Phase 4/8 |
| Installable iPhone PWA | `omnia/` manifest, icons, SW | TESTED (Chromium) | e2e | Not tested on a physical iPhone; not deployed | Deploy to GitHub Pages, test on device |
| Offline shell | `omnia/sw.js` | TESTED (Chromium offline reload) | e2e | API/map data never cached by design | — |
| First-launch sequence | `omnia.js` boot | TESTED | e2e | Lines reflect real checks; replayable via LIAISON | Polish on device |
| Real conversation | `omnia.js` → `/chat` | TESTED (mocked provider) | e2e | No streaming; token kept in memory only (re-enter after app restart) | Streaming SSE; Supabase session auth |
| Message copy / regenerate | `omnia.js` | IMPLEMENTED | — | No edit of past messages | Edit + branch |
| Functional HUD | `omnia.js` | TESTED | e2e | Shows model, mode, link, task from real state | Resource/cost panels |
| Execution journal | `omnia.js` | TESTED | e2e | In-memory only | Persist server-side |
| Voice (device STT/TTS) | `omnia.js` | IMPLEMENTED | — | Device engine is outside the compliant registry → opt-in only | Compliant STT/TTS models |
| Geometric map renderer (2D, pan/zoom/rotate, grid, scale) | `omnia/map.js` | TESTED | e2e | 3D = CSS perspective view only (selection disabled while tilted) | WebGL extrusion |
| Real OSM data (Overpass) + place search (Nominatim) | `map.js` | IMPLEMENTED | e2e (mocked) | Fetch limited to views < 2.6 km; public endpoints rate-limited | Vector tiles provider |
| Selection: polygon, lasso, rectangle, brush, point, vertex edit | `map.js` | TESTED | e2e + geo tests | Vertex edits can create self-intersections | Validation on edit |
| Boolean ops add/subtract/intersect, invert, multi-region | `omnia/geo.js` | TESTED | 10 unit tests incl. randomized inclusion–exclusion | Degeneracies resolved by ~1e-7 perturbation | — |
| Real clipping / isolation of features | `geo.js`, `map.js` | TESTED | e2e | Building inner courtyards (multipolygons) not loaded | OSM relations |
| Area / perimeter (geodesic) | `geo.js` | TESTED | unit | Spherical approximation | — |
| Export GeoJSON / SVG / PNG transparent | `map.js` | TESTED (GeoJSON) / IMPLEMENTED (SVG, PNG) | e2e | GLB export missing | Phase 5 |
| Saved selections + undo/redo | `map.js` | TESTED (undo) | e2e | Saved on device only | Sync |
| Natural-language map commands | `omnia.js` | IMPLEMENTED (local parser) | e2e | Deterministic French patterns; not model tool-calling yet | Tool registry + model tool calls |
| Laboratory (image/video/audio/3D/embeddings) | `omnia.js` | PLANNED | — | Status bound to registry modalities; no compliant media model configured | Phase 6–7 |
| Persistent memory | existing worker (`/memory`, D1 authz) | IMPLEMENTED (pre-existing) | 73 legacy tests | OMNIA UI sends `memoryConsent:false` until identity migration | Memory UI |
| Agent runtime, tool registry, permissions L1–L5 | — | PLANNED | — | — | Phase 4/8 |
| Automation, productivity, research, data workspace | — | PLANNED | — | — | Phases 9 |
| Desktop companion | — | PLANNED | — | Not a PWA dependency | After PWA |
