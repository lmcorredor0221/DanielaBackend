"""Recorder for one isolated participant. Run from the backend root."""
import sys,json,time,datetime as dt,uuid
from pathlib import Path
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright
sys.stdout.reconfigure(encoding="utf-8")
base=Path(__file__).resolve().parents[2]
root=base/'output/ux'
who=sys.argv[1]
assert who in ('D','E1','E2','E3','A','B','C','V','W','Y','K','J','Q','Z','X')
out=root/who
out.mkdir(exist_ok=True)
def save(p,o):
    p.with_suffix('.tmp').write_text(json.dumps(o,ensure_ascii=False),encoding='utf8')
    p.with_suffix('.tmp').replace(p)
if sys.argv[2]!='serve':
    uid=uuid.uuid4().hex
    reply=out/(uid+'.res')
    save(out/(uid+'.cmd'),sys.argv[2:])
    for _ in range(900):
        if reply.exists():
            print(json.loads(reply.read_text(encoding='utf8')))
            reply.unlink()
            break
        time.sleep(.05)
    else:raise TimeoutError('Recorder')
    sys.exit()
def append(name,r):
    with (out/name).open('a',encoding='utf8') as f:f.write(json.dumps(r,ensure_ascii=False)+'\n')
def iso():return dt.datetime.now(dt.timezone.utc).isoformat(timespec='milliseconds')
conf=json.loads((root/('runtime-calibration.json' if who=='Z' else 'runtime.json')).read_text())
account=conf['accounts'][sys.argv[3] if len(sys.argv)>3 else who]
start=conf['url']+'/#/login?tenant='+conf.get('tenant','inst_andina')
controls='button, a[href], input, textarea, select, [contenteditable=true], summary, [role=button], [role=tab], [role=switch], [role=menuitem], [onclick], [tabindex]'
describe="""els=>els.map((e,i)=>[i,e.tagName.toLowerCase(),e.type||'',(e.getAttribute('aria-label')||e.labels?.[0]?.innerText||e.placeholder||e.title||(e.tagName=='SELECT'?e.selectedOptions[0]?.text:e.innerText)||e.alt||'').trim().replace(/\\s+/g,' ').slice(0,110),e.disabled?'disabled':'',e.checked?'✓':'',e==document.activeElement?'FOCUS':''].filter(x=>x!==''))"""
def axe(p,k):
    if not p.evaluate('!!window.axe'):p.add_script_tag(path=str(base/'node_modules/axe-core/axe.min.js'))
    a=p.evaluate("""async()=>{let r=await axe.run({runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa','best-practice']}});return {version:r.testEngine.version, pass:r.passes.map(x=>[x.id,x.tags]),unknown:r.incomplete.map(x=>[x.id,x.tags]),na:r.inapplicable.map(x=>x.id),fail:r.violations.map(x=>({id:x.id,tags:x.tags,impact:x.impact,url:x.helpUrl,nodes:x.nodes.map(n=>[n.target,n.failureSummary])}))}}""")
    save(out/(k+'.axe.json'),a)
    return [x['id'] for x in a['fail']]
def run():
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        c=b.new_context(viewport={'width':1366,'height':820},locale='es-CO',record_video_dir=out,record_video_size={'width':1024,'height':616})
        c.route('**/*',lambda r:r.continue_() if urlparse(r.request.url).hostname=='127.0.0.1' else r.abort())
        p=c.new_page()
        p.set_default_timeout(3100)
        p.on('pageerror',lambda e:append('events.jsonl',dict(at=iso(),error=str(e)[:200])))
        p.on('requestfinished',lambda r:append('net.jsonl',dict(at=iso(),step=n,path=urlparse(r.url).path,method=r.method,status=r.response().status if r.response() else 0,ms=round(r.timing['responseEnd'],1))))
        p.on('dialog',lambda d:(append('events.jsonl',dict(at=iso(),dialog=d.message[:250])),d.accept()))
        save(out/'version.json',dict(browser=b.version,viewport=p.viewport_size,locale='es-CO',started=iso()))
        log=out/'actions.jsonl'
        n=len(log.read_text(encoding='utf8').splitlines()) if log.exists() else 0
        batch=['open']
        cmd=None
        t0=time.time()
        try:
            while time.time()-t0<6600:
                if not batch:
                    cmd=next(out.glob('*.cmd'),None)
                    if not cmd:
                        p.wait_for_timeout(130)
                        continue
                    batch=json.loads(cmd.read_text(encoding='utf8'))
                    cmd.unlink()
                transcript=''
                for item in batch:
                    if item=='end':
                        if cmd:save(cmd.with_suffix('.res'),'Cerrado')
                        return
                    n+=1;k=str(n).zfill(3)
                    r=dict(id=n,at=iso(),op=item,url=p.url.split('?')[0],agent=who)
                    ts=time.monotonic()
                    try:
                        op,*arg=item.split(' ',1)
                        loc=p.locator(controls).filter(visible=True)
                        if op in ('click','fill','select','upload','hover','options','check'):
                            j,*a=arg[0].split(' ',1)
                            j=int(j)
                            el=loc.nth(j)
                            r['target']=loc.evaluate_all(describe)[j]
                            if op=='click':el.click()
                            elif op=='hover':el.hover()
                            elif op=='check':el.check()
                            elif op=='options':transcript+=str(el.locator('option').all_text_contents())+'\n'
                            elif op=='select':el.select_option(label=a[0])
                            elif op=='upload':
                                doc=str(out/Path(a[0]).name)
                                if el.evaluate("e=>e.matches('input[type=file]')"):el.set_input_files(doc)
                                else:
                                    with p.expect_file_chooser() as fc:el.click()
                                    fc.value.set_files(doc)
                            else:
                                value=a[0] if a else ''
                                el.fill({'@centro':conf.get('tenant','inst_andina'),'@clave':account['password'],'@correo':account['email']}.get(value,value))
                        elif op=='open':p.goto(start,wait_until='networkidle',timeout=15000)
                        elif op=='press':p.keyboard.press(arg[0])
                        elif op=='back':p.go_back(timeout=6000)
                        elif op=='reload':p.reload(wait_until='networkidle',timeout=10000)
                        elif op=='size':
                            w,h=map(int,arg[0].split())
                            p.set_viewport_size(dict(width=w,height=h))
                        elif op=='scroll':p.mouse.wheel(0,int(arg[0]))
                        elif op=='axe':transcript+=str(axe(p,k))+'\n'
                        elif op=='wait':p.wait_for_timeout(int(arg[0]))
                        elif op=='aria':(out/(k+'.aria.txt')).write_text(p.locator('body').aria_snapshot(),encoding='utf8')
                        elif op=='offline':c.set_offline(arg[0]=='on')
                        elif op=='xy':p.mouse.click(*map(int,arg[0].split()))
                        elif op!='show':raise ValueError('Comando inválido')
                        r['dispatchMs']=round(1000*(time.monotonic()-ts))
                        p.wait_for_timeout(220)
                        if op in ('click','press','xy','back'):p.wait_for_timeout(350)
                    except Exception as err:
                        r['driverError']=str(err)[:180]
                        transcript+='ERROR '+r['driverError']+'\n'
                    r['end']=iso();r['after']=p.url.split('?')[0]
                    try:
                        rows=loc.evaluate_all(describe)
                        txt=p.locator('body').inner_text(timeout=2000)
                        r['layout']=p.evaluate('()=>[innerWidth,innerHeight,document.documentElement.scrollWidth,document.documentElement.scrollHeight]')
                        state=txt+'\n---\n'+'\n'.join(' '.join(map(str,x)) for x in rows)
                        state=state.replace(account['password'],'***')
                        (out/(k+'.txt')).write_text(state,encoding='utf8')
                        p.screenshot(path=out/(k+'.jpg'),quality=78,timeout=3300)
                    except Exception as err:state='Vista no disponible '+str(err)[:100]
                    append('actions.jsonl',r)
                    if 'driverError' in r:break
                if cmd:save(cmd.with_suffix('.res'),transcript+k+' '+state)
                batch=None
        finally:
            c.close()
            b.close()
run()
