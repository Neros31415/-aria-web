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
