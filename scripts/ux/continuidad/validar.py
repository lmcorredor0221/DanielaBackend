"""Recheck artifact integrity, every case link and the offline explorer."""
from pathlib import Path
import csv
import re
import sys
import json
import hashlib
from playwright.sync_api import sync_playwright

p=Path(sys.argv[1]).resolve()
def rows(name):
    with (p/(name+'.csv')).open(encoding='utf-8-sig',newline='') as stream:
        return list(csv.DictReader(stream,delimiter=';'))

manifest={}
for row in (p/'SHA256.txt').read_text().splitlines():
    code,path=row.split('  ',1)
    f=p/path
    assert f.is_file() and f.resolve().is_relative_to(p)
    assert hashlib.sha256(f.read_bytes()).hexdigest()==code,f
    manifest[path]=code
assert set(manifest)=={x.relative_to(p).as_posix() for x in p.rglob('*') if x.is_file() and x.name!='SHA256.txt'}
data=rows('Verificacion-477')
assert len(data)==477 and len(set(x['id'] for x in data))==331
assert len(rows('Pendientes-127'))==127
assert len({(x['archivo'],x['prueba']) for x in rows('Integracion')})==60
def checklink(href):
    assert (p/href).resolve().is_relative_to(p.parent) and (p/href).is_file(),href
for r in data:
    for k in ['captura','registro','evidenciaInicial']:
        checklink(r[k])
    assert r['despues']=='OK'
for x in re.findall(r'\]\(([^)]*)\)',(p/'Informe.md').read_text(encoding='utf-8')):
    checklink(x)
suspects=[]
for name in manifest:
    path=p/name
    if path.suffix in ['.json','.txt','.md','.html','.csv']:
        content=path.read_text(encoding='utf-8-sig')
        if re.search(r'(?:postgres(?:ql)?://\S+:\S+@|\b[a-f0-9]{32}!Az3|Bearer\s+eyJ|"password"\s*:\s*"[^"]+"|sk-[a-zA-Z0-9_-]{25,})',content,re.I):
            suspects.append(name)
assert not suspects,suspects
faults=[]
with sync_playwright() as pw:
    b=pw.chromium.launch()
    tab=b.new_page()
    tab.on('pageerror',lambda err:faults.append(str(err)))
    tab.goto((p/'Informe.html').as_uri(),wait_until='load')
    assert tab.locator('table').count()==3
    for href in tab.locator('a[href]').evaluate_all("els=>els.map(e=>e.getAttribute('href'))"):
        checklink(href)
    for w in [320,1366]:
        tab.set_viewport_size({'width':w,'height':920})
        assert tab.evaluate('document.documentElement.scrollWidth<=window.innerWidth'),w
    tab.goto((p/'Continuidad.html').as_uri(),wait_until='load')
    tab.set_default_timeout(4000)
    for url in tab.locator('a[href]').evaluate_all("els=>els.map(e=>e.getAttribute('href'))"):
        if url.startswith('#'):
            assert tab.locator(url).count()==1,url
        else:
            checklink(url)
    tab.add_script_tag(path='node_modules/axe-core/axe.min.js')
    for w in [1366,390,320]:
        tab.set_viewport_size({'width':w,'height':920})
        tab.locator('#clear').click()
        tab.evaluate('window.scrollTo(0,0)')
        tab.screenshot(path=f'output/ux2/panel-{w}.jpg',quality=85)
        assert '331 funciones · 477 registros' in tab.locator('#count').inner_text()
        assert tab.evaluate('document.documentElement.scrollWidth<=window.innerWidth'),w
        tab.locator('[data-k=ne]').click()
        assert tab.locator('#count').inner_text().startswith('127 funciones')
        tab.locator('[data-k=block]').click()
        assert tab.locator('#count').inner_text().startswith('11 funciones · 14 registros')
        tab.locator('#clear').click()
        tab.locator('#who').select_option('E3')
        assert '73 registros' in tab.locator('#count').inner_text()
        tab.locator('#q').fill('E054')
        assert tab.locator('.entry').count()==1
        tab.locator('#clear').click()
        tab.locator('#next').click()
        assert 'Página 2' in tab.locator('#count').inner_text()
        tab.locator('#how').select_option('Componente')
        assert '109 funciones' in tab.locator('#count').inner_text()
        tab.locator('#clear').click()
        for d in tab.locator('details').all():
            d.evaluate('el=>el.open=true')
        issues=tab.evaluate("async()=> (await axe.run(document,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']}})).violations.map(x=>[x.id,x.nodes.length,x.nodes[0].target])")
        print('panel',w,issues,flush=True)
        faults+=issues
        for d in tab.locator('details').all():
            d.evaluate('el=>el.open=false')
    b.close()
assert not faults,faults
print('OK',len(manifest),'archivos. Matrices, navegación, filtros, enlaces y huellas comprobados.')
