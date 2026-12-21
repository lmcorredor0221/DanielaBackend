"""Browser audit. Requires lab.mjs and a fresh output label, e.g. python scripts/ux/audit.py antes."""
import asyncio,json,sys,time,re
from pathlib import Path
from urllib.parse import urlparse
from playwright.async_api import async_playwright
root=Path('output/ux')
conf=json.loads((root/'runtime.json').read_text())
label=sys.argv[1]
assert re.fullmatch('[a-zA-Z0-9_-]+',label)
target=root/label
target.mkdir()
def dump(p,v):p.write_text(json.dumps(v,indent=1,ensure_ascii=False),encoding='utf8')
axeScript="""async()=>{const r=await axe.run({runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa','best-practice']}});return {version:r.testEngine.version,pass:r.passes.map(x=>[x.id,x.tags]),unknown:r.incomplete.map(x=>[x.id,x.tags]),na:r.inapplicable.map(x=>x.id),fail:r.violations.map(x=>({id:x.id,tags:x.tags,impact:x.impact,url:x.helpUrl,nodes:x.nodes.map(n=>[n.target,n.failureSummary])}))}}"""
audit="""()=>{const visible=e=>{let r=e.getBoundingClientRect(); return r.width>0&&r.height>0&&r.right>0&&r.left<innerWidth&&getComputedStyle(e).visibility!='hidden'};
const links=[...document.querySelectorAll('#side a.navl,#bottom a')].filter(visible);
const btns=[...document.querySelectorAll('button.btn')].filter(visible);
return {width:innerWidth,scroll:document.documentElement.scrollWidth,over:[...document.querySelectorAll('main *')].filter(e=>visible(e)&&e.getBoundingClientRect().right>innerWidth+2).slice(0,15).map(e=>[e.tagName,e.className.baseVal||e.className,e.innerText?.slice(0,45)]),nav:links.map(e=>({go:e.dataset.go,tab:e.tabIndex,label:e.innerText,href:e.getAttribute('href'),current:e.getAttribute('aria-current')})),buttons:btns.map(e=>[e.innerText.slice(0,50),getComputedStyle(e).borderRadius,getComputedStyle(e).fontFamily,e.getBoundingClientRect().height,e.className]),headings:[...document.querySelectorAll('h1,h2,h3,h4')].filter(visible).map(e=>[e.tagName,e.innerText]),untabbable:[...document.querySelectorAll('[data-go],[data-act]')].filter(e=>visible(e)&&e.tabIndex<0&&!e.disabled).map(e=>[e.tagName,e.getAttribute('data-act')||e.dataset.go,e.innerText?.slice(0,50)])}}"""
async def one(b,who):
    out=target/who
    out.mkdir()
    c=await b.new_context(viewport={'width':1366,'height':820},locale='es-CO',reduced_motion='reduce',record_video_dir=out,record_video_size={'width':900,'height':540})
    async def local(r):
        u=urlparse(r.request.url)
        if u.hostname=='127.0.0.1':
            if '--candidate' in sys.argv and (u.path.startswith(('/js/','/css/')) or u.path in ('/','/index.html')):
                assets=Path('mockup/dist').resolve()
                file=(assets/(u.path.lstrip('/') or 'index.html')).resolve()
                if file.is_relative_to(assets) and file.is_file():
                    return await r.fulfill(path=str(file))
            await r.continue_()
        else:await r.abort()
    await c.route('**/*',local)
    page=await c.new_page()
    page.set_default_timeout(6500)
    account=conf['accounts'][who]
    rec={'agent':who,'browser':b.version,'start':time.time(),'events':[],'screens':{},'errors':[]}
    page.on('pageerror',lambda err:rec['errors'].append(str(err)[:200]))
    async def snap(name,full=True):
        await page.wait_for_timeout(380)
        v=await page.evaluate(audit)
        v['url']=page.url.split('#')[-1]
        rec['screens'][name]=v
        await page.screenshot(path=out/(name+'.jpg'),quality=80)
        (out/(name+'.txt')).write_text(await page.locator('body').aria_snapshot(),encoding='utf8')
        if full:
            if not await page.evaluate('!!window.axe'):await page.add_script_tag(path='node_modules/axe-core/axe.min.js')
            dump(out/(name+'.axe.json'),await page.evaluate(axeScript))
        dump(out/'audit.json',rec)
    async def keyboard(name):
        chain=[]
        await page.evaluate('document.activeElement.blur()')
        for i in range(32):
            await page.keyboard.press('Tab')
            a=await page.evaluate("""()=>{let e=document.activeElement,r=e.getBoundingClientRect();return [e.tagName,e.innerText.slice(0,40),e.dataset.go||'',e.closest('#side,#bottom')?.id||'',Math.round(r.x),Math.round(r.y),getComputedStyle(e).outline]}""")
            if len(chain)>1 and a[:4]==chain[0][:4]:break
            chain.append(a)
        rec[name]=chain
    async def go(btn,action):
        start=time.monotonic()
        await btn.click()
        await page.wait_for_timeout(400)
        rec['events'].append([action,round(1000*(time.monotonic()-start)),page.url.split('#')[-1]])
    try:
        await page.goto(conf['url']+'/#/login?tenant=inst_andina',wait_until='networkidle',timeout=25000)
        await snap('login')
        await go(page.get_by_role('button',name='Usar acceso institucional'),'institution')
        await page.get_by_label('Institución',exact=True).fill('inst_andina')
        await go(page.get_by_role('button',name='Continuar',exact=True),'continue')
        await page.get_by_label('Correo institucional').fill(account['email'])
        await page.get_by_label('Contraseña',exact=True).fill(account['password'])
        await go(page.get_by_role('button',name='Iniciar sesión',exact=True),'login')
        await page.locator('#app').wait_for(timeout=12000)
        await page.wait_for_timeout(1000)
        close=page.get_by_role('button',name='Explorar por mi cuenta')
        if await close.is_visible():
            await snap('welcome')
            await close.click()
        await page.wait_for_timeout(500)
        await keyboard('desktop')
        await snap('home')
        nav=page.locator('#side a.navl')
        items=await nav.evaluate_all('els=>els.map(e=>e.dataset.go)')
        rec['items']=items
        for goid in items[1:]:
            link=page.locator('#side a.navl[data-go="'+goid+'"]')
            await go(link,goid)
            await snap(goid.split('/')[-1])
        await go(nav.first,'home')
        await page.set_viewport_size({'width':320,'height':720})
        await page.wait_for_timeout(420)
        await keyboard('mobile')
        await snap('narrow')
        await page.set_viewport_size({'width':390,'height':844})
        await go(page.locator('#menubtn'),'menu')
        await snap('menu')
        await page.keyboard.press('Escape')
        await page.wait_for_timeout(300)
        rec['escapeClosed']=not await page.locator('#side.open').count()
        rec['focusRestored']=await page.evaluate("document.activeElement.id==='menubtn'")
        if not rec['escapeClosed']:await page.locator('#scrim').click(position={'x':355,'y':180})
        await page.set_viewport_size({'width':1366,'height':820})
        await page.wait_for_timeout(400)
        await nav.first.evaluate('e=>e.closest("aside").querySelector("button").focus()')
        for _ in range(20):
            await page.keyboard.press('Tab')
            if await nav.nth(1).evaluate('e=>e===document.activeElement'):
                await page.screenshot(path=out/'focus.jpg',quality=85)
                await page.keyboard.press('Enter')
                await page.wait_for_timeout(550)
                break
        rec['enter']=page.url.endswith('#/'+items[1])
        if '--all-keys' in sys.argv:
            rec['byKey']=[]
            for dest in items[1:]+items[:1]:
                link=page.locator('#side a.navl[data-go="'+dest+'"]')
                await page.locator('#side button').first.focus()
                for _ in range(len(items)+3):
                    await page.keyboard.press('Tab')
                    if await link.evaluate('e=>e===document.activeElement'):
                        await page.keyboard.press('Enter')
                        await page.wait_for_timeout(550)
                        rec['byKey'].append([dest,page.url.split('#')[-1],page.url.endswith('#/'+dest)])
                        break
        await go(nav.first,'home')
        if who!='D':
            detail=page.locator('[data-act=estOpenWs]').first
            if await detail.is_visible():
                await go(detail,'workshop')
                await snap('workshop')
                await page.set_viewport_size({'width':320,'height':720})
                await snap('workshop320')
        else:
            await go(page.locator('#side a.navl[data-go="docente/create"]'),'create')
            await page.set_viewport_size({'width':320,'height':720})
            await snap('create320')
        rec['complete']=True
    except Exception as err:
        rec['fatal']=str(err)[:400]
        await page.screenshot(path=out/'fatal.jpg')
    finally:
        rec['end']=time.time()
        dump(out/'audit.json',rec)
        print(who,rec.get('fatal','OK'),len(rec['screens']),rec.get('enter'),flush=True)
        await c.close()
    return rec
async def main():
    async with async_playwright() as pw:
        b=await pw.chromium.launch()
        rows=await asyncio.gather(*(one(b,a) for a in ['D','E1','E2','E3']))
        await b.close()
        assert all(r.get('complete') for r in rows)
        if '--check' in sys.argv:
            for r in rows:
                if '--all-keys' in sys.argv:
                    assert r['focusRestored'] and len(r['byKey'])==len(r['items']) and all(c[2] for c in r['byKey'])
                assert r['escapeClosed'] and not r['errors']
                assert r['enter'] and set(r['items'])<={x[2] for x in r['desktop'] if x[3]=='side'}
                assert not any(x[3]=='side' for x in r['mobile'])
                assert all(x['href']=='#/'+x['go'] for screen in r['screens'].values() for x in screen['nav'])
                for path in (target/r['agent']).glob('*.axe.json'):
                    for issue in json.loads(path.read_text())['fail']:
                        assert issue['id'] not in ['select-name','color-contrast'],(path,issue['id'])
                        assert not (path.name=='menu.axe.json' and issue['id']=='aria-allowed-role')
                assert all(e[2]=='/'+e[0] for e in r['events'] if '/' in e[0])
asyncio.run(main())
