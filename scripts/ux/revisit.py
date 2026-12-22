"""Blind repeated goal, isolated contexts. No prior transcript, no code or tool access for the participant."""
import asyncio, json, sys, re, time, shutil
from pathlib import Path
from urllib.parse import urlparse
from playwright.async_api import async_playwright
base=Path.cwd()
root=base/'output/ux'
conf=json.loads((root/'runtime.json').read_text())
people={'D':'Docente de álgebra. Debes averiguar quién necesita apoyo y explicar si puedes decidirlo. Consulta el trabajo de tu grupo.',
        'E1':'Estudiante con alta autonomía, desempeño y destreza tecnológica.',
        'E2':'Estudiante con autonomía, desempeño y destreza tecnológica intermedios.',
        'E3':'Estudiante que tiene dificultades en álgebra, poca destreza tecnológica y baja autonomía.'}
def dump(f,obj):f.write_text(json.dumps(obj,ensure_ascii=False,indent=1),encoding='utf8')
async def agent(out,txt):
    proc=await asyncio.create_subprocess_exec(shutil.which('codex.exe') or shutil.which('codex'),'exec','--ephemeral','--no-subagents','--sandbox','read-only','--skip-git-repo-check','-',cwd=out,stdin=-1,stdout=-1,stderr=-1)
    res,err=await asyncio.wait_for(proc.communicate(txt.encode('utf8')),timeout=180)
    if proc.returncode:raise RuntimeError(err.decode('utf8',errors='ignore')[-260:])
    s=res.decode('utf8')
    return json.loads(s[s.index('{'):s.rindex('}')+1])
async def one(b,who,variant):
    out=root/variant/who
    out.mkdir(parents=True)
    ctx=await b.new_context(viewport={'width':1366,'height':820},locale='es-CO',record_video_dir=out,record_video_size={'width':880,'height':528})
    async def local(route):
        u=urlparse(route.request.url)
        if u.hostname!='127.0.0.1':return await route.abort()
        if variant.endswith('B') and (u.path in ('/','/index.html') or u.path.startswith(('/js/','/css/'))):
            d=(base/'mockup/dist').resolve()
            f=(d/(u.path.lstrip('/') or 'index.html')).resolve()
            if f.is_relative_to(d) and f.is_file():return await route.fulfill(path=str(f))
        await route.continue_()
    await ctx.route('**/*',local)
    p=await ctx.new_page()
    p.set_default_timeout(8000)
    a=conf['accounts'][who]
    diary=[]
    brief='Eres una persona simulada que usa Daniela por primera vez. '+people[who]
    if who!='D':brief+=' Necesitas ver tu ruta de aprendizaje y saber si hay talleres disponibles para ti. Intenta verificar ambas cosas y explica qué harías ahora.'
    brief+=''' Actúa solo sobre el texto visible y los controles numerados que recibes. Sin herramientas, archivos ni delegación. Devuelve solo JSON {"elegir":N,"observacion":"Hecho observado y valoración breve","carga":1}. Elige el número de UN control que pulsarás con el navegador real o -1 para detenerte al cumplir el objetivo o si no puedes seguir. Carga de la interfaz de 1 (fácil) a 5 (bloqueo). Evita cambios en los datos y salir de la cuenta. Dispones de hasta cuatro clics.'''
    (out/'objetivo.txt').write_text(brief,encoding='utf8')
    try:
        await p.goto(conf['url']+'/#/login?tenant=inst_andina',wait_until='networkidle',timeout=30000)
        await p.get_by_role('button',name='Usar acceso institucional').click()
        await p.get_by_label('Institución',exact=True).fill('inst_andina')
        await p.get_by_role('button',name='Continuar',exact=True).click()
        await p.get_by_label('Correo institucional').fill(a['email'])
        await p.get_by_label('Contraseña',exact=True).fill(a['password'])
        await p.get_by_role('button',name='Iniciar sesión',exact=True).click()
        await p.get_by_role('button',name='Explorar por mi cuenta').click(timeout=20000)
        for i in range(5):
            await p.wait_for_timeout(1100)
            await p.screenshot(path=out/f'{i}.jpg',quality=80)
            els=p.locator('a[data-go], button, summary, a[href]').filter(visible=True)
            info=await els.evaluate_all("""els=>els.map((e,i)=>[i,(e.getAttribute('aria-label')||e.innerText||e.title||'').trim().slice(0,90)]).filter(x=>x[1])""")
            screen=(await p.locator('body').inner_text())[:5500]+'\nControles '+json.dumps(info,ensure_ascii=False)
            (out/f'{i}.txt').write_text(screen,encoding='utf8')
            label=time.time()
            choice=await agent(out,brief+'\nDiario '+json.dumps(diary,ensure_ascii=False)+'\nPantalla '+screen+('\nÚltima valoración, indica -1.' if i==4 else ''))
            j=int(choice['elegir'])
            item=dict(pantalla=i,inicio=label,fin=time.time(),ruta=p.url.split('#')[-1],observacion=choice['observacion'],carga=choice.get('carga'),elegir=j)
            diary.append(item)
            if j>=0 and i<4:
                name=dict(info)[j]
                if re.search('salir|publicar|eliminar|guardar|enviar|iniciar taller|borrar|aprobar|archivar',name,re.I):raise ValueError('Acción fuera del objetivo de lectura')
                item['control']=name
                el=els.nth(j)
                assert await el.evaluate("""e=>(e.getAttribute('aria-label')||e.innerText||e.title||'').trim().slice(0,90)""")==name
                await el.click()
            dump(out/'diario.json',diary)
            if j<0:break
    except Exception as err:
        dump(out/'incidente.json',str(err)[:260])
        print(variant,who,str(err)[:150],flush=True)
    finally:
        await ctx.close()
        print(variant,who,len(diary),flush=True)
async def main():
    async with async_playwright() as pw:
        b=await pw.chromium.launch()
        for v in (sys.argv[1:] or ['replicaA','replicaB']):
            await asyncio.gather(*(one(b,a,v) for a in people))
        await b.close()
asyncio.run(main())
