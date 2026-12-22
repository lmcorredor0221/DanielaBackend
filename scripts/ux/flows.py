"""Targeted UI assertions. After free sessions use an active assignment and the assigned E3 tutor."""
import asyncio, json, sys, time
from pathlib import Path
from urllib.parse import urlparse
from playwright.async_api import async_playwright
root=Path('output/ux')
cfg=json.loads((root/'runtime.json').read_text())
a=cfg['accounts']['E3']
async def run(b,lab,candidate):
    out=root/lab
    out.mkdir()
    c=await b.new_context(viewport={'width':1366,'height':820},locale='es-CO',record_video_dir=out)
    async def route(r):
        u=urlparse(r.request.url)
        if u.hostname!='127.0.0.1':return await r.abort()
        if candidate and (u.path.startswith(('/js/','/css/')) or u.path in ('/','/index.html')):
            d=Path('mockup/dist').resolve()
            f=(d/(u.path.lstrip('/') or 'index.html')).resolve()
            if f.is_relative_to(d) and f.is_file():return await r.fulfill(path=str(f))
        await r.continue_()
    await c.route('**/*',route)
    p=await c.new_page()
    p.set_default_timeout(8500)
    report={'events':[],'checks':{},'errors':[]}
    p.on('pageerror',lambda err:report['errors'].append(str(err)[:200]))
    async def click(selector):
        el=p.locator(selector).first
        await el.wait_for()
        report['events'].append([time.time(),p.url.split('#')[-1],(await el.inner_text())[:50]])
        await el.click()
        await p.wait_for_timeout(580)
    async def snap(name):
        await p.wait_for_timeout(450)
        await p.screenshot(path=out/(name+'.jpg'),quality=87)
        txt=await p.locator('body').inner_text()
        (out/(name+'.txt')).write_text(txt,encoding='utf8')
        return txt
    check=report['checks']
    try:
        await p.goto(cfg['url']+'/#/login?tenant=inst_andina',wait_until='networkidle',timeout=25000)
        await click('button:has-text("Usar acceso institucional")')
        await p.get_by_label('Institución',exact=True).fill('inst_andina')
        await p.get_by_role('button',name='Continuar',exact=True).click()
        await p.get_by_label('Correo institucional').fill(a['email'])
        await p.get_by_label('Contraseña',exact=True).fill(a['password'])
        await click('button:has-text("Iniciar sesión")')
        await click('button:has-text("Explorar por mi cuenta")')
        await click('[data-aid="asg_e2e_demo"][data-act=estOpenWs]')
        if await p.get_by_role('button',name='Reanudar',exact=True).is_visible():
            await click('button:has-text("Reanudar")')
        await click('[data-act=sesPause]')
        await p.locator('[data-act=estOpenWs]').first.wait_for()
        home=await snap('pausa')
        check['pausa']='Pausado' in home
        check['sugerencia']='Retomar' in home and 'Analítica en Excel' not in home and 'Ecuaciones' in home
        await click('[data-aid="asg_e2e_demo"][data-act=estOpenWs]')
        await click('button:has-text("Reanudar")')
        await snap('reanudar')
        await click('[data-act=estBack]')
        back=await snap('regreso')
        check['reanudar']='En progreso' in back
        await click('#side [data-go="estudiante/pathway"]')
        route_text=await snap('ruta')
        check['ruta']='Ver mis talleres' in route_text and 'No hay talleres publicados' not in route_text
        if check['ruta']:await click('main a:has-text("Ver mis talleres")')
        else:await click('#side [data-go="estudiante/subjects"]')
        await click('#side [data-go="estudiante/tutor"]')
        await click('button:has-text("Conversar con Daniela")')
        await p.locator('#est-tutor-select').wait_for()
        if not await p.get_by_text('Entiendo que las dos cajas',exact=False).count():
            await p.locator('textarea:visible').last.fill('Entiendo que las dos cajas pesan ocho kilos. ¿Cómo compruebo mi despeje sin que me des la respuesta?')
            await click('button:has-text("Preguntar a Daniela")')
            await p.get_by_text('Fuentes consultadas:',exact=False).first.wait_for()
            await snap('respuesta')
            await p.reload(wait_until='networkidle')
            await p.locator('#est-tutor-select').wait_for()
        chat=await snap('tutor')
        check['tutor']='Apoyo de álgebra' in chat and 'Entiendo que las dos cajas' in chat
        report['inlineSourceOnReturn']='Fuentes consultadas' in chat
        await p.add_script_tag(path='node_modules/axe-core/axe.min.js')
        axe=await p.evaluate("""async()=>{const r=await axe.run({runOnly:{type:'rule',values:['select-name','color-contrast']}}); return {pass:r.passes.map(x=>x.id),fail:r.violations.map(x=>[x.id,x.nodes.map(n=>n.target)]),unknown:r.incomplete.map(x=>x.id)}}""")
        report['tutorAxe']=axe
        check['selectorContraste']=len(axe['pass'])==2 and not axe['fail']
        await click('#top summary')
        await click('[data-act=openTour]')
        await click('button:has-text("Iniciar recorrido interactivo")')
        for i in range(1,5):
            tour=await snap('paso'+str(i))
            if i==3:check['tourValido']='Asignación no encontrada' not in tour and p.url.endswith('/estudiante/tutor')
            end=p.locator('[data-act=tourNext]')
            if i==4:
                rect=await end.bounding_box()
                report['finish']=rect
                check['finalVisible']=0<=rect['y'] and rect['y']+rect['height']<=820
                if not check['finalVisible']:break
            await click('[data-act=tourNext]')
        if candidate:
            await p.set_viewport_size({'width':320,'height':620})
            await click('#top summary')
            await click('[data-act=openTour]')
            await click('button:has-text("Iniciar recorrido interactivo")')
            for i in range(1,5):
                await p.locator('[data-act=tourNext]').scroll_into_view_if_needed()
                await snap('movil'+str(i))
                await click('[data-act=tourNext]')
            check['movil']=not await p.locator('.tour-card').count()
    except Exception as e:
        report['exception']=str(e)[:440]
        await snap('interrupcion')
    finally:
        await c.close()
        (out/'resultado.json').write_text(json.dumps(report,ensure_ascii=False,indent=1),encoding='utf8')
        print(lab,check,report.get('exception'),flush=True)
    if candidate:assert len(check)==9 and all(check.values()) and not report['errors'] and 'exception' not in report
async def main():
    async with async_playwright() as pw:
        b=await pw.chromium.launch()
        for lab in sys.argv[1:] or ['flujoA','flujoB']:await run(b,lab,lab.endswith('B'))
        await b.close()
asyncio.run(main())
