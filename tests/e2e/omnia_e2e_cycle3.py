"""OMNIA cycle 3 end-to-end check: cognitive runs (client tools, confirmation, summary),
media lab, map persistence, GLB export, multi-tile relief, touch gestures.
Mocked brain/OSM/DEM. Usage: python3 tests/e2e/omnia_e2e_cycle3.py (CHROME=..., OUT=/tmp)"""
import json, subprocess, time, os, struct
from playwright.sync_api import sync_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
FIX = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get("OUT", "/tmp")
srv = subprocess.Popen(["python3", "-m", "http.server", "8767", "--bind", "127.0.0.1"], cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
API = "https://aria-brain-staging.quentineros-sevesi.workers.dev"
REG = {"policy": {}, "defaults": {}, "errors": [], "models": [{"id": "qwen3-abl", "name": "Qwen3 abliterated", "modelId": "huihui-ai/Qwen3-8B-abliterated", "classification": "abliterated", "modalities": ["text"], "toolCalling": True, "verification": {"status": "verified", "verifiedAt": "2026-12-09"}, "routable": True, "issues": []},
       {"id": "flux-abl", "name": "Image uncensored", "modelId": "img-uncensored", "classification": "uncensored", "modalities": ["image-generation"], "verification": {"status": "verified", "verifiedAt": "2026-12-09"}, "routable": True, "issues": []}]}
MEDIA = {"media": [{"kind": "image-generation", "mode": "sync", "adapter": "implemented", "models": ["flux-abl"], "available": True},
                   {"kind": "audio-stt", "mode": "sync", "adapter": "implemented", "models": [], "available": False},
                   {"kind": "audio-tts", "mode": "sync", "adapter": "implemented", "models": [], "available": False}]}
PNG1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
def sse(evts): return "".join(f"event: {e}\ndata: {json.dumps(d)}\n\n" for e, d in evts)
lat0, lon0 = 48.8606, 2.3376
els = []; wid = 1
for i in range(-4, 5):
    for j in range(-4, 5):
        la = lat0 + i * 0.0006; lo = lon0 + j * 0.0009
        g = [{"lat": la, "lon": lo}, {"lat": la, "lon": lo + 0.0006}, {"lat": la + 0.0004, "lon": lo + 0.0006}, {"lat": la + 0.0004, "lon": lo}, {"lat": la, "lon": lo}]
        tags = {"building": "yes", "building:levels": str(2 + ((i * 7 + j * 3) % 9))}
        if i == 0 and j == 0: tags = {"building": "yes", "height": "48", "name": "Tour test"}
        els.append({"type": "way", "id": wid, "nodes": [1, 2, 3, 4, 1], "tags": tags, "geometry": g}); wid += 1
errors, posts = [], []
with sync_playwright() as p:
    b = p.chromium.launch(executable_path=os.environ.get("CHROME", "/usr/bin/google-chrome"), args=["--no-sandbox", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"])
    ctx = b.new_context(viewport={"width": 393, "height": 852}, device_scale_factor=3, is_mobile=True, has_touch=True, accept_downloads=True)
    pg = ctx.new_page()
    pg.on("pageerror", lambda e: errors.append("PAGEERROR " + str(e)))
    pg.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    def brain(route):
        u = route.request.url
        body = json.loads(route.request.post_data) if route.request.post_data else None
        if body is not None: posts.append((u.split("/", 3)[-1], body))
        if u.endswith("/health"): return route.fulfill(json={"status": "ok", "configured": True})
        if u.endswith("/models"): return route.fulfill(json=REG)
        if u.endswith("/agents"): return route.fulfill(json={"agents": [], "cognitive": []})
        if u.endswith("/media/capabilities"): return route.fulfill(json=MEDIA)
        if u.endswith("/media/image-generation"): return route.fulfill(json={"id": "m1", "kind": "image-generation", "model": "flux-abl", "latencyMs": 40, "images": ["data:image/png;base64," + PNG1]})
        if u.endswith("/agent/runs"): return route.fulfill(json={"persisted": True, "runs": [{"id": "11111111-2222-3333-4444-555555555555", "agent": "orchestrator", "goal": "Analyse", "status": "done", "updatedAt": 1}]})
        if "/agent/runs/" in u: return route.fulfill(json={"trace": [{"t": 1, "event": "step", "agent": "orchestrator", "n": 1}, {"t": 2, "event": "observation", "name": "map_measure_selection", "ok": True}]})
        H = {"Content-Type": "text/event-stream"}
        if u.endswith("/agent/run"):
            if body["agent"] == "archivist":
                return route.fulfill(status=200, headers=H, body=sse([("run", {"id": "r2", "agent": "archivist", "autonomy": 5, "memory": "active"}), ("step", {"agent": "archivist", "depth": 0, "n": 1}), ("confirm", {"agent": "archivist", "id": "f1", "name": "memory_forget", "args": {"id": "m1"}, "level": 5}), ("suspend", {"kind": "confirm", "calls": [{"id": "f1", "name": "memory_forget", "args": {"id": "m1"}}], "state": "S2", "usage": {}})]))
            return route.fulfill(status=200, headers=H, body=sse([
                ("run", {"id": "r1aaaaaa", "agent": "orchestrator", "autonomy": 3, "memory": "memory_disabled_by_user"}),
                ("summary", {"text": "Résumé : relevé du Louvre en cours.", "replaced": 6, "persisted": False}),
                ("step", {"agent": "orchestrator", "depth": 0, "n": 1}),
                ("tool_call", {"agent": "orchestrator", "depth": 0, "id": "p1", "name": "plan_update", "side": "server"}),
                ("plan", {"agent": "orchestrator", "steps": [{"title": "Sélectionner > 20 m", "status": "doing"}, {"title": "Mesurer", "status": "todo"}]}),
                ("observation", {"name": "plan_update", "ok": True}),
                ("delegate", {"from": "orchestrator", "to": "map-analyst", "depth": 1, "task": "Sélectionne et mesure"}),
                ("step", {"agent": "map-analyst", "depth": 1, "n": 2}),
                ("tool_call", {"agent": "map-analyst", "depth": 1, "id": "c1", "name": "map_select_buildings", "args": {"min_height": 20}, "side": "client"}),
                ("tool_call", {"agent": "map-analyst", "depth": 1, "id": "c2", "name": "map_measure_selection", "args": {}, "side": "client"}),
                ("suspend", {"kind": "client_tools", "calls": [{"id": "c1", "name": "map_select_buildings", "args": {"min_height": 20}}, {"id": "c2", "name": "map_measure_selection", "args": {}}], "state": "S1", "usage": {"steps": 2}})]))
        if u.endswith("/agent/continue"):
            if body["state"] == "S2":
                ok = body["approvals"]["f1"]
                return route.fulfill(status=200, headers=H, body=sse([("resume", {"id": "r2", "usage": {"steps": 1, "toolCalls": 0}}), ("observation", {"name": "memory_forget", "ok": ok}), ("answer", {"agent": "archivist", "text": "Souvenir supprimé." if ok else "Suppression annulée."}), ("done", {"usage": {"steps": 2, "toolCalls": 1, "tokens": 300}})]))
            r = body["results"]
            sel = r["c1"]["data"]["selected"]; cnt = r["c2"]["data"]["buildings"]["count"]
            return route.fulfill(status=200, headers=H, body=sse([("resume", {"id": "r1aaaaaa", "usage": {"steps": 2, "toolCalls": 1}}), ("observation", {"name": "map_select_buildings", "ok": True}), ("observation", {"name": "map_measure_selection", "ok": True}),
                ("delegate_result", {"from": "map-analyst", "to": "orchestrator", "text": f"{sel} bâtiments"}), ("step", {"agent": "orchestrator", "depth": 0, "n": 4}),
                ("answer", {"agent": "orchestrator", "text": f"Vérifié : {sel} bâtiments de plus de 20 m, {cnt} dans la mesure."}), ("done", {"usage": {"steps": 4, "toolCalls": 3, "tokens": 1500}})]))
        return route.fulfill(status=404, json={"error": "unmocked"})
    pg.route(API + "/**", brain)
    pg.route("https://overpass-api.de/**", lambda r: r.fulfill(json={"elements": els}))
    tiles = []
    pg.route("https://s3.amazonaws.com/**", lambda r: (tiles.append(r.request.url), r.fulfill(path=FIX + "/terrain.png", headers={"Access-Control-Allow-Origin": "*", "Content-Type": "image/png"}))[1])
    pg.goto("http://127.0.0.1:8767/omnia/")
    pg.wait_for_selector("#bootEnter:not([hidden])", timeout=8000); pg.click("#bootEnter"); pg.wait_for_timeout(700)
    pg.click(".envnav [data-env=command]"); pg.click("#loadBtn"); pg.wait_for_timeout(500)
    pg.click(".envnav [data-env=assistant]")
    pg.click("#hudLink"); pg.fill("#apiToken", "tkn"); pg.click("#saveConn"); pg.wait_for_timeout(600)
    # seed a conversation long enough to be summarised
    pg.evaluate("""(()=>{const s=__omnia.state; for(let i=0;i<8;i++) s.thread.push({role:i%2?'assistant':'user',text:'échange '+i}); })()""")
    pg.select_option("#agentSelect", "orchestrator"); pg.select_option("#autonomySelect", "3")
    pg.fill("#prompt", "Analyse les bâtiments de plus de 20 m autour du Louvre et vérifie les chiffres"); pg.click("#sendBtn"); pg.wait_for_timeout(1500)
    run_post = [x for x in posts if x[0] == "agent/run"][0][1]
    cont_post = [x for x in posts if x[0] == "agent/continue"][0][1]
    print("1 run request:", {k: run_post[k] for k in ("agent", "autonomy", "memoryConsent")}, "| messages:", len(run_post["messages"]), "| clientId:", bool(run_post.get("clientId")))
    print("  continue results:", json.dumps(cont_post["results"])[:220])
    last = pg.locator(".msg.assistant").last
    print("  answer:", last.locator(".body").inner_text())
    print("  trace:", last.locator(".trace").inner_text().replace("\n", " ¦ ")[:400])
    print("  summary stored:", pg.evaluate("__omnia.state.summary"))
    pg.screenshot(path=OUT + "/c3-1-agent.png")
    # next request sends only post-summary messages + summary
    pg.click(".envnav [data-env=assistant]")
    pg.fill("#prompt", "Merci, et ensuite ?"); pg.click("#sendBtn"); pg.wait_for_timeout(1200)
    run2 = [x for x in posts if x[0] == "agent/run"][1][1]
    print("2 follow-up sends summary:", run2.get("summary"), "| messages:", len(run2["messages"]))
    # confirmation flow
    pg.click(".envnav [data-env=assistant]")
    pg.select_option("#agentSelect", "archivist"); pg.select_option("#autonomySelect", "5")
    pg.fill("#prompt", "Oublie le souvenir m1"); pg.click("#sendBtn"); pg.wait_for_selector(".confirm", timeout=4000)
    print("3 confirm prompt:", pg.inner_text(".confirm").replace("\n", " "))
    pg.screenshot(path=OUT + "/c3-2-confirm.png")
    pg.click(".confirm .yes"); pg.wait_for_timeout(800)
    appr = [x for x in posts if x[0] == "agent/continue"][-1][1]
    print("  approvals sent:", appr.get("approvals"), "| answer:", pg.locator(".msg.assistant .body").last.inner_text())
    # media lab
    pg.click(".envnav [data-env=lab]"); pg.wait_for_timeout(200)
    print("4 media state:", pg.inner_text("#imgState") or "ok", "|", pg.inner_text("#sttState"), "|", "stt disabled", pg.is_disabled("#sttRec"))
    pg.fill("#imgPrompt", "Une ville géométrique monochrome"); pg.click("#imgRun"); pg.wait_for_timeout(500)
    print("  image generated:", pg.locator("#imgOut img").count(), "|", pg.inner_text("#imgState"))
    # map: runs tab, height edit, persistence across reload
    pg.click(".envnav [data-env=command]"); pg.click("[data-tab=runs]"); pg.wait_for_timeout(400)
    print("5 runs tab:", pg.inner_text("#runsState"), "|", pg.inner_text("#runList").replace("\n", " "))
    pg.locator("#runList li").first.click(); pg.wait_for_timeout(300); print("  trace:", pg.inner_text("#runTrace").replace("\n", " ¦ "))
    pg.evaluate("(()=>{const m=__omnia.map; const f=m.features.find(x=>x.name==='Tour test'); m.inspected=f.id; m.setHeight(f.id, 150); m.hide(m.features[0].id); m.onChange();})()")
    pg.wait_for_timeout(1800)
    pg.reload(); pg.wait_for_timeout(1500)
    st = pg.evaluate("(()=>{const m=__omnia.map; const f=m.features.find(x=>x.name==='Tour test'); return {n:m.features.length, h:f&&m.heightOf(f), hidden:m.hidden.size}})()")
    print("6 session after reload:", st)
    # touch gestures (CDP) in 2D
    pg.click(".envnav [data-env=command]"); pg.wait_for_timeout(300)
    cdp = ctx.new_cdp_session(pg)
    box = pg.locator("#mapCanvas").bounding_box(); cx, cy = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
    def touch(kind, pts): cdp.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": [{"x": x, "y": y, "id": k} for k, (x, y) in enumerate(pts)]})
    res0 = pg.evaluate("__omnia.map.view.res")
    touch("touchStart", [(cx - 30, cy), (cx + 30, cy)])
    for s in range(1, 11): touch("touchMove", [(cx - 30 - s * 8, cy - s * 2), (cx + 30 + s * 8, cy + s * 2)])
    touch("touchEnd", []); pg.wait_for_timeout(200)
    v = pg.evaluate("({res:__omnia.map.view.res, rot:__omnia.map.view.rot})")
    print("7 pinch 2D: res", round(res0, 3), "->", round(v["res"], 3), "| rotation", round(v["rot"], 3))
    res1 = v["res"]
    for _ in range(2):
        touch("touchStart", [(cx, cy)]); touch("touchEnd", []); pg.wait_for_timeout(60)
    print("  double-tap zoom: res", round(res1, 3), "->", round(pg.evaluate("__omnia.map.view.res"), 3))
    pg.evaluate("(()=>{__omnia.map.inspected=null; __omnia.map.view.rot=0; __omnia.map.view.res=1.6; const [x,y]=__omnia.map.centroid(__omnia.map.features.find(f=>f.name==='Tour test').coords); __omnia.map.view.cx=x; __omnia.map.view.cy=y; __omnia.map.draw();})()")
    pg.wait_for_timeout(200)
    touch("touchStart", [(cx, cy)]); pg.wait_for_timeout(750); touch("touchEnd", []); pg.wait_for_timeout(200)
    print("  long-press inspect:", pg.evaluate("(()=>{const m=__omnia.map; const f=m.byId(m.inspected); return f&&f.name})()"))
    # 3D: multi-tile relief, pinch, GLB
    pg.click("#viewBtn"); pg.wait_for_timeout(1800)
    t = pg.evaluate("(()=>{const t=__omnia.map3d.terrain; return t&&{tiles:t.tiles, of:t.of, n:t.n}})()")
    print("8 relief:", t, "| tile requests:", len(set(tiles)))
    d0 = pg.evaluate("__omnia.map3d.cam.dist"); b0 = pg.evaluate("__omnia.map3d.cam.bearing")
    box3 = pg.locator("#map3d").bounding_box(); cx3, cy3 = box3["x"] + box3["width"] / 2, box3["y"] + box3["height"] / 2
    touch("touchStart", [(cx3 - 80, cy3), (cx3 + 80, cy3)])
    for s in range(1, 11): touch("touchMove", [(cx3 - 80 + s * 5, cy3 + s * 3), (cx3 + 80 - s * 5, cy3 - s * 3)])
    touch("touchEnd", []); pg.wait_for_timeout(200)
    print("  pinch 3D: dist", round(d0), "->", round(pg.evaluate("__omnia.map3d.cam.dist")), "| bearing", round(b0, 1), "->", round(pg.evaluate("__omnia.map3d.cam.bearing"), 1))
    pg.screenshot(path=OUT + "/c3-3-relief.png")
    with pg.expect_download() as dl: pg.click("#glbBtn")
    data = open(dl.value.path(), "rb").read()
    magic, ver, length = struct.unpack("<III", data[:12]); jlen = struct.unpack("<I", data[12:16])[0]
    gl = json.loads(data[20:20 + jlen])
    print("9 GLB:", hex(magic), "v", ver, "len ok", length == len(data), "| nodes", len(gl["nodes"]), "| first", gl["nodes"][0]["name"], gl["nodes"][0]["extras"])
    tour = [n for n in gl["nodes"] if n["name"] == "Tour test"]
    print("  Tour test height in GLB:", tour[0]["extras"]["height_m"] if tour else None)
    b.close()
srv.terminate()
print("console errors:", [e for e in errors if "net::" not in e and "Failed to fetch" not in e][:6])
