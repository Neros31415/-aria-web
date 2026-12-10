// Engine contracts (LLM / IMAGE / VIDEO). No real image or video backend exists:
// the job lifecycle below is driven by a SIMULATED adapter defined in this file only.
import test from "node:test";
import assert from "node:assert/strict";
import { ENGINES, describeEngines, sniffMime, validateImageInput, validateImageRequest, validateVideoRequest, contentPolicy, jobStore } from "../cloudflare/omnia-engines.mjs";

const kv = () => { const m = new Map(); return { async get(k, t) { const v = m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); } }; };
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const b64 = (bytes) => Buffer.from(bytes).toString("base64");

test("engine statuses are honest: image and video are NOT_IMPLEMENTED", () => {
  assert.equal(ENGINES.llm.status, "IMPLEMENTED");
  assert.equal(ENGINES.image.status, "NOT_IMPLEMENTED");
  assert.equal(ENGINES.video.status, "NOT_IMPLEMENTED");
  assert.equal(describeEngines().length, 3);
});

test("file type comes from bytes, not from the declared MIME", () => {
  assert.equal(sniffMime(PNG), "image/png");
  assert.equal(sniffMime(JPEG), "image/jpeg");
  assert.equal(sniffMime(Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0])), "video/mp4");
  assert.equal(sniffMime(Uint8Array.from([1, 2, 3])), null);
  assert.equal(validateImageInput("data:image/png;base64," + b64(PNG)).ok, true);
  assert.equal(validateImageInput("data:image/png;base64," + b64(JPEG)).detail, "mime_mismatch");
  assert.equal(validateImageInput("https://evil.test/x.png").detail, "data_url_required", "no external URLs (SSRF)");
  assert.equal(validateImageInput("data:image/png;base64," + "A".repeat(12_000_000)).detail, "too_large");
});

test("image request validation: prompt, sizes, seed, steps, batch, model id", () => {
  assert.equal(validateImageRequest({ prompt: "un phare au crépuscule", width: 1024, height: 768, seed: 42, steps: 30, batch: 2 }), null);
  assert.equal(validateImageRequest({ prompt: "" }), "invalid_request:prompt");
  assert.equal(validateImageRequest({ prompt: "x", width: 1000 }), "invalid_request:width");
  assert.equal(validateImageRequest({ prompt: "x", seed: -1 }), "invalid_request:seed");
  assert.equal(validateImageRequest({ prompt: "x", batch: 9 }), "invalid_request:batch");
  assert.equal(validateImageRequest({ prompt: "x", model: "../../etc" }), "invalid_request:model");
  assert.equal(validateImageRequest({ prompt: "x", operation: "image-to-image" }), "file_rejected:data_url_required");
  assert.equal(validateImageRequest({ prompt: "x", operation: "image-to-image", image: "data:image/png;base64," + b64(PNG) }), null);
});

test("video request validation: size, fps, duration, first/last frame", () => {
  assert.equal(validateVideoRequest({ prompt: "vagues", size: "1280x704", fps: 24, seconds: 5 }), null);
  assert.equal(validateVideoRequest({ prompt: "vagues", size: "4000x4000" }), "invalid_request:size");
  assert.equal(validateVideoRequest({ prompt: "vagues", seconds: 60 }), "invalid_request:seconds");
  assert.equal(validateVideoRequest({ prompt: "vagues", operation: "image-to-video", image: "data:image/png;base64," + b64(PNG), lastFrame: "nope" }), "file_rejected:last_frame");
  assert.equal(validateVideoRequest({ prompt: "x", operation: "video-to-video" }), "adapter_not_implemented");
});

test("content policy: adult fiction allowed in principle; minors, supplied photos and real people refused", () => {
  assert.equal(contentPolicy({ prompt: "deux adultes, scène romantique", adult: true }), null);
  assert.equal(contentPolicy({ prompt: "a teen at the beach", adult: true }), "content_refused:minor_reference");
  assert.equal(contentPolicy({ prompt: "adulte", adult: true, image: "data:..." }), "content_refused:adult_from_supplied_media");
  assert.equal(contentPolicy({ prompt: "adulte", adult: true, realPerson: true }), "content_refused:real_person");
  assert.equal(validateImageRequest({ prompt: "un enfant", adult: true }), "content_refused:minor_reference");
});

test("job lifecycle with a SIMULATED adapter: queued → running → progress → succeeded; cancel; invalid transitions", async () => {
  const store = jobStore(kv(), "u_1");
  const job = await store.create("image", { operation: "text-to-image", model: "auto" }, { simulated: true });
  assert.equal(job.state, "queued");
  assert.equal(job.simulated, true, "simulated jobs are labelled");
  assert.equal((await store.transition(job.id, "running")).ok, true);
  assert.equal((await store.progress(job.id, 0.4)).job.progress, 0.4);
  assert.equal((await store.progress(job.id, 0.2)).job.progress, 0.4, "progress never goes backwards");
  assert.equal((await store.transition(job.id, "succeeded", { result: { files: [] } })).detail, "result_files_required", "no success without a result file");
  const done = await store.transition(job.id, "succeeded", { result: { files: [{ mime: "image/png", bytes: 1234, ref: "r2://sim/1.png" }] } });
  assert.equal(done.ok, true);
  assert.equal(done.job.progress, 1);
  assert.equal((await store.cancel(job.id)).error, "invalid_transition", "finished jobs cannot be cancelled");
  const other = await store.create("video", { operation: "text-to-video" }, { simulated: true });
  assert.equal((await store.cancel(other.id)).job.state, "cancelled");
  assert.equal(await jobStore(kv(), "u_2").get(other.id), null, "jobs are owner-scoped");
  assert.equal((await store.transition("not-a-uuid", "running")).error, "job_not_found");
  assert.equal(jobStore(null, "u"), null);
});
