"""OMNIA end-to-end check (iPhone viewport, mocked brain/OSM/DEM). Requires playwright + Chrome.
Usage: python3 tests/e2e/omnia_e2e.py  (CHROME=/path/to/chrome, OUT=/tmp)"""
import json, subprocess, time, math, os
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
FIX = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get("OUT", "/tmp")
from playwright.sync_api import sync_playwright
srv = subprocess.Popen(["python3","-m","http.server","8766","--bind","127.0.0.1"], cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
API="https://aria-brain-staging.quentineros-sevesi.workers.dev"
REG={"policy":{"silentFallback":False},"defaults":{},"errors":[],"models":[
 {"id":"qwen3-abl","name":"Qwen3 abliterated","modelId":"huihui-ai/Qwen3-8B-abliterated","provider":"test","classification":"abliterated","modalities":["text"],"toolCalling":True,"contextWindow":32768,"verification":{"status":"verified","verifiedAt":"2026-12-09"},"routable":True,"issues":[]},
 {"id":"vl-abl","name":"Qwen2.5-VL abliterated","modelId":"huihui-ai/Qwen2.5-VL-7B-abliterated","provider":"test","classification":"abliterated","modalities":["text","vision"],"toolCalling":False,"contextWindow":32768,"verification":{"status":"verified","verifiedAt":"2026-12-09"},"routable":True,"issues":[]}]}
AGENTS={"agents":[{"id":"map-analyst","label":"Analyste cartographique","available":True,"models":["qwen3-abl"]},{"id":"vision","label":"Vision","available":True,"models":["vl-abl"]}]}
def sse(events): return "".join(f"event: {e}\ndata: {json.dumps(d)}\n\n" for e,d in events)
lat0,lon0=48.8606,2.3376
els=[];wid=1
for i in range(-4,5):
  for j in range(-4,5):
    la=lat0+i*0.0006; lo=lon0+j*0.0009
    g=[{"lat":la,"lon":lo},{"lat":la,"lon":lo+0.0006},{"lat":la+0.0004,"lon":lo+0.0006},{"lat":la+0.0004,"lon":lo},{"lat":la,"lon":lo}]
    tags={"building":"yes","building:levels":str(2+((i*7+j*3)%9))} if (i+j)%3 else {"building":"yes"}
    if i==0 and j==0: tags={"building":"yes","height":"48","name":"Tour test"}
    els.append({"type":"way","id":wid,"nodes":[1,2,3,4,1],"tags":tags,"geometry":g}); wid+=1
els.append({"type":"way","id":999,"nodes":[1,2],"tags":{"highway":"primary"},"geometry":[{"lat":lat0-0.003,"lon":lon0-0.004},{"lat":lat0+0.003,"lon":lon0+0.004}]})
errors=[]; chat_bodies=[]; chat_headers=[]
with sync_playwright() as p:
  b=p.chromium.launch(executable_path=os.environ.get("CHROME", "/usr/bin/google-chrome"), args=["--no-sandbox","--use-angle=swiftshader","--enable-unsafe-swiftshader"])
  ctx=b.new_context(viewport={"width":393,"height":852}, device_scale_factor=3, is_mobile=True, has_touch=True, accept_downloads=True)
  pg=ctx.new_page()
  pg.on("pageerror", lambda e: errors.append("PAGEERROR "+str(e)))
  pg.on("console", lambda m: errors.append(m.text) if m.type=="error" else None)
  def brain(route):
    u=route.request.url
    if u.endswith("/health"): return route.fulfill(json={"status":"ok","configured":True,"model":"qwen3-abl"})
    if u.endswith("/models"): return route.fulfill(json=REG)
    if u.endswith("/agents"): return route.fulfill(json=AGENTS)
    if u.endswith("/chat"):
      body=json.loads(route.request.post_data); chat_bodies.append(body); chat_headers.append(route.request.headers)
      assert body.get("stream") is True
      last=body["messages"][-1]["content"]
      if isinstance(last,list):
        return route.fulfill(status=200, headers={"Content-Type":"text/event-stream"}, body=sse([("route",{"model":{"id":"vl-abl","name":"Qwen2.5-VL abliterated","modality":"vision","toolCalling":False},"reasons":[],"dropped":0}),("delta",{"text":"Une image unie "}),("delta",{"text":"bleu-gris."}),("done",{"usage":{"input":900,"output":6}})]))
      return route.fulfill(status=200, headers={"Content-Type":"text/event-stream"}, body=sse([
        ("route",{"model":{"id":"qwen3-abl","name":"Qwen3 abliterated","modality":"text","toolCalling":True},"reasons":[],"dropped":0}),
        ("delta",{"text":"Je crée la tâche "}),("delta",{"text":"et je sélectionne les bâtiments."}),
        ("tool",{"id":"c1","name":"task_create","side":"client","args":{"title":"Relevé du quartier","due":"2026-12-12"}}),
        ("tool",{"id":"c2","name":"map_select_buildings","side":"client","args":{"min_height":20}}),
        ("tool",{"id":"c3","name":"run_shell","rejected":"unknown_tool"}),
        ("done",{"usage":{"input":120,"output":14}})]))
  pg.route(API+"/**", brain)
  pg.route("https://overpass-api.de/**", lambda r: r.fulfill(json={"elements":els}))
  pg.route("https://nominatim.openstreetmap.org/**", lambda r: r.fulfill(json=[{"lat":str(lat0),"lon":str(lon0),"display_name":"Louvre, Paris"}]))
  pg.route("https://s3.amazonaws.com/**", lambda r: r.fulfill(path=FIX + "/terrain.png", headers={"Access-Control-Allow-Origin":"*","Content-Type":"image/png"}))
  pg.goto("http://127.0.0.1:8766/omnia/")
  pg.wait_for_selector("#bootEnter:not([hidden])", timeout=8000)
  print("1 boot:", pg.inner_text("#bootLog").replace("\n"," | "))
  pg.click("#bootEnter"); pg.wait_for_timeout(700)
  # map loads geometry before chat so the tool can act on it
  pg.click(".envnav [data-env=command]"); pg.wait_for_timeout(300); pg.click("#loadBtn"); pg.wait_for_timeout(500)
  pg.click(".envnav [data-env=assistant]")
  pg.click("#hudLink"); pg.fill("#apiToken","tkn"); pg.click("#saveConn"); pg.wait_for_timeout(700)
  assert "tkn" not in json.dumps(pg.evaluate("Object.assign({},localStorage)")), "token persisted!"
  pg.fill("#prompt","Prépare un relevé et sélectionne les bâtiments de plus de 20 m"); pg.click("#sendBtn"); pg.wait_for_timeout(900)
  last=pg.locator(".msg.assistant").last.inner_text().replace("\n"," | ")
  print("2 stream+tools:", last)
  print("   tasks:", pg.evaluate("__omnia.state.tasks.map(t=>t.title+' '+t.due)"), "| selected:", pg.evaluate("__omnia.map.selectedIds.size"))
  print("   appState sent:", json.dumps(chat_bodies[-1]["appState"]))
  pg.screenshot(path=OUT + "/c2-1-assistant.png")
  # image attachment
  pg.click(".envnav [data-env=assistant]")
  pg.set_input_files("#fileInput",FIX + "/photo.png"); pg.wait_for_timeout(300)
  pg.fill("#prompt","Que vois-tu ?"); pg.click("#sendBtn"); pg.wait_for_timeout(800)
  lm=chat_bodies[-1]["messages"][-1]["content"]
  print("3 image msg parts:", [x["type"] for x in lm], "| header:", chat_headers[-1].get("x-omnia-attachments"), "| reply:", pg.locator(".msg.assistant .body").last.inner_text())
  print("   thread persisted without image data:", "data:image" not in pg.evaluate("localStorage.getItem('omnia.thread.v1')"))
  # local command
  pg.fill("#prompt","sélectionne les bâtiments de plus de 30 m"); pg.click("#sendBtn"); pg.wait_for_timeout(300)
  print("4 local cmd:", pg.locator(".msg.assistant .body").last.inner_text())
  # lab vision
  pg.click(".envnav [data-env=lab]"); pg.wait_for_timeout(200)
  pg.set_input_files("#visionFile",FIX + "/photo.png"); pg.wait_for_timeout(300)
  pg.click("#visionRun"); pg.wait_for_timeout(600)
  print("5 lab vision:", pg.inner_text("#visionOut"), "|", pg.inner_text("#visionState"), "| agents:", pg.inner_text("#agentList").replace("\n"," · "))
  pg.screenshot(path=OUT + "/c2-2-lab.png")
  # command center 3D
  pg.click(".envnav [data-env=command]"); pg.wait_for_timeout(300)
  pg.click("#viewBtn"); pg.wait_for_timeout(1500)
  st=pg.evaluate("(()=>{const m=__omnia.map3d;return {stats:m.stats,terrain:m.terrain&&[Math.round(m.terrain.min),Math.round(m.terrain.max)],dist:Math.round(m.cam.dist)}})()")
  print("6 3D:", st)
  pg.screenshot(path=OUT + "/c2-3-3d.png")
  # pick the center building (Tour test at view centre-ish): find screen pos by projecting centroid
  picked=None
  box=pg.locator("#map3d").bounding_box()
  for dx,dy in [(0,0),(10,-20),(0,-40),(20,-30),(-20,-30),(15,-10),(0,-60)]:
    pg.mouse.click(box["x"]+box["width"]/2+dx, box["y"]+box["height"]/2+dy); pg.wait_for_timeout(150)
    picked=pg.evaluate("__omnia.map.inspected")
    if picked: break
  print("7 pick:", picked, "| inspector:", pg.inner_text("#bPanel").replace("\n"," ")[:140] if picked else "none")
  if picked:
    v0=pg.inner_text("#bVol")
    pg.evaluate("(()=>{const s=document.getElementById('bHeight');s.value=120;s.dispatchEvent(new Event('input'))})()"); pg.wait_for_timeout(300)
    print("   height edit:", pg.inner_text("#bH"), pg.inner_text("#bSrc"), "| volume", v0, "->", pg.inner_text("#bVol"))
    pg.click("#bIsolate"); pg.wait_for_timeout(500)
    print("   isolated 3D buildings:", pg.evaluate("__omnia.map3d.stats.buildings"))
    pg.screenshot(path=OUT + "/c2-4-isolated.png")
    with pg.expect_download() as d: pg.click("#bExport")
    gj=json.load(open(d.value.path())); print("   building export:", gj["features"][0]["properties"])
    pg.click("#bShowAll"); pg.click("#clearSelBtn"); pg.wait_for_timeout(200)
  # 2D lasso + isolate -> 3D clipped
  pg.click("#viewBtn"); pg.wait_for_timeout(300)
  pg.click("[data-tool=lasso]")
  b2=pg.locator("#mapCanvas").bounding_box(); cx,cy=b2["x"]+b2["width"]/2,b2["y"]+b2["height"]/2
  pg.mouse.move(cx+90,cy); pg.mouse.down()
  for k in range(1,41): pg.mouse.move(cx+90*math.cos(k/40*6.283), cy+70*math.sin(k/40*6.283))
  pg.mouse.up(); pg.wait_for_timeout(300)
  pg.click("#isolateBtn"); pg.wait_for_timeout(300)
  print("8 lasso:", pg.inner_text(".readout").replace("\n"," "), "| clipped:", pg.evaluate("__omnia.map.clipped.length"))
  pg.click("#viewBtn"); pg.wait_for_timeout(800)
  print("   3D of cut-out:", pg.evaluate("__omnia.map3d.stats"))
  pg.screenshot(path=OUT + "/c2-5-cutout3d.png")
  # tasks + system tabs
  pg.click("[data-tab=tasks]"); pg.fill("#taskInput","Vérifier les hauteurs"); pg.click("#taskForm .chip"); pg.wait_for_timeout(200)
  pg.locator("#taskList .box").first.click(); pg.wait_for_timeout(200)
  print("9 tasks:", pg.inner_text("#taskList").replace("\n"," · "), "| HUD:", pg.inner_text("#hudTaskV"))
  pg.click("[data-tab=system]"); pg.wait_for_timeout(300)
  print("10 system:", pg.inner_text("#sysList").replace("\n"," ")[:400])
  pg.screenshot(path=OUT + "/c2-6-system.png")
  ctx.set_offline(True); pg.reload(); pg.wait_for_timeout(1500)
  print("11 offline reload:", pg.title(), "| link:", pg.inner_text("#hudLinkV"), "| tasks kept:", pg.inner_text("#hudTaskV"))
  ctx.set_offline(False); b.close()
srv.terminate()
print("console errors:", [e for e in errors if "net::" not in e and "Failed to fetch" not in e][:6])
