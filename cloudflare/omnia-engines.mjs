// OMNIA engines — provider-independent contracts for the LLM, IMAGE and VIDEO engines.
//
// Cycle A delivers contracts only: request validation, job lifecycle, progress,
// results/file descriptors, error codes and a KV job store. No image or video
// adapter exists yet, so both engines report status NOT_IMPLEMENTED and refuse
// to run. Nothing here may claim a generation happened.

export const FEATURE_STATUS = Object.freeze(["NOT_IMPLEMENTED", "IMPLEMENTED", "SIMULATED", "PROVIDER_CONNECTED", "REAL_TEST_PASSED", "VALIDATED"]);
export const JOB_STATES = Object.freeze(["queued", "running", "succeeded", "failed", "cancelled"]);
const TRANSITIONS = { queued: ["running", "cancelled", "failed"], running: ["succeeded", "failed", "cancelled"], succeeded: [], failed: [], cancelled: [] };
export const ENGINE_ERRORS = Object.freeze(["invalid_request", "adapter_not_implemented", "no_compliant_model", "budget_refused", "requested_model_unavailable", "provider_error", "timeout", "cancelled", "content_refused", "file_rejected", "job_not_found", "invalid_transition"]);

export const ENGINES = Object.freeze({
  llm: { name: "OMNIA LLM ENGINE", status: "IMPLEMENTED", modes: ["chat", "stream", "tools", "agents"], async: false, note: "chat/stream/tools via omnia-provider.mjs; real provider not yet validated" },
  image: { name: "OMNIA IMAGE ENGINE", status: "NOT_IMPLEMENTED", operations: ["text-to-image", "image-to-image", "inpainting", "outpainting", "upscaling"], async: true, note: "contract only; no compliant zero-cost GPU backend available" },
  video: { name: "OMNIA VIDEO ENGINE", status: "NOT_IMPLEMENTED", operations: ["text-to-video", "image-to-video", "video-to-video"], async: true, note: "contract only; Wan 2.2 needs a GPU host" }
});

const LIMITS = Object.freeze({
  promptChars: 2000, negativeChars: 1000, minSide: 256, maxSide: 2048, sideMultiple: 64, maxBatch: 4,
  maxSteps: 80, maxImageBytes: 8 * 1024 * 1024, maxVideoSeconds: 10, fps: [8, 12, 16, 24, 30],
  videoSizes: ["1280x704", "704x1280", "832x480", "480x832"]
});
export { LIMITS as ENGINE_LIMITS };

// File type by magic bytes, never by declared MIME or extension.
export function sniffMime(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const at = (i, ...v) => v.every((x, k) => b[i + k] === x);
  if (b.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (b.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (b.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (b.length >= 12 && at(4, 0x66, 0x74, 0x79, 0x70)) return "video/mp4";
  return null;
}

/** Validate an uploaded image (data URL). Declared MIME must match the bytes. */
export function validateImageInput(dataUrl) {
  const m = typeof dataUrl === "string" ? /^data:(image\/(png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl) : null;
  if (!m) return { ok: false, error: "file_rejected", detail: "data_url_required" };
  if (m[3].length * 0.75 > LIMITS.maxImageBytes) return { ok: false, error: "file_rejected", detail: "too_large" };
  let bytes;
  try { bytes = Uint8Array.from(atob(m[3]), (c) => c.charCodeAt(0)); } catch { return { ok: false, error: "file_rejected", detail: "invalid_base64" }; }
  const sniffed = sniffMime(bytes);
  if (sniffed !== m[1]) return { ok: false, error: "file_rejected", detail: "mime_mismatch" };
  return { ok: true, mime: sniffed, bytes: bytes.length };
}

const side = (v) => Number.isInteger(v) && v >= LIMITS.minSide && v <= LIMITS.maxSide && v % LIMITS.sideMultiple === 0;
const text = (v, max) => typeof v === "string" && v.trim().length > 0 && v.length <= max;

// Content policy shared by image and video. Adult fiction between adults is allowed
// where the model licence and provider allow it; these refusals are absolute.
// Keyword checks are a first barrier only — not a guarantee (see docs).
const MINOR_TERMS = /\b(child|children|kid|kids|minor|minors|underage|teen|teens|teenager|preteen|schoolgirl|schoolboy|enfant|enfants|mineur|mineure|mineurs|adolescent|adolescente|collégien|collégienne|écolière|écolier)\b/i;
export function contentPolicy(req) {
  const adult = req.adult === true;
  const prompt = `${req.prompt || ""} ${req.negativePrompt || ""}`;
  if (adult && MINOR_TERMS.test(req.prompt || "")) return "content_refused:minor_reference";
  // No adult generation derived from a supplied photo: blocks non-consensual deepfakes of real people.
  if (adult && (req.image || req.mask || req.video)) return "content_refused:adult_from_supplied_media";
  if (adult && req.realPerson === true) return "content_refused:real_person";
  return prompt.length > LIMITS.promptChars + LIMITS.negativeChars ? "invalid_request:prompt_too_long" : null;
}

export function validateImageRequest(req) {
  if (!req || typeof req !== "object") return "invalid_request";
  const op = req.operation || "text-to-image";
  if (!ENGINES.image.operations.includes(op)) return "invalid_request:operation";
  if (!text(req.prompt, LIMITS.promptChars)) return "invalid_request:prompt";
  if (req.negativePrompt !== undefined && (typeof req.negativePrompt !== "string" || req.negativePrompt.length > LIMITS.negativeChars)) return "invalid_request:negative_prompt";
  if (req.width !== undefined && !side(req.width)) return "invalid_request:width";
  if (req.height !== undefined && !side(req.height)) return "invalid_request:height";
  if (req.seed !== undefined && !(Number.isInteger(req.seed) && req.seed >= 0 && req.seed <= 2 ** 32 - 1)) return "invalid_request:seed";
  if (req.steps !== undefined && !(Number.isInteger(req.steps) && req.steps >= 1 && req.steps <= LIMITS.maxSteps)) return "invalid_request:steps";
  if (req.batch !== undefined && !(Number.isInteger(req.batch) && req.batch >= 1 && req.batch <= LIMITS.maxBatch)) return "invalid_request:batch";
  if (req.model !== undefined && !/^(auto|[a-z0-9][a-z0-9._-]{0,63})$/.test(String(req.model))) return "invalid_request:model";
  if (op !== "text-to-image") {
    const img = validateImageInput(req.image);
    if (!img.ok) return "file_rejected:" + img.detail;
    if ((op === "inpainting" || op === "outpainting") && req.mask !== undefined && !validateImageInput(req.mask).ok) return "file_rejected:mask";
  }
  return contentPolicy(req);
}

export function validateVideoRequest(req) {
  if (!req || typeof req !== "object") return "invalid_request";
  const op = req.operation || "text-to-video";
  if (!ENGINES.video.operations.includes(op)) return "invalid_request:operation";
  if (!text(req.prompt, LIMITS.promptChars)) return "invalid_request:prompt";
  if (req.size !== undefined && !LIMITS.videoSizes.includes(req.size)) return "invalid_request:size";
  if (req.fps !== undefined && !LIMITS.fps.includes(req.fps)) return "invalid_request:fps";
  if (req.seconds !== undefined && !(Number.isFinite(req.seconds) && req.seconds > 0 && req.seconds <= LIMITS.maxVideoSeconds)) return "invalid_request:seconds";
  if (req.seed !== undefined && !(Number.isInteger(req.seed) && req.seed >= 0)) return "invalid_request:seed";
  if (op === "image-to-video") { const img = validateImageInput(req.image); if (!img.ok) return "file_rejected:" + img.detail; }
  if (op === "image-to-video" && req.lastFrame !== undefined && !validateImageInput(req.lastFrame).ok) return "file_rejected:last_frame";
  if (op === "video-to-video") return "adapter_not_implemented";
  return contentPolicy(req);
}

// ── Jobs ──────────────────────────────────────────────────────────────────────
/** KV-backed job store, scoped per owner. Results are file descriptors, never inline media. */
export function jobStore(kv, owner) {
  if (!kv) return null;
  const key = (id) => `job:${owner}:${id}`;
  const valid = (id) => /^[0-9a-f-]{36}$/.test(id);
  return {
    async create(engine, request, { simulated = false } = {}) {
      const job = { id: crypto.randomUUID(), engine, state: "queued", progress: 0, simulated, createdAt: Date.now(), updatedAt: Date.now(), request: { operation: request.operation || null, model: request.model || null }, result: null, error: null, history: [{ state: "queued", at: Date.now() }] };
      await kv.put(key(job.id), JSON.stringify(job), { expirationTtl: 7 * 86400, metadata: { engine, state: job.state } });
      return job;
    },
    async get(id) { return valid(id) ? kv.get(key(id), "json") : null; },
    async transition(id, state, patch = {}) {
      const job = await this.get(id);
      if (!job) return { ok: false, error: "job_not_found" };
      if (!TRANSITIONS[job.state].includes(state)) return { ok: false, error: "invalid_transition", from: job.state, to: state };
      if (patch.progress !== undefined && !(Number.isFinite(patch.progress) && patch.progress >= 0 && patch.progress <= 1)) return { ok: false, error: "invalid_request" };
      if (state === "succeeded" && !(Array.isArray(patch.result?.files) && patch.result.files.length && patch.result.files.every((f) => typeof f.mime === "string" && Number.isInteger(f.bytes) && typeof f.ref === "string"))) return { ok: false, error: "invalid_request", detail: "result_files_required" };
      Object.assign(job, patch, { state, updatedAt: Date.now() });
      if (state === "succeeded") job.progress = 1;
      job.history.push({ state, at: job.updatedAt });
      await kv.put(key(id), JSON.stringify(job), { expirationTtl: 7 * 86400, metadata: { engine: job.engine, state } });
      return { ok: true, job };
    },
    async progress(id, value) {
      const job = await this.get(id);
      if (!job) return { ok: false, error: "job_not_found" };
      if (job.state !== "running") return { ok: false, error: "invalid_transition" };
      if (!(Number.isFinite(value) && value >= 0 && value <= 1)) return { ok: false, error: "invalid_request" };
      job.progress = Math.max(job.progress, value); // progress never goes backwards
      job.updatedAt = Date.now();
      await kv.put(key(id), JSON.stringify(job), { expirationTtl: 7 * 86400, metadata: { engine: job.engine, state: job.state } });
      return { ok: true, job };
    },
    cancel(id) { return this.transition(id, "cancelled", { error: "cancelled" }); }
  };
}

/** Public capability snapshot for GET /api/v1/capabilities. */
export function describeEngines() {
  return Object.entries(ENGINES).map(([id, e]) => ({ id, ...e, limits: id === "llm" ? null : LIMITS }));
}
