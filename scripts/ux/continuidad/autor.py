"""Pruebas focales del creador en las fuentes locales. Ninguna petición sale de Playwright."""
import argparse, csv, hashlib, json, mimetypes, sys, time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
WEB = ROOT/'mockup'
OUT = ROOT/'output/ux2/autor'
URL = 'http://127.0.0.1:47851/'
FIELDS = 'id agente tipo estado objetivo observado evidencia'.split()

def serve(route):
    req = route.request
    if req.url==URL+'js/role-manifest.json':
        return route.fulfill(path=WEB/'js/role-manifest.json',content_type='application/json')
    if req.url.startswith(URL):
        path = urlsplit(req.url).path.lstrip('/') or 'index.html'
        src = (WEB/path).resolve()
        if src.is_relative_to(WEB) and src.is_file() and src.suffix in {'.html','.css','.js','.png','.svg','.woff','.woff2'}:
            return route.fulfill(path=src, content_type={'js':'text/javascript','css':'text/css'}.get(src.suffix[1:],mimetypes.guess_type(str(src))[0] or 'application/octet-stream'))
        return route.fulfill(status=401, json={'message':'Sesión sintética'})
    return route.abort()

def digest(src):
    return hashlib.sha256(src.read_bytes()).hexdigest()

def persist(fn, data):
    fn.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding='utf-8')

def main():
    args=argparse.ArgumentParser()
    args.add_argument('casos',type=int,nargs='*')
    args.add_argument('--probe',metavar='JS',help='Acciones de reconocimiento en un contexto descartable')
    args.add_argument('--tag',default='')
    a=args.parse_args()
    run=datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%f')+a.tag
    dest=OUT/run
    dest.mkdir(parents=True)
    errors=[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True)
        page=browser.new_page(viewport={'width':1440,'height':920},locale='es-CO',service_workers='block')
        page.route('**/*',serve)
        page.on('pageerror',lambda e:errors.append(str(e.stack or e)))
        page.on('console',lambda msg:errors.append(msg.text) if msg.type=='error' and 'Failed to load resource' not in msg.text else None)
        page.goto(URL,wait_until='networkidle')
        page.evaluate('async()=>await App.loadRoleViews("docente")')
        for js in sorted(HERE.glob("autor*.js")):
            page.evaluate(js.read_text(encoding="utf-8"))
        page.evaluate('async()=>{await X.reset();await X.wait(100);await X.reset()}')
        print(dest,flush=True)
        if a.probe:
            try:
                print(json.dumps(page.evaluate("async()=>{"+a.probe+"}"),ensure_ascii=False))
            finally:
                print(errors[:3])
                page.screenshot(path=dest/'probe.jpg',quality=72)
            browser.close()
            return
        numbers=sorted(map(int,page.evaluate('Object.keys(X.cases)')))
        selected=a.casos or numbers
        rows=[]
        manifest={'archivos':{p.relative_to(ROOT).as_posix():digest(p) for p in [WEB/'js/views/docente/creator.js',*sorted(HERE.glob('autor*'))] if p.is_file()},'navegador':browser.version,'seleccion':selected,'inicio':run}
        persist(dest/'manifest.json',manifest)
        for n in selected:
            if n not in numbers:
                raise SystemExit('Caso desconocido '+str(n))
            cid='D'+str(n)
            errors.clear()
            started=time.monotonic()
            page.evaluate('id=>{const q=X.running={}; X.run(id).then(report=>q.report=report)}',n)
            shots=[]
            while True:
                page.wait_for_function('()=>Boolean(X.running.report||X.running.frame)')
                frame=page.evaluate('X.running.frame')
                if not frame: break
                shots.append(f'{cid}-{frame}.jpg')
                page.screenshot(path=dest/shots[-1],quality=82,animations='disabled')
                page.evaluate('()=>{delete X.running.frame; X.running.next()}')
            report=page.evaluate('X.running.report')
            report['capturas_intermedias']=shots
            report['errores']=errors[:8]
            if errors: report['estado']='Bloqueo'
            report['ms']=round(1000*(time.monotonic()-started))
            report['captura']=cid+'.jpg'
            page.screenshot(path=dest/report['captura'],quality=72,animations='disabled')
            persist(dest/(cid+'.json'),report)
            row={'id':cid,'agente':'D','tipo':report['tipo'],'estado':report['estado'],'objetivo':report['objetivo'],'observado':report['observado'][:350],'evidencia':f'autor/{run}/{cid}.json'}
            rows.append(row)
            print(cid,row['estado'],row['observado'] if row['estado']!='OK' else '',str(errors[:1])[:190] if errors else '',flush=True)
        browser.close()
        for target in [dest/'casos.csv']+([OUT/'casos.csv'] if selected==list(range(145,259)) else []):
            with target.open('w',encoding='utf-8-sig',newline='') as f:
                writer=csv.DictWriter(f,FIELDS,delimiter=';')
                writer.writeheader()
                writer.writerows(rows)
        return int(any(r['estado']!='OK' for r in rows))

if __name__=='__main__':
    sys.exit(main())
