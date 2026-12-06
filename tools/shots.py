# takes pictures of a built page: every card through the page's own export, plus contact sheets.
# usage: python tools/shots.py out/demo/index.html out/demo/shots [first last]
import base64, sys, pathlib
from playwright.sync_api import sync_playwright

page_path = pathlib.Path(sys.argv[1]).resolve()
out = pathlib.Path(sys.argv[2]); out.mkdir(parents=True, exist_ok=True)
with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    errors = []
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(page_path.as_uri())
    page.wait_for_function("window.agentWrapped && document.fonts.status === 'loaded'")
    ids = page.evaluate("window.agentWrapped.ids")
    first = int(sys.argv[3]) if len(sys.argv) > 3 else 0
    last = int(sys.argv[4]) if len(sys.argv) > 4 else len(ids) - 1
    urls = []
    for i in range(first, last + 1):
        url = page.evaluate("i => window.agentWrapped.png(i)", i)
        (out / f"{i+1:02d}-{ids[i]}.png").write_bytes(base64.b64decode(url.split(",", 1)[1]))
        urls.append(url)
    # contact sheets, four cards wide
    sheet = browser.new_page(viewport={"width": 1640, "height": 740})
    for n in range(0, len(urls), 4):
        imgs = "".join(f'<img src="{u}" style="width:400px;height:711px;margin:5px">' for u in urls[n:n+4])
        sheet.set_content(f'<body style="margin:0;background:#222;display:flex">{imgs}</body>')
        sheet.screenshot(path=str(out / f"sheet-{first + n + 1:02d}.png"))
    page.wait_for_timeout(2600)
    page.screenshot(path=str(out / "viewer.png"))
    print("cards", len(ids), ids)
    print("errors", errors)
    browser.close()
