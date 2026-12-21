"""Build analysis tables from immutable evidence plus the human-readable coding decisions."""
from pathlib import Path
from collections import Counter
from statistics import mean
from baseline import root,read,lines,pct,duration,count,kb,a11y
import sys,json,csv,math,re,hashlib,shutil
out=Path(sys.argv[1]).resolve()
assert out.is_dir() and (out/'Inventario.csv').exists()
def table(f):return list(csv.DictReader(f.open(encoding='utf-8-sig'),delimiter=';'))
def write(n,records):
    assert records,n
    with (out/(n+'.csv')).open('w',encoding='utf-8-sig',newline='') as f:
        w=csv.DictWriter(f,fieldnames=list(records[0]),delimiter=';')
        w.writeheader();w.writerows(records)
def data(n):return table(out/(n+'.csv'))
def avg(v):return round(mean(v),2) if v else None
def p95(v):return round(sorted(v)[math.ceil(len(v)*.95)-1],2) if v else None
def readCode(f):return f.read_text(encoding='utf8')
inventory={r['id']:r for r in data('Inventario')}
cut=read(root/'corte.json')['libre']
actors={'D':'D','E1':'E1','E2':'E2','E3':'E3','B':'D','C':'E3','V':'D','W':'E3','Y':'D','K':'E1','J':'E2','Q':'E3','Z':'D','X':'D'}
stage={k:v['corte'] for k,v in cut.items()}
logs={k:lines(root/k/'actions.jsonl') for k in actors}
requests={k:lines(root/k/'net.jsonl') for k in actors}
for k,n in stage.items():
    assert cut[k]['huella']==hashlib.sha256(json.dumps(logs[k][:n],sort_keys=True).encode()).hexdigest()
results=data('CoberturaD')+data('CoberturaE')
# A guided success cannot turn a previous failed attempt into free success.
auto_later={'D052','D060','D064','D075','D076','D204','D242'}
for record in results:
    if record['id']=='E059' and record['agente']=='E3':
        record.update(fase='NE',estado='NE',comprension='ND')
        record['nota']+=' Índice del controlador reasignado. Se excluye del cómputo de errores y descubrimiento.'
for session in ('W','Y','K','J','Q','Z','X'):
    extra=root/session/'cobertura.csv'
    if not extra.exists():continue
    for add in table(extra):
        old=next(r for r in results if (r['id'],r['agente'])==(add['id'],add['agente']))
        if (session=='W' and add['estado']=='Bloqueo') or (session=='K' and add['id']=='E067'):
            add.update(fase='NE',estado='NE',comprension='ND')
        if old['fase']=='NE':
            old.update(add)
        else:
            old['evidencia']+=', '+add['evidencia']
            old['nota']+=' Validación complementaria '+session+'. '+add['nota']
            if (add['estado']=='OK' and old['estado']!='OK') or (old['estado']=='Bloqueo' and add['estado']=='Parcial'):
                if old['fase']=='L':auto_later.add(old['id']+old['agente'])
                old['estado']=add['estado'];old['comprension']=add['comprension']
assert len(results)==477 and len(set((r['id'],r['agente']) for r in results))==477
def refpoints(ref):
    pts=[]
    for a,i,j in re.findall(r'([DBCVWYKJQZX]|E[1-3])/(\d+)(?:[-–](\d+))?',ref):
        for x in range(int(i),int(j or i)+1):
            assert 0<x<=len(logs[a]),(a,x)
            if (a,x) not in pts:pts.append((a,x))
    return pts
def metrics(pts):
    ops=[logs[a][i-1] for a,i in pts]
    times=sum(duration(x['at'],x['end']) for x in ops if count(x))
    ms=[r['ms'] for a in set(a for a,i in pts) for r in requests[a] if (a,r['step']) in pts and r['path'].startswith('/api/') and r['ms']>=0]
    return dict(acciones=sum(count(x) for x in ops),clics=sum(count(x) and x['op'].split()[0] in ['click','xy'] for x in ops),segActivos=round(times,2),apiN=len(ms),p95ms=p95(ms),fallosControlador=sum('driverError' in x for x in ops))
tags={'login':'H19','shell':'H01 H14 H18 H19','guide':'H04 H13 H18','notifs':'H18','sections':'H01 H03 H19','pedagogy':'H02 H18','knowledge':'H02 H18','tutors':'H02 H09','workshops':'H11','weights':'H02 H18','mastery':'H16 H21','review':'H10 H16 H24 H25','gauss':'H02 H16 H24 H26','group':'H02 H16 H21 H24','student':'H16 H24','subjects':'H04 H05 H24','pathway':'H02 H06','tutor':'H02 H03 H09 H23','profile':'H02 H08 H16 H24','create':'H11 H12 H18 H20 H22'}
def issues(r):
    if r['ruta']=='workshop':return 'H16' if r['rol']=='D' else 'H03 H07 H08 H15 H17'
    return tags.get(r['ruta'],'')
rows=[]
for r in results:
    base=inventory[r['id']]
    assert r['agente'].startswith(base['rol'])
    evaluated=r['estado']!='NE'
    points=refpoints(r['evidencia']) if evaluated else []
    assert not evaluated or points,r
    assert all(actors[a]==r['agente'] for a,i in points)
    ok=r['estado']=='OK'
    autonomous=int(ok and r['fase']=='L' and r['id'] not in auto_later and r['id']+r['agente'] not in auto_later)
    rows.append(dict(id=r['id'],agente=r['agente'],rol=base['rol'],ruta=base['ruta'],proceso=base['proceso'],funcion=base['funcion'],fase=r['fase'],estado=r['estado'],comprension=r['comprension'],autonoma=autonomous if evaluated else None,evidencia=r['evidencia'],nota=r['nota'],**(metrics(points) if evaluated else dict.fromkeys(metrics([]))),hallazgosDelProceso=issues(base)))
write('Trazabilidad',rows)
fixtures={
    'login':'Institución con dos vías simuladas, varios contextos, buzón local, invitación válida y vencida. Cerrar y volver a entrar.',
    'shell':'Cuenta con menú completo y destino protegido. Interrumpir, cambiar el tamaño y volver con teclado.',
    'notifs':'Aviso sin leer, otro leído y un destino ya retirado. Recargar cada estado y contrastar contadores.',
    'sections':'Dos secciones sintéticas con vigencias y permisos distintos. Verificar aislamiento al cambiar.',
    'pedagogy':'Programa con dos entidades vinculadas y una prescindible. Habilitar el procesador de importación y controlar una interrupción.',
    'knowledge':'Dos versiones de un material sintético. Preparar indexación, fallo y retirada en la cuenta de prueba.',
    'tutors':'Perfil en borrador y publicado, conversación antigua y destinatario de refuerzo. Comprobar continuidad tras cambiar de versión.',
    'workshops':'Un borrador prescindible y dos versiones publicadas. Distinguir modo servidor de capacidades exclusivas de demostración.',
    'group':'Grupo sobre el umbral con tres preguntas válidas, dos errores y evidencia por concepto y criterio. Crear y cerrar refuerzo en otra sesión.',
    'mastery':'Política delegada con revisión anterior y docente sin delegación como control. Verificar límites y auditoría.',
    'review':'Entrega con valoración por pregunta, intervención pendiente, traza autorizada y crédito reversible. Validar vista posterior del alumno.',
    'subjects':'Más asignaciones que el tamaño de página, una pausada y una nueva durante la consulta. Volver y comparar lista.',
    'tutor':'Dos tutores activos, otro de refuerzo y conversación cerrada en la edición anterior. Comprobar permisos, fuentes y desconexión.',
    'pathway':'Itinerario con nodo bloqueado, disponible y completado. Cumplir un prerrequisito y volver a consultar.',
    'profile':'Plan individual visible con recuperación parcial, completa y revertida. Comparar con la publicación y el expediente.',
    'workshop':'Dos sesiones, una por apartados con gráfico y otra formativa reiniciable. Preparar bloqueo, ayuda agotada y revisión.',
    'create':'Copias sintéticas de borrador manual, asistido e importado con fases, reglas y gráficos. Forzar una interrupción recuperable antes de aprobar.',
}
remaining=[]
for r in rows:
    if r['estado']=='OK':continue
    it=inventory[r['id']]
    remaining.append(dict(agente=r['agente'],funcion=r['id'],estado=r['estado'],motivo=r['nota'],objetivo=it['funcion'],requisito=it['dependencias'],preparacion=fixtures.get(r['ruta'],'Dos estados de ensayo, uno válido y otro límite. Verificar permisos y persistencia.'),validar=it['acciones'],alternativa=it['alternativa'],testCandidato=it['prueba'],evidencia='Captura y resultado esperado y real, acciones, tiempo, cambio de estado y verificación tras recargar.'))
write('Pendientes',remaining)

assert len(inventory)==331
for r in rows:
    assert r['nota'].strip(),r
    assert r['estado'] in ['OK','Parcial','Bloqueo','NE'] and r['comprension'] in ['S','N','ND']
    for a,i in refpoints(r['evidencia']):
        assert (root/a/(str(i).zfill(3)+'.jpg')).exists() and (root/a/(str(i).zfill(3)+'.txt')).exists(),(a,i)

episodes=[]
for item in table(Path(__file__).with_name('episodes.csv')):
    pts=refpoints(item['rango'])
    first,last=pts[0],pts[-1]
    a=first[0]
    episodes.append(dict(**item,etapa='L' if last[1]<=stage.get(a,0) else 'G',**metrics(pts),segPared=duration(logs[a][first[1]-1]['at'],logs[a][last[1]-1]['end'])))
write('Episodios',episodes)
balances=[]
for k in ['Total','D','E1','E2','E3','Estudiantes']:
    pool=[x for x in episodes if k=='Total' or x['agente']==k or (k=='Estudiantes' and x['agente']!='D')]
    def total(key):return sum(int(x[key]) for x in pool)
    balances.append(dict(perfil=k,n=len(pool),logrados=total('logrado'),abandonoPct=pct(len(pool)-total('logrado'),len(pool)),acciones=total('acciones'),evitables=total('evitables'),evitablesPct=pct(total('evitables'),total('acciones')),errores=total('errores'),erroresPorTarea=round(total('errores')/len(pool),2),superados=total('superado'),recuperables=total('recuperable'),recuperacionPct=pct(total('superado'),total('recuperable')),carga=round(total('carga')/len(pool),2),segParedMedia=avg([x['segPared'] for x in pool]),segActivosMedia=avg([x['segActivos'] for x in pool])))
write('Balance',balances)
def summarize(key,values):
    tested=[r for r in values if r['estado']!='NE'];total=len(values);n=len(tested)
    L=sum(r['fase']=='L' for r in tested);passed=sum(r['estado']=='OK' for r in tested)
    clear=Counter(r['comprension'] for r in tested)
    return dict(grupo=key,unidades=total,evaluadas=n,libres=L,ok=passed,parcial=sum(r['estado']=='Parcial' for r in tested),bloqueo=sum(r['estado']=='Bloqueo' for r in tested),NE=total-n,cobertura=pct(n,total),descubrimiento=pct(L,total),exito=pct(passed,n),autonomia=pct(sum(r['autonoma'] for r in tested),n),claridad=pct(clear['S'],clear['S']+clear['N']),juicios=clear['S']+clear['N'],accionesMedia=avg([r['acciones'] for r in tested]),segActivosMedia=avg([r['segActivos'] for r in tested]))
groups={'Total de pares':rows}
for k in ['agente','rol','ruta','proceso']:
    for label in sorted(set(r[k] for r in rows)):groups[k+' · '+label]=[r for r in rows if r[k]==label]
summary=[summarize(k,v) for k,v in groups.items()]
write('Indicadores',summary)
unidades=[]
for key,r in inventory.items():
    hits=[x for x in rows if x['id']==key]
    unidades.append(dict(id=key,rol=r['rol'],funcion=r['funcion'],ruta=r['ruta'],agentes=len(hits),probada=int(any(x['estado']!='NE' for x in hits)),libre=int(any(x['fase']=='L' for x in hits)),lograda=int(any(x['estado']=='OK' for x in hits)),estado=' | '.join(x['agente']+' '+x['estado'] for x in hits),evidencia=' | '.join(x['evidencia'] for x in hits if x['estado']!='NE')))
write('Preservacion',unidades)
def info(a):
    res={}
    for lab in ['antes','cierre']:
        f=root/lab/a;d=read(f/'audit.json');ax=a11y(f,exclusive=True)
        assert d['complete'] and not d['errors']
        if lab=='cierre':assert len(d['byKey'])==len(d['items']) and all(i[2] for i in d['byKey']) and d['focusRestored']
        nav=[x for x in d['events'] if '/' in x[0]]
        normal=[b for s in d['screens'].values() for b in s['buttons']]
        # A repeatable component check, not a global score for visual quality.
        match=[b for b in normal if b[1] in ('8px','9px') and b[2].startswith('Inter,') and b[3]>=24]
        res[lab]=dict(version=lab,agente=a,menu=len(d['items']),tab=len(kb(d)),enter=int(d['enter']),esc=int(d['escapeClosed']),focoOculto=sum(x[3]=='side' and x[4]<0 for x in d['mobile']),destinosRaton=sum(x[2]=='/'+x[0] for x in nav),objetivosRaton=len(nav),botones=len(normal),patron=len(match),consistencia=pct(len(match),len(normal)),**ax)
    return list(res.values())
comparisons=[x for a in cut for x in info(a)]
write('Auditoria',comparisons)
matched=[]
for actor in cut:
    pairs={}
    for label in ['antes','cierre']:
        d=read(root/label/actor/'audit.json')
        buttons={}
        for screen,s in d['screens'].items():
            assert s['scroll']<=s['width']
            counts=Counter()
            for b in s['buttons']:
                key=(screen,b[0],b[4])
                counts[key]+=1
                buttons[(*key,counts[key])]=b
        pairs[label]=buttons
    for key in sorted(set(pairs['antes'])&set(pairs['cierre'])):
        left,right=pairs['antes'][key],pairs['cierre'][key]
        def consistent(b):return int(b[1] in ('8px','9px') and b[2].startswith('Inter,') and b[3]>=24)
        matched.append(dict(agente=actor,vista=key[0],etiqueta=key[1],clase=key[2],instancia=key[3],antes=consistent(left),cierre=consistent(right),radioA=left[1],radioB=right[1],alturaA=left[3],alturaB=right[3]))
write('Botones',matched)
assert len(matched)==317 and sum(i['antes'] for i in matched)==sum(i['cierre'] for i in matched)==310
reps=[]
for v in ['replicaA','replicaB','finalA','finalB']:
    for a in cut:
        f=root/v/a
        if not (f/'diario.json').exists():continue
        d=read(f/'diario.json')
        reps.append(dict(variante=v,agente=a,clics=sum('control' in x for x in d),segPared=round(d[-1]['fin']-d[0]['inicio'],2),cargaMedia=avg([x['carga'] for x in d]),cargaFinal=d[-1]['carga'],ruta=' → '.join(x['ruta'] for x in d),valoracion=d[-1]['observacion']))
write('Repeticion',reps)
def regression(label):
    tests=[]
    for f in sorted(Path('test-results/recovery/ux-'+label).glob('*/*/cases.jsonl')):
        for x in lines(f):
            if x['type']=='case_finished':tests.append(dict(caso=x['caseId'],spec=x['spec'].split('/')[-1],titulo=x['titlePath'][-1],resultado=x['status'],esperado=x['expectedStatus'],ms=x['durationMs'],fecha=x['timestamp'],ejecucion=x['runId']))
    return tests
tests=regression('previo2')+regression('resto')
post=regression('posterior')
if tests:write('Regresion',tests)
if post:write('RegresionPosterior',post)
if (out/'MapaE2E.csv').exists():
    cross=[]
    for r in data('MapaE2E'):
        hits=[x for x in tests if x['spec']==r['spec'] and r['titulo'].casefold() in x['titulo'].casefold()]
        hits2=[x for x in post if x['spec']==r['spec'] and r['titulo'].casefold() in x['titulo'].casefold()]
        cross.append(dict(**r,posterior=', '.join(x['caso']+' '+x['resultado'] for x in hits2),casos=', '.join(x['caso'] for x in hits),saldo='sin coincidencia' if not hits else ', '.join(sorted(set(x['resultado'] for x in hits)))))
    write('CruceTecnico',cross)
    controls={'004':'cierre · acceso institucional','005':'cierre · inicio con clave','012':'cierre · Tab, Enter, clic y destinos','013':'cierre · menú móvil, Escape y foco','017':'cierre · explorar por mi cuenta','023':'cierre · abrir bandeja'}
    checked={'D027':'cierre/D/home · vista inicial','D029':'cierre/D/pedagogy · entrada','D082':'cierre/D/weights · estado','D123':'cierre/D/review · entrada, persiste fallo de datos','E018':'etapaB · recorrido completo y móvil','E027':'etapaB/pausa y finalB · estados','E028':'etapaB · continuar y reanudar','E031':'etapaB/ruta y finalB · vacío y regreso','E035':'etapaB/tutor · selector único, sin alternancia','E042':'etapaB/reanudar · apertura','E060':'etapaB/pausa · pausa y listado','E061':'etapaB/reanudar · reanudar'}
    for r in unidades:
        code=r['id']
        assoc=[t for t in cross if t['funcion']==code]
        r['casosBase']=' | '.join(dict.fromkeys(t['casos'] for t in assoc if t['saldo']=='passed'))
        r['casosPosteriores']=' | '.join(dict.fromkeys(t['posterior'] for t in assoc if t['posterior']))
        r['muestraInterfazPosterior']=checked.get(code,controls.get(code[1:],''))
        r['alcancePosterior']='Control puntual, revisar alcance' if r['muestraInterfazPosterior'] or r['casosPosteriores'] else 'Pendiente de repetir'
    write('Preservacion',unidades)
    print('con soporte en base',sum(bool(r['casosBase']) for r in unidades),'adicionales',sum(bool(r['casosBase']) and not r['probada'] for r in unidades),'posterior',sum(r['alcancePosterior'].startswith('Control') for r in unidades),len(post))
if '--final' in sys.argv:
    assert len(tests)==184 and len(set((t['spec'],t['titulo']) for t in tests))==184
    assert len(post)==25 and all(t['resultado']=='passed' for t in tests+post)
    assert all(any(p['spec']==b['spec'] and p['titulo']==b['titulo'] for b in tests) for p in post)
    assert all((root/k/'cobertura.csv').exists() for k in 'WYKJQZX')
def page(title,content,up=''):
    return f"""<!doctype html><html lang=es><meta charset=utf-8><meta name=viewport content="width=device-width, initial-scale=1"><title>Daniela · {title}</title>
<style>body{{font:17px/1.65 'Segoe UI',sans-serif;color:#182e32;background:#fcfaf6;margin:4% auto;max-width:1040px;padding:0 5%}}a{{color:#00645a}}h1,h2,h3{{font:normal 2.55em/1.1 Georgia,serif;letter-spacing:-.025em}}h2{{font-size:1.85em;margin-top:2em;border-top:2px solid #0c423c;padding-top:1em}}h3{{font-size:1.55em;color:#00564b}}table{{border-collapse:collapse;display:block;overflow:auto;font-size:15px}}th,td{{text-align:left;vertical-align:top;padding:10px 13px;border-bottom:1px solid #c0ccc7;min-width:110px}}th{{background:#e2efe9}}tr:nth-child(even){{background:white}}img{{max-width:100%}}p,li{{overflow-wrap:anywhere}}@media print{{table{{display:table;font-size:9pt}}td,th{{min-width:0;padding:4px}}tr,h2,h3{{break-inside:avoid}}a{{color:inherit}}}}</style><main><a href="{up}Daniela.html">← Volver al informe interactivo</a>{content}</main></html>"""
def copy():
    for k in list(actors)+['antes','cierre','parA','parB','replicaA','replicaB','finalA','finalB','etapaA','etapaB']:
        source=root/k
        for f in source.rglob('*'):
            if f.suffix not in {'.json','.jsonl','.txt','.md','.webm','.jpg','.docx','.csv'}:continue
            dest=out/'evidencias'/f.relative_to(root)
            dest.parent.mkdir(parents=True,exist_ok=True)
            if not dest.exists() or dest.stat().st_size!=f.stat().st_size or f.suffix not in {".webm",".jpg"}:shutil.copy2(f,dest)
    mapping={**{s:'A' for s in actors},'antes':'A','cierre':'B','etapaA':'A','etapaB':'B','parA':'A','parB':'B intermedia','replicaA':'A','replicaB':'B intermedia','finalA':'A','finalB':'B'}
    indexed=[]
    for k,v in mapping.items():
        for f in sorted((out/'evidencias'/k).rglob('*.webm')):
            indexed.append(dict(serie=k,perfil=actors[k] if k in actors else f.parent.name if f.parent.name in cut else 'E3',version=v,ruta=f.relative_to(out).as_posix(),bytes=f.stat().st_size))
    write('Videos',indexed)
    for label in ('previo2','resto','posterior'):
        folder=Path('test-results/recovery/ux-'+label)
        if not folder.exists():continue
        for f in folder.glob('*/run.json'):
            receipt=read(f)
            keep=('runId','basedOn','startedAt','finishedAt','cleanupState','status','count','previous','finished','unique','complete','dist')
            record={k:receipt[k] for k in keep if k in receipt}
            fields=('spec','started','completed','exitCode','failed','timedOut','status')
            record['specs']=[{k:x[k] for k in fields if k in x} for x in receipt.get('completedSpecs',[receipt.get('outcome',{})])]
            (out/'evidencias'/(label+'.json')).write_text(json.dumps(record,ensure_ascii=False,indent=2),encoding='utf8')
    for name in ['corte.json','unit.log','cierre.log','par.log','replica.log','etapa.log','ciegos.log']:
        shutil.copy2(root/name,out/'evidencias'/name)
if '--copy' in sys.argv:copy()
if '--pack' in sys.argv:
    import markdown
    payload=dict(rows=rows,items=inventory,findings=data('Prioridades'),summary=summary[:5],units=unidades,tests=len(tests),passed=sum(t['resultado']=='passed' for t in tests))
    for fname in ['Plan','Referencias','Protocolo','Comparativo','Informe','Accesibilidad','WordRuta','Notas']:
        f=out/(fname+'.md')
        if f.exists():
            content=markdown.markdown(readCode(f),extensions=['tables','fenced_code']).replace('.md"','.html"')
            (out/(fname+'.html')).write_text(page(fname,content),encoding='utf8')
    for actor in actors:
        for f in (out/'evidencias'/actor).glob('*.md'):
            content=markdown.markdown(readCode(f),extensions=['tables','fenced_code'])
            f.with_suffix('.html').write_text(page(actor,content,'../../'),encoding='utf8')
    tpl=readCode(Path(__file__).with_name('panel.html'))
    (out/'Daniela.html').write_text(tpl.replace('@@DATA@@',json.dumps(payload,ensure_ascii=False).replace('<',r'\u003c')),encoding='utf8')

    with (out/'SHA256.txt').open('w',encoding='utf8') as manifest:
        for f in sorted(out.rglob('*')):
            if f.is_file() and f!=out/'SHA256.txt':
                with f.open('rb') as src:
                    manifest.write(hashlib.file_digest(src,'sha256').hexdigest()+'  '+f.relative_to(out).as_posix()+'\n')
print({k:sum(x[k] for x in unidades) for k in ['probada','libre','lograda']})
for x in summary[:5]:print(list(x.values())[:14])
print(len(tests),Counter(x['resultado'] for x in tests))
