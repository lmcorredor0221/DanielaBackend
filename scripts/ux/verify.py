"""Check local report links, interactions, screen sizes, data minimization and archive integrity."""
import hashlib,sys,re
from pathlib import Path
from html.parser import HTMLParser
from urllib.parse import unquote,urlsplit
from playwright.sync_api import sync_playwright
out=Path(sys.argv[1]).resolve()
crash=[]
class Links(HTMLParser):
    def __init__(self,doc):
        super().__init__()
        self.doc=doc
        self.feed(doc.read_text(encoding='utf8'))
    def handle_starttag(self,tag,attrs):
        for attr,link in attrs:
            if attr in ('src','href') and link:
                path=urlsplit(link)
                if path.scheme in ('https','http','mailto'):continue
                dest=(self.doc.parent/unquote(path.path)).resolve()
                if not dest.is_relative_to(out) or not dest.exists():crash.append((self.doc.name,link))
for h in out.rglob('*.html'):Links(h)
print('links',crash[:30],flush=True)
def check(e):crash.append(str(e)[:260])
with sync_playwright() as pw:
    b=pw.chromium.launch()
    p=b.new_page(viewport={'width':1366,'height':820})
    p.on('pageerror',check)
    p.on('requestfailed',lambda r:check('failed '+r.url))
    p.goto((out/'Daniela.html').as_uri(),wait_until='load')
    p.set_default_timeout(5000)
    p.screenshot(path='output/ux/portada.jpg',quality=85)
    assert '477 registros' in p.locator('#count').inner_text()
    p.locator('#next').click()
    assert p.locator('#num').inner_text().startswith('2 /')
    p.locator('#actor').select_option('E3')
    assert '73 registros' in p.locator('#count').inner_text()
    p.locator('#q').fill('E066')
    assert p.locator('tbody tr').count()==1
    p.locator('tbody button').first.click()
    p.locator('#shot img').wait_for()
    assert p.locator('#shot img').evaluate('e=>e.naturalWidth>0')
    p.keyboard.press('Escape')
    assert not p.locator('#modal').is_visible()
    p.locator('[type=reset]').click()
    p.wait_for_timeout(200)
    assert '477 registros' in p.locator('#count').inner_text()
    for link in p.locator('#issues a').evaluate_all('es=>es.map(e=>e.getAttribute("href"))'):
        if not (out/link).exists():crash.append(('issue',link))
    p.add_script_tag(path='node_modules/axe-core/axe.min.js')
    for width in [1366,390,320]:
        p.set_viewport_size({'width':width,'height':820})
        p.evaluate('window.scrollTo(0,0)')
        if width==390:p.screenshot(path='output/ux/portadam.jpg',quality=85)
        failures=p.evaluate("""async()=>{const r=await axe.run();return r.violations.map(v=>[v.id,v.nodes[0].target])}""")
        print(width,p.evaluate('document.documentElement.scrollWidth'),failures[:6],flush=True)
        if failures or p.evaluate('document.documentElement.scrollWidth')>width:crash.append(width)
    b.close()
if '--full' in sys.argv:
    records=(out/'SHA256.txt').read_text(encoding='utf8').splitlines()
    assert len(records)==sum(f.is_file() for f in out.rglob('*'))-1
    for rec in records:
        checksum,name=rec.split('  ',1)
        f=out/name
        assert f.name not in {'runtime.json','runtime-calibration.json','.env'} and f.stat().st_size>0,name
        with f.open('rb') as src:assert hashlib.file_digest(src,'sha256').hexdigest()==checksum,name
        if f.suffix in {'.txt','.json','.jsonl','.csv','.md','.html','.log'}:
            if re.search(r'[0-9a-f]{32}!Az3|Bearer eyJ|(?:sk-proj-|sk-live-)[A-Za-z0-9_-]{20,}',f.read_text(encoding='utf-8-sig',errors='ignore')):crash.append(name)
    print('files',len(records))
print('errors',crash[:50])
assert not crash
