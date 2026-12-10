// OMNIA internal API v1 (read-only in cycle A). Mounted by the Worker after
// authentication, like every other route. Legacy routes are kept:
//   GET /models              → same payload as GET /api/v1/models (legacy alias)
//   GET /media/capabilities  → media subset of GET /api/v1/capabilities
import { describeRegistry, describeModel, loadRegistry } from "./omnia-model-registry.mjs";
import { listProviders, getCapabilities, getAvailability } from "./omnia-providers.mjs";
import { budgetStatus } from "./omnia-budget.mjs";
import { describeEngines } from "./omnia-engines.mjs";
import { mediaCapabilities } from "./omnia-media.mjs";

const ROUTES = /^\/api\/v1\/(providers|providers\/status|models|models\/[a-z0-9][a-z0-9._-]{0,63}|capabilities|budget)$/;
export const isApiV1Route = (pathname) => pathname.startsWith("/api/v1/");

const publicProvider = (p, models) => ({
  id: p.id, name: p.name, adapter: p.adapter, access: p.access, enabled: p.enabled,
  endpointHost: (() => { try { return new URL(p.endpoint).host; } catch { return null; } })(),
  keyRequired: p.apiKeySecret !== null, capabilities: getCapabilities(p), limits: p.limits,
  restrictions: p.restrictions, terms: p.terms, verification: p.verification, models: models.map((m) => m.id)
});

export async function handleApiV1(req, env, url, { json, fetchImpl = fetch }) {
  if (req.method !== "GET") return json({ error: "method_not_allowed" }, 405);
  const m = ROUTES.exec(url.pathname);
  if (!m) return json({ error: "not_found" }, 404);
  const route = m[1];
  if (route === "providers") return json({ providers: listProviders(env).map(({ provider, models }) => publicProvider(provider, models)), errors: loadRegistry(env).errors });
  if (route === "providers/status") {
    // live=1 performs metadata-only requests (model list, key status). Never an inference call.
    const live = url.searchParams.get("live") === "1";
    const status = [];
    for (const { provider, models } of listProviders(env)) status.push(await getAvailability(provider, env, { fetchImpl, live, models }));
    return json({ live, simulation: env.OMNIA_SIMULATION === "true", providers: status });
  }
  if (route === "models") return json(describeRegistry(env));
  if (route.startsWith("models/")) {
    const id = route.slice("models/".length);
    const model = loadRegistry(env).models.find((x) => x.id === id);
    return model ? json(describeModel(model, env)) : json({ error: "model_not_found" }, 404);
  }
  if (route === "capabilities") return json({ engines: describeEngines(), media: mediaCapabilities(env), selection: { manual: "pinned (never replaced)", auto: "fallback among routable models, each switch traced" } });
  if (route === "budget") return json(await budgetStatus(env));
  return json({ error: "not_found" }, 404);
}
