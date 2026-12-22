"""Reconcile only browser receipts from this installation. Never infer a pass from coverage in another run."""
import csv
import hashlib
import json
import re
import shutil
import subprocess
from collections import Counter, defaultdict
from datetime import datetime, timezone
from html import escape
from pathlib import Path
from PIL import Image

root = Path('output/ux3')
archive = Path.cwd().parents[1] / 'AgenteTT'
original = archive / 'UX-Daniela-20261221'
previous = archive / 'UX-Daniela-Continuidad-20261221'
out = archive / 'UX-Daniela-E2E-20261221'
out.mkdir(exist_ok=True)
proof = out / 'evidencias'
proof.mkdir(exist_ok=True)
official = ('D','E1','E2','E3')
def read_csv(f):
    with f.open(encoding='utf-8-sig', newline='') as h:
        return list(csv.DictReader(h,delimiter=';'))
def save_csv(f,rows):
    assert rows
    with (out/f).open('w',encoding='utf-8-sig',newline='') as h:
        w=csv.DictWriter(h,fieldnames=list(rows[0]),delimiter=';')
        w.writeheader()
        w.writerows(rows)
def read(f):
    return json.loads(f.read_text(encoding='utf-8-sig'))
def write(f,x):
    f.write_text(json.dumps(x,ensure_ascii=False,indent=1),encoding='utf8')
def digest(f):
    return hashlib.sha256(f.read_bytes()).hexdigest()
def clean(s):
    s=re.sub(r'[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}', '[cuenta de prueba]', s)
    s=re.sub(r'(?i)(?:https?://127\.0\.0\.1:\d+)', '[servidor local]',s)
    s=re.sub(r'(?i)([?&](?:token|code|invitationId|state|access_token|password)=)[^&\s\x22]+',r'\1[oculto]',s)
    assert not re.search(r'(?i)postgres(?:ql)?://|sk-[a-z0-9]{22,}|eyJ[\w-]{20,}\.[\w-]{15,}\.|bearer [a-z\d]{20}',s)
    return s
def copy(src,dest):
    dest.parent.mkdir(exist_ok=True,parents=True)
    if src.suffix=='.jpg':
        with Image.open(src) as im:
            assert im.size[0]>=350 and im.size[1]>400
            im.verify()
        if not dest.exists() or digest(src)!=digest(dest):
            shutil.copyfile(src,dest)
    else:
        body=clean(src.read_text(encoding='utf-8-sig'))
        if src.suffix=='.json':json.loads(body)
        dest.write_text(body,encoding='utf8')
    return dest.relative_to(out).as_posix()

items=read_csv(previous/'Matriz-331.csv')
baseline=read_csv(original/'Trazabilidad.csv')
inv={x['id']:x for x in items}
assert len(items)==len(inv)==331 and len(baseline)==477
assert len({(x['id'],x['agente']) for x in baseline})==477
receipts=defaultdict(list)
for p in root.glob('*/*/[DE]???.json'):
    if not re.fullmatch(r'[DE]\d{3}',p.stem):continue
    x=read(p)
    if x.get('estado')!='OK' and p.stem!='E048':continue
    code=x['id']
    a=x['agente']
    assert code in inv and code==p.stem and a[0]==code[0] and not x['excepciones']
    assert x['tipo'] in ('Navegador sobre producción local','UI local')
    assert x['acciones'] or code=='E031'
    assert (p.parent/x['pantalla']).is_file() and x['observado']
    receipts[code,a].append((x,p))
cases=defaultdict(list)
tests=[]
for (code,a),options in sorted(receipts.items()):
    options.sort(key=lambda v:v[0]['at'],reverse=True)
    for seq,(x,p) in enumerate(options):
        dest=proof/a/(code+('' if not seq else '-'+str(seq+1)))
        snap=copy(p.parent/x['pantalla'],dest.with_suffix('.jpg'))
        data={**x,'evidencia':dest.with_suffix('.json').relative_to(out).as_posix(),'pantalla':Path(snap).name}
        if code=='E031':
            data['contextoAnterior']='E030.json'
        data.pop('texto',None)
        if code=='E048':
            data['estado']='Parcial'
            data['observado']='Objetivo, modalidad y avance visibles. Faltan las competencias y la rúbrica públicas en las dos modalidades examinadas.'
        write(dest.with_suffix('.json'),json.loads(clean(json.dumps(data,ensure_ascii=False))))
        tests.append(dict(id=code,perfil=a,fechaUTC=x['at'],estado='Parcial' if code=='E048' else 'Verificada',ambito=x['tipo'],objetivo=x['objetivo'],resultado=clean(data['observado']),captura=snap,registro=data['evidencia'],principal='Sí' if seq==0 else 'Adicional'))
        if seq==0:cases[code].append(tests[-1])

reasons={
'001':'No hay canal de correo de prueba conectado ni buzón institucional autorizado para recibir el código.',
'002':'Sin buzón de prueba no se puede comprobar recepción y canje del enlace real.',
'003':'Falta una identidad verificada por correo con acceso a dos instituciones.',
'006':'No hay proveedor OIDC institucional habilitado en la instalación autorizada.',
'008':'Se requiere el proveedor OIDC habilitado y una identidad institucional para vincular la cuenta.',
'D130':'La consulta fue autorizada y devolvió una lista vacía. No hubo traza terminal real que abrir. La escritura en disco está desactivada en producción.',
'D131':'Falta una traza terminal del grupo que admita revisión técnica.',
'D132':'Falta un detalle de traza real autorizado para exportar.',
'D147':'El selector de ejemplos consulta App.promptPresets, sin fuente inicializada en las dos materias examinadas. No se insertaron plantillas por consola.',
'D158':'Se confirmó el vínculo curricular con Igualdad en la pregunta. Dos lecturas por extracción heurística no ofrecieron referencia privada ni gráfica para comprobar las demás asociaciones.',
'D188':'No hubo un diseño guardado en un estado que permitiera editarlo o continuar su rúbrica. Ver el historial de componentes no demuestra esa edición.',
'D189':'No apareció un diseño o pregunta recuperable con el permiso de incorporación. La aplicación normal de una propuesta se verificó en D181.',
'D191':'El servidor aceptó y conservó tres pistas distintas. La revisión global se detuvo por ausencia de orientación inicial en el caso. Se canceló sin aplicar ni publicar la propuesta.',
'E037':'Cierre y consulta histórica en otra institución aislada con tres cuentas auxiliares. Sin trasladar los resultados al perfil principal.',
'E041':'El estado incierto se produjo en E1. No apareció en este perfil y no se alteró la respuesta de red.',
'E067':'Crédito y reversión comprobados con E6 en otro grupo. La política de origen de este perfil es distinta.',
}
def reason(k):
    return reasons.get(k,reasons.get(k[1:],'Sin recibo de ejecución completa para este perfil.'))
matrix=[]
for row in items:
    code=row['id']
    main=[t for t in cases[code] if t['perfil'] in official]
    aux=[t for t in cases[code] if t['perfil'] not in official]
    chosen=main or aux
    state=('Verificada' if main else 'Solo auxiliar' if aux else 'Parcial' if code in ['D130','D158','D191'] else 'Pendiente')
    if code in ['D080','D081'] and main:state='Alcance local'
    if code=='E048':state='Parcial'
    matrix.append(dict(id=code,proceso=row['proceso'],funcion=row['funcion'],objetivo=row['acciones'],estado=state,
        perfiles=', '.join(x['perfil'] for x in main),auxiliares=', '.join(x['perfil'] for x in aux),
        pendienteInicial=row['pendienteInicial'],alcanceAnterior=row['alcance'],resultado=chosen[0]['resultado'] if chosen else reason(code),
        captura=chosen[0]['captura'] if chosen else '',registro=chosen[0]['registro'] if chosen else ''))
def exists(k,a):return next((x for x in cases[k] if x['perfil']==a),{})
roles=[]
for x in baseline:
    code,a=x['id'],x['agente']
    test=exists(code,a)
    roles.append(dict(id=code,perfil=a,funcion=inv[code]['funcion'],inicial=x['estado'],actual=('Parcial' if code=='E048' else 'OK') if test else 'Sin verificar',
        observacion=test.get('resultado',reason(code)),captura=test.get('captura',''),registro=test.get('registro','')))
annex=[]
def extra(name):
    p=root/name
    target=out/'anexos'/name
    rel=copy(p,target)
    annex.append(rel)
    return rel
def pair(name):
    return extra(name+'.json'),extra(name+'.jpg')
def link(code,data='',jpg=''):
    item=next(x for x in matrix if x['id']==code)
    item.update(registro=data,captura=jpg)
    for x in roles:
        if x['id']==code:
            x.update(registro=data,captura=jpg)
            if item['estado']=='Parcial':x['actual']='Parcial'
link('D130',*pair('analitica/D/D130'))
link('D147',extra('docente/D/bloqueo-D147.json'),extra('docente/D/D147-ux_section_1.jpg'))
link('D158',extra('docente/D/vinculo-D158.json'),extra('docente/D/D158-asociacion.jpg'))
link('D188',jpg=extra('diseno/D/D188-cuota.jpg'))
link('D189',jpg=extra('interactivo/D/D188-componente.jpg'))
link('D191',extra('docente/D/recibo-componente.json'),extra('autoríaIA/D/D191-resultado.jpg'))
for p in ['guardado/D/regresion','contrato/D/publicacion-omitidas','contrato/D/publicacion-explícitas','arranque/servicios','concesion/servicios','turnos/servicios','analitica/D/recuperacion-historial','entorno-verificado']:
    extra(p+'.json')
for p in ['docente/D/importacion-final','talleres/D/D081-formativa','analitica/D/formativa-1797897157','analitica/D/formativa-1797897477','analitica/D/elegibilidad-formativa-1797897653','analitica/D/elegibilidad-calificable-1797897655']:
    pair(p)
for p in ['docente/D/D158-programa','docente/D/D158-seleccion','docente/D/D147-ux_section_3','docente/D/D147-conversacion','talleres/D/incidente_D081_fecha','turnos/E2/antes','recuperacion/E6/E6-practica-independiente']:
    extra(p+'.jpg')
for a in official:
    extra('concesion/'+a+'/pendiente.jpg')
    if a=='D':continue
    pair('estudiante/'+a+'/estado-publicado')
    for name in ['auditoria-detalle.json','historial-verificado.json','guia-clasica.jpg','detalle-perfil.jpg','historial-ampliado.jpg']:
        extra('estudiante/'+a+'/'+name)
    if (root/'turnos'/a/'pendiente.jpg').exists():extra('turnos/'+a+'/pendiente.jpg')
for rel in ['analitica/consignas-antes.log','analitica/consignas-despues.log','web-final.log','talleres/D/fecha-focal.log','validacion-final.log']:
    path=root/rel
    body=path.read_bytes()
    txt=body.decode('utf-16' if body.startswith(b'\\xff\\xfe') else 'utf-8-sig',errors='replace')
    dest=out/'anexos'/(path.stem+'.txt')
    dest.write_text(clean(txt.replace(str(Path.cwd()),'[repositorio]').replace(Path.cwd().as_uri(),'[repositorio]')),encoding='utf8')
    annex.append(dest.relative_to(out).as_posix())
save_csv('Matriz-331.csv',matrix)
save_csv('Perfiles-477.csv',roles)
save_csv('Recibos.csv',tests)
save_csv('Pendientes.csv',[x for x in matrix if x['estado'] in ('Parcial','Pendiente','Solo auxiliar')])
save_csv('Reevaluacion-127.csv',[x for x in matrix if x['pendienteInicial']=='Sí'])
assert sum(x['pendienteInicial']=='Sí' for x in matrix)==127

def commit(sub='.'):
    return subprocess.check_output(['git','-C',sub,'rev-parse','HEAD'],text=True).strip()
def tracked_files(sub,base):
    command=['git','-C',sub]
    names=subprocess.check_output(command+['diff','--name-only',base,'HEAD'],text=True).splitlines()
    return {name:subprocess.check_output(command+['rev-parse','HEAD:'+name],text=True).strip()
            for name in names if not name.startswith('scripts/ux/') and name!='mockup'}
start_be='81c2f0d93fa32aa1e94fe9d14949d6c1e53b4f60'
start_fe='324ce24b585d6452c9987c811ebc227191a333a9'
env=read(root/'entorno-verificado.json')
assert all(x['simulated'] is False for x in env['modelo'])
cost=sum(r['coste'] for r in env['modelo'])
calls=sum(r['llamadas'] for r in env['modelo'])
assert cost<2 and calls==66
status=Counter(x['estado'] for x in matrix)
primary={'Verificada','Alcance local'}
n=sum(status[k] for k in primary)
additional=status['Solo auxiliar']
both=n+additional
nroles=sum(x['actual']=='OK' for x in roles)
of127=sum(x['estado'] in primary and x['pendienteInicial']=='Sí' for x in matrix)
baseok=[x for x in roles if x['inicial']=='OK']
kept=sum(x['actual']=='OK' for x in baseok)
expected={'D':258,'E1':73,'E2':73,'E3':73}
perfiles={a:dict(Counter(x['actual'] for x in roles if x['perfil']==a)) for a in official}
assert all(sum(perfiles[k].values())==v for k,v in expected.items())
assert all(x['actual']=='OK' for x in roles if next(y['estado'] for y in matrix if y['id']==x['id']) in primary)
assert (n,additional,nroles,of127,kept,len(baseok))==(310,2,440,109,164,164)
def pct(a,b):
    return ('%.2f' % (100*a/b)).replace('.',',')+' %'
control=dict(creadoUTC=datetime.now(timezone.utc).isoformat(),entorno=env,
    revisionBackend=commit(),revisionFrontend=commit('mockup'),bases=[start_be,start_fe],
    blobsBackend=tracked_files('.',start_be),blobsFrontend=tracked_files('mockup',start_fe),
    insumos={'inventario':digest(previous/'Matriz-331.csv'),'combinaciones':digest(original/'Trazabilidad.csv')},
    objetivos=331,resultados=status,principales=n,conAuxiliares=both,combinaciones=perfiles,
    baseOK=len(baseok),preservadas=kept,recibos=len(tests),de127=of127)
write(out/'Control.json',control)
def counts(xs):
    return [sum(r['estado']==s for r in xs) for s in ['Verificada','Alcance local','Solo auxiliar','Parcial','Pendiente']]
def revision(k):
    return [r for r in matrix if r['proceso']==k]
summary=[]
for area in sorted(set(r['proceso'] for r in matrix)):
    items_area=revision(area)
    v,l,a,p,t=counts(items_area)
    summary.append(dict(proceso=area,total=len(items_area),completas=v+l,soloLocales=l,auxiliares=a,parciales=p,pendientes=t))
save_csv('Procesos.csv',summary)
changes=[
('Acceso institucional','El contador de límites devolvía 503 con el rol de la API.','La migración 0143 habilitó las cuatro operaciones del contador para app_rw. No se concedió TRUNCATE ni acceso al rol de plataforma. Inicio de sesión correcto en cuatro perfiles.','anexos/entorno-verificado.json'),
('Borradores','Una parábola inválida producía un error interno.','POST y PUT inválidos devolvieron 422 con el campo afectado. Ambos controles válidos devolvieron 201 y 200. Se mantuvo la revisión de origen tras el rechazo.','anexos/validacion-final.txt'),
('Publicación','La omisión de listas curriculares opcionales interrumpía la publicación.','Se normalizaron solo las listas opcionales. Se verificó una publicación con omisiones y otra con listas explícitas. Se mantuvieron las comprobaciones de catálogo y rúbrica.','anexos/contrato/D/publicacion-omitidas.json'),
('Refuerzo de grupo','La vista previa de práctica formativa acababa en HTTP 500 si faltaba la fila de dominio.','La misma ruta respondió 200. Se contrastó la elegibilidad en práctica calificable y formativa.','anexos/analitica/D/formativa-1797897477.json'),
('Autoría documental','La lectura omitía consignas numeradas y la revisión del primer cambio detectó soluciones en línea.','Dos pruebas nuevas fallaron antes del ajuste. Pasaron 29 de 29 tras compilar. El DOCX final conservó dos consignas públicas y excluyó seis soluciones. El lector determinista no hizo llamadas en la segunda institución.','anexos/docente/D/importacion-final.json'),
('Apoyos','Al cambiar de tabla a otro tipo quedaban columnas y valores incompatibles.','El cambio descarta los campos exclusivos del formato anterior. Se guardaron cinco tipos de apoyo.','evidencias/D/D236.json'),
('Cancelación','El docente no podía cerrar un intento fallido sin candidato.','Se acotó la cancelación a los casos permitidos y se explica la falta de orientación inicial. Cancelar el diálogo conservó el intento. Confirmarlo preservó el borrador y 15 entradas del historial.','evidencias/D/D186.json'),
('Vencimiento local','Al elegir el 12 de noviembre de 2030 en Bogotá aparecía el día 11.','Se conservó el día 12 con un peso del 35 % y el 29 de febrero de 2028 en modalidad formativa con un peso del 0 %. D080 y D081 se limitan al borrador del navegador.','evidencias/D/D081.jpg'),
('Perfil de estudiante','El resumen no mostraba el historial. Una revisión repetida duplicaba una evidencia.','Se consultó el historial por matrícula y se cotejaron solo evaluaciones confirmadas con notas publicadas. Hay 23, 27 y 24 evidencias de Matemáticas y tres por perfil en laboratorio. Se volvió a la materia inicial sin mezclar historiales.','anexos/estudiante/E3/historial-verificado.json'),
('Desconexión del tutor','Una interrupción de transporte mostraba “Failed to fetch”.','Se explicó cómo consultar el estado. Al reactivar la réplica, los tres perfiles recibieron TURN_NOT_FOUND para consultas que nunca llegaron al servidor. El caso E1 incluye también un 503 real y una consulta posterior con 200.','evidencias/E2/E041.json')]
save_csv('Cambios.csv',[dict(area=a,antes=b,despues=c,evidencia=d) for a,b,c,d in changes])
method=[
'Se revisaron 258 funciones de docente y 73 de estudiante. Cada función de estudiante exige tres combinaciones para la cobertura principal. Se conserva la clasificación inicial en Perfiles-477.csv. La unidad de cómputo es el identificador único. Los reintentos y los recibos adicionales no aumentan el numerador.',
'Las pruebas usaron el frontend compilado, la API y el trabajador de colas reales en modo de producción. PostgreSQL 18.7 con pgvector 0.8.7 aplicó 148 migraciones. El rol de aplicación no es superusuario y no omite RLS. Se comprobó la recuperación semántica con un vector real. Demo desactivada y autenticación local.',
'Se aprovisionaron instituciones, personas de prueba, matrículas, políticas y contenidos de aula aislados. Parte de la preparación se hizo por SQL y por la API autenticada de la aplicación. Los resultados se obtuvieron mediante recorridos de navegador, respuestas del producto y relectura cuando correspondía. No se sustituyeron respuestas, proveedores o estados para acreditar casos. Los controles de componentes se presentan por separado.',
'Los agentes repartieron escenarios y ejecutaron sesiones independientes y en paralelo. Algunos recorridos dependen de una publicación, cierre o calificación anterior. Se repitieron las rutas afectadas después de las correcciones. Los recibos son acumulativos por incremento, no una ejecución íntegra sobre una sola compilación final.',
'La sesión de IA estuvo separada de los recorridos automáticos y utilizó material de prueba. DeepSeek Flash registró 66 llamadas, 62 completadas y cuatro respuestas rechazadas. El total registrado fue de 389 545 tokens. Coste estimado de 0,124634 USD frente al máximo autorizado de 2 USD. La estimación procede de la telemetría local y no representa una factura.',
'El objetivo de preservación de los éxitos previos se cumplió en el conjunto comparable de 164 combinaciones. La variación fue de cero pérdidas, equivalente al 0 %. Las demás combinaciones completas proceden de 173 sin evaluar, 90 parciales y 13 bloqueadas en la línea base. El avance de cobertura no demuestra por sí mismo una mejora de usabilidad.',
'La instalación local reprodujo los componentes de aplicación. No se probó la red de producción, TLS externo, carga distribuida, entrega de correo o federación de identidad. Se detuvieron los servicios al terminar. No se desplegó ni se publicó código.',
'El resultado permite contrastar la ejecución funcional. La línea base inicial incluía 204 funciones evaluadas con distintos grados de profundidad. De ellas, 201 se completaron con los perfiles principales. Se mantienen abiertos D130, D147 y E048. La verificación técnica anterior con simulaciones no se importó como un éxito de extremo a extremo.',
'No se midió otra vez la facilidad de descubrimiento, el tiempo de aprendizaje, la carga cognitiva ni la conformidad de accesibilidad. Los guiones dirigidos tienen conocimiento previo. Para medir esas variables se necesitan sesiones nuevas con usuarios y condiciones comparables.']
limits=[
('D001–003 y E001–003','No se dispone de un canal y un buzón de prueba para recibir y canjear códigos y enlaces o elegir entre dos instituciones verificadas. El acceso por pase temporal es independiente.'),
('D006, D008, E006 y E008','No había proveedor institucional OIDC habilitado. Se respetó el alcance local autorizado. No se vinculó una identidad externa.'),
('D130–132','La consulta autorizada respondió correctamente con una lista vacía. La instalación de producción desactiva el almacenamiento local de trazas matemáticas. Sin una traza real no se pudo inspeccionar, revisar ni exportar su detalle.'),
('D147','Dos materias carecían de plantillas institucionales. La pantalla consume App.promptPresets y no se encontró un origen de producción que lo alimente. Se necesita una plantilla curricular publicada para esa materia.'),
('D158','Se verificó el vínculo con el concepto Igualdad. La lectura heurística no proporcionó referencia privada ni gráfica para validar las demás asociaciones.'),
('D188 y D189','El historial de las operaciones reales carecía de un diseño o una pregunta recuperable con permiso para continuar o incorporar. Un intento alcanzó la cuota de uso del usuario. Se respetaron los límites y los estados del producto.'),
('D191','Se verificaron tres pistas distintas, aceptadas y conservadas en el servidor. Faltaba la orientación inicial exigida en el escenario editado. La revisión completa se detuvo y se canceló sin aplicar la propuesta.'),
('E048','En los tres perfiles se vieron objetivo, modalidad y progreso. La proyección del alumno carece de rúbrica pública y de competencias identificables para los ejercicios examinados. No se divulgaron los criterios privados del docente.'),
('E037 y E067','La consulta histórica se verificó con E7–E9 tras cerrar un período real. E6 comprobó crédito de ocho puntos, cambio oficial de cuatro y reversión. El período y la política de los perfiles originales eran distintos. No se trasladaron esos cuatro recibos a los seis pares pendientes.')]
def listing(rows):
    return '\n'.join(f'- **{k}**. {v}' for k,v in rows)
heading=f'{n} de 331 funciones verificadas en los perfiles principales'
lead=f'Cobertura de {pct(n,331)}. De las 127 inicialmente pendientes se verificaron {of127} en los perfiles originales y dos en cuentas auxiliares. Quedan 16 de ese grupo sin completar en ninguna cuenta.'
finding=f'Se verificaron {nroles} de 477 combinaciones ({pct(nroles,477)}). Volvieron a pasar las {kept} de {len(baseok)} combinaciones inicialmente satisfactorias. No se detectó pérdida en ese conjunto. Las 37 combinaciones restantes impiden garantizar la ausencia global de regresiones. De ellas, seis tienen evidencia parcial y 31 siguen sin verificarse en el perfil correspondiente.'
scope='El total principal incluye 308 funciones y dos de alcance exclusivamente local por diseño, D080 y D081. Otras dos solo se completaron con cuentas auxiliares. Contándolas una vez se llega a 312 de 331. Quedan cuatro parciales y quince pendientes. No se alcanzó el 100 %.'
provider='https://api-docs.deepseek.com/quick_start/pricing/'
profilelines=[f'{a} | {expected[a]} | {d["OK"]} | {d["Parcial"]} | {d["Sin verificar"]}' for a,d in perfiles.items()]
document=['# Daniela · Verificación funcional del 21 de diciembre de 2026','## '+heading,lead,scope,finding,
'Perfil | Total | Completas | Parciales | Sin verificar\n---|---:|---:|---:|---:\n'+'\n'.join(profilelines),
'## Hallazgos y condiciones pendientes',listing(limits),'## Cambios y controles de regresión',
'\n'.join(f'- **{a}**. {b} {c} [Evidencia]({d})' for a,b,c,d in changes),'## Método, comparación y límites',
*[p+(f' [Tarifas del proveedor]({provider})' if 'DeepSeek' in p else '') for p in method],
'## Archivos','[Informe interactivo](Informe.html) · [Matriz](Matriz-331.csv) · [Combinaciones](Perfiles-477.csv) · [Pendientes](Pendientes.csv) · [Reevaluación](Reevaluacion-127.csv) · [Recibos](Recibos.csv) · [Control](Control.json) · [Integridad](SHA256.txt)',
'Los enlaces a evidencias son relativos a la carpeta de este informe. Las horas de los recibos se registran en UTC. El estudio original y los diagnósticos de accesibilidad se conservan en [la evaluación inicial](../UX-Daniela-20261221/Informe.html).']
(out/'Informe.md').write_text('\n\n'.join(document)+'\n',encoding='utf8')
def linkfile(path,label):
    return f'<a href="{escape(path)}">{escape(label)}</a>' if path else ''
def descs(pairs):
    return '<dl>'+''.join(f'<dt>{escape(k)}</dt><dd>{escape(v)}</dd>' for k,v in pairs)+'</dl>'
def options(values):
    return ''.join(f'<option>{escape(v)}</option>' for v in sorted(set(values)))
def row(r):
    code=r['id']
    refs=[t for t in tests if t['id']==code]
    links=''.join(f'<div><b>{t["perfil"]}</b> {linkfile(t["captura"],"Pantalla")} · {linkfile(t["registro"],"Registro")}</div>' for t in refs)
    if not links:links=' '.join([linkfile(r['captura'],'Pantalla'),linkfile(r['registro'],'Registro')])
    result=r['resultado']
    if code=='E069':result='El historial separa las revisiones de cada materia. Se cotejaron 23, 27 y 24 evidencias en Matemáticas y tres por perfil en laboratorio.'
    if code in ('D009','E009'):result='Se comprobó el canje correcto y se repitió el flujo con una interrupción. '+result
    label='ok' if r['estado'] in primary else 'open'
    return f"""<tr data-area="{escape(r['proceso'])}" data-state="{r['estado']}" data-base="{r['pendienteInicial']}">
    <th scope="row">{code}</th><td><small>{escape(r['proceso'])}</small><b>{escape(r['funcion'])}</b><br>{escape(r['objetivo'])}</td>
    <td><span class="{label}">{r['estado']}</span><br>{escape(r['perfiles'] or r['auxiliares'])}</td>
    <td>{escape(result)}</td><td class="links">{links or 'Sin recibo'}</td></tr>"""
nav=[('Matriz-331.csv','331 funciones'),('Perfiles-477.csv','477 combinaciones'),('Pendientes.csv','21 por cerrar'),('Reevaluacion-127.csv','127 iniciales'),('Procesos.csv','Procesos'),('Cambios.csv','Cambios'),('Recibos.csv','Recibos'),('Control.json','Control técnico'),('Informe.md','Informe en texto'),('SHA256.txt','Integridad')]
html="""<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Daniela · Verificación funcional</title><style>
:root{font:16px/1.52 system-ui,sans-serif;color:#173342;background:#f2f5f6}*{box-sizing:border-box}body{max-width:1400px;margin:auto;padding:3vw}
h1,h2,h3,p{margin:0 0 .7em}h1{font-size:clamp(1.75rem,3.4vw,3rem);line-height:1.1;letter-spacing:-.025em;max-width:24em}
p,dd{max-width:92ch}header{padding:2.6rem;background:#103748;color:white;border-radius:18px}header small{color:#a1e9d8;font-weight:bold}
a{color:#07587b;text-underline-offset:3px}small{display:block;color:#415d69}nav,.panel,details{background:white;padding:1.1rem;border-radius:12px;margin:1rem 0}
nav,.controls,.stats{display:flex;flex-wrap:wrap;gap:.65rem 1.25rem}nav a{font-size:.925rem;font-weight:600}
.stats{margin:1.25rem 0}.stats div{flex:1 1 215px;padding:1.1rem;border-top:4px solid #00786a;background:#fff;border-radius:6px}
.stats b{display:block;font-size:1.85rem;letter-spacing:-.025em}.stats div:last-child{border-color:#ae541c}
summary{cursor:pointer;font-size:1.05rem;font-weight:bold}details[open] summary{margin-bottom:1rem}dt{font-weight:bold}dd{margin:.2em 0 1.1em}
label{font-size:.92rem;font-weight:600;display:flex;flex-flow:column;max-width:100%}input,button,select{font:inherit;padding:.6rem;border-radius:5px;border:1px solid #75919c;background:white;max-width:100%;color:inherit}
button{align-self:end;background:#103748;color:white;cursor:pointer}output{margin:.8rem 0;display:block;font-weight:600}
table{width:100%;border-collapse:collapse;font-size:.93rem}td,th{text-align:left;padding:.85rem .6rem;border-bottom:1px solid #cddde1;vertical-align:top}
thead{background:#e4edef}tr:hover{background:#f0f9f7}td:nth-child(2){width:25%}td:nth-child(4){width:39%}.links{white-space:nowrap}
.ok,.open{font-weight:650;color:#036254}.open{color:#96400f}*:focus-visible{outline:3px solid #d66f13;outline-offset:3px}.scroll{overflow:auto}
@media(max-width:720px){header{padding:1.3rem}.panel{padding:.7rem}body{padding:.55rem}td,th{padding:.55rem}table{min-width:800px}label,input,select{width:100%}}
@media print{details,nav,.controls,output{display:none}body{padding:0}tr{break-inside:avoid}header{background:white;color:#103748}.links{white-space:normal}}
</style><body><main>"""
html+=f'<header><small>DANIELA &nbsp; / &nbsp; VERIFICACIÓN FUNCIONAL · 21 DIC 2026</small><h1>{heading}</h1><p>{lead}</p></header>'
html+='<div class="stats">'+''.join(f'<div><b>{k}</b>{v}</div>' for k,v in [(pct(n,331),'Cobertura principal'),('440 / 477','Combinaciones completas'),('164 / 164','Éxitos iniciales preservados'),('21','Funciones por cerrar en perfiles principales')])+'</div>'
html+='<section class="panel"><h2>Resultado de la verificación</h2><p>'+scope+'</p><p>'+finding+'</p></section>'
html+='<nav aria-label="Archivos del informe">'+''.join(linkfile(p,l) for p,l in nav)+'</nav>'
html+='<details><summary>Desglose por perfil</summary><ul>'+''.join(f'<li>{a} · {d["OK"]} de {expected[a]} completas, {d["Parcial"]} con verificación parcial y {d["Sin verificar"]} sin verificar</li>' for a,d in perfiles.items())+'</ul></details>'
html+='<details open><summary>Qué falta para concluir</summary>'+descs(limits)+'</details>'
html+='<details><summary>Correcciones y pruebas de regresión</summary>'+''.join('<h3>'+a+'</h3><p>'+b+' '+c+' '+linkfile(d,'Evidencia')+'</p>' for a,b,c,d in changes)+'</details>'
html+='<details><summary>Método, entorno, coste y límites</summary>'+''.join('<p>'+p+(' '+linkfile(provider,'Tarifas del proveedor') if 'DeepSeek' in p else '')+'</p>' for p in method)+'</details>'
html+='<details><summary>Pruebas complementarias</summary><ul>'+''.join('<li>'+linkfile(p,p[7:])+'</li>' for p in sorted(annex))+'</ul></details>'
html+=f"""<section class="panel"><h2>Inventario funcional</h2>
<p>Cada fila resume el resultado de un perfil. Los registros de la derecha permiten contrastar los demás perfiles y los intentos adicionales de la misma función.</p>
<div class="controls"><label>Buscar <input type="search" id="find" placeholder="Código o texto"></label>
<label>Estado<select id="estado"><option value="">Todos</option><option value="abiertos">Por cerrar</option>{options(status)}</select></label>
<label>Proceso<select id="area"><option value="">Todos</option>{options(r['proceso'] for r in matrix)}</select></label>
<label>Grupo inicial<select id="base"><option value="">Todos</option><option value="Sí">127 pendientes</option><option value="No">204 evaluadas</option></select></label>
<button type="button" id="clear">Limpiar</button></div>
<output aria-live="polite" id="count">331 funciones</output><div class="scroll" tabindex="0" role="region" aria-label="Matriz de funciones">
<table><thead><tr><th scope="col">ID</th><th scope="col">Función y criterio</th><th scope="col">Estado</th><th scope="col">Observación</th><th scope="col">Evidencias</th></tr></thead>
<tbody>{''.join(map(row,matrix))}</tbody></table></div></section></main>"""
html+="""
<script>
const byId=id=>document.getElementById(id),fields=['find','estado','area','base'].map(byId);
const norm=s=>s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
const rows=[...document.querySelectorAll('tbody tr')].map(r=>[r,norm(r.textContent)]);
function filter(){
 const [q,s,a,b]=fields.map(e=>e.value);let n=0;
 for(const [r,t] of rows){
  const d=r.dataset;
  r.hidden=Boolean((q&&!t.includes(norm(q)))||(a&&d.area!==a)||(b&&d.base!==b)||(s==='abiertos'?['Verificada','Alcance local'].includes(d.state):s&&s!==d.state));
  if(!r.hidden)n++;
 }
 byId('count').textContent=n+' de 331 funciones';
}
fields.forEach(f=>f.addEventListener('input',filter));byId('clear').onclick=()=>{fields.forEach(f=>f.value='');filter();fields[0].focus()};
</script></body></html>"""
(out/'Informe.html').write_text(html,encoding='utf8')
files=sorted(p for p in out.rglob('*') if p.is_file() and p.name!='SHA256.txt')
manifest=[digest(f)+'  '+f.relative_to(out).as_posix() for f in files]
(out/'SHA256.txt').write_text('\n'.join(manifest)+'\n',encoding='utf8')
print(n,nroles,status,len(tests),len(manifest))
