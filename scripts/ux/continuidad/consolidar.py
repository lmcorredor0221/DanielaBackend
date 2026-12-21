"""Consolidate a frozen first pass and case receipts from a second pass. Python 3.11+."""
from pathlib import Path
from collections import Counter, defaultdict
import argparse
import csv
import hashlib
import markdown
import json
import re
import shutil
import subprocess

ROOT = Path("output/ux2")
SCRIPTS = Path(__file__).parent
REC = Path("test-results/recovery")
parser=argparse.ArgumentParser()
parser.add_argument("original",type=Path)
parser.add_argument("destino",type=Path)
parser.add_argument("--preview",action="store_true")
arg=parser.parse_args()
old,out=arg.original.resolve(),arg.destino.resolve()
assert old.parent==out.parent and old!=out and out.name.startswith("UX-Daniela-Continuidad")
out.mkdir(exist_ok=True)
original='../'+old.name+'/'
E=out/'evidencias'
E.mkdir(exist_ok=True)


def read(p):
    return p.read_text(encoding="utf-8-sig")


def csvread(p):
    with p.open(encoding="utf-8-sig",newline='') as f:
        return list(csv.DictReader(f,delimiter=';'))


def table(name,rows):
    assert rows
    with (out/(name+'.csv')).open('w',encoding='utf-8-sig',newline='') as f:
        w=csv.DictWriter(f,fieldnames=list(rows[0]),delimiter=';')
        w.writeheader()
        w.writerows(rows)


def sha(file):
    with file.open("rb") as f:
        return hashlib.file_digest(f,'sha256').hexdigest()


def dump(file,data):
    file.write_text(json.dumps(data,ensure_ascii=False,indent=2),encoding='utf8')


def export(p):
    path=p.relative_to(ROOT)
    assert p.resolve().is_relative_to(ROOT.resolve()) and p.suffix in ('.txt','.jpg','.json')
    assert 'runtime' not in p.name and not p.is_symlink(),p
    dst=E/path
    if not dst.is_file() or sha(p)!=sha(dst):
        dst.parent.mkdir(exist_ok=True,parents=True)
        shutil.copyfile(p,dst)
    return dst.relative_to(out).as_posix()


def verify_old():
    n=0
    for line in read(old/'SHA256.txt').splitlines():
        digest,filename=line.split('  ',1)
        assert sha(old/filename)==digest,filename
        n+=1
    return n


def initial(x):
    path=x['evidencia'].strip().split(',')[0]
    match=re.match(r'^([A-Z]\d?)/(\d+)',path)
    if match:
        target='evidencias/'+match[1]+'/'+match[2]+'.jpg'
        if (old/target).is_file():
            return original+target
    return original+'Trazabilidad.csv'


def collect():
    inv=csvread(old/'Inventario.csv')
    prev=csvread(old/'Preservacion.csv')
    base=csvread(old/'Trazabilidad.csv')
    bycode={x['id']:x for x in inv}
    prior={x['id']:x for x in prev}
    expected={(x['id'],x['agente']):x for x in base}
    assert len(expected)==len(base)==477 and len(prior)==len(bycode)==len(inv)==331
    assert set(prior)==set(bycode)
    rows={}
    for name in ['acceso/D','acceso/E1','acceso/E2','acceso/E3','catalogo/D','fuentes/D',
                 'tutores/D','talleres/D','analitica','autor','estudiante']:
        for case in csvread(ROOT/name/'casos.csv'):
            ident,actor=case['id'],case['agente']
            key=(ident,actor)
            assert key in expected and key not in rows,key
            p=ROOT/case['evidencia']
            receipt=json.loads(read(p))
            assert (receipt['id'],receipt.get('agente',actor),receipt['estado'])==(ident,actor,'OK'),p
            assert case['estado']==receipt['estado'] and case['tipo']==receipt['tipo']
            for field in ['errores','errors','excepciones','incidencias','error']:
                assert not receipt.get(field),(key,field,str(receipt.get(field))[:100])
            if 'aserciones' in receipt:
                assert receipt['aserciones'] and all(a['resultado'] for a in receipt['aserciones']),p
            shot=p.parent/(ident+('-final' if name=='estudiante' else '')+'.jpg')
            if not shot.exists() and name=='estudiante':
                shot=next(p.parent.glob(ident+'-*.jpg'))
            assert shot.stat().st_size>2000
            record=expected[key]
            rows[key]=dict(id=ident,perfil=actor,proceso=bycode[ident]['proceso'],funcion=bycode[ident]['funcion'],
                pendienteInicial='Sí' if prior[ident]['probada']=='0' else 'No',
                antes=record['estado'],despues=case['estado'],alcance=case['tipo'],objetivo=case['objetivo'],
                resultado=receipt['observado'],notaInicial=record['nota'],referenciaInicial=record['evidencia'],
                evidenciaInicial=initial(record),registro=export(p),captura=export(shot))
            if 'pantalla' in receipt:
                export(p.with_suffix('.txt'))
            if name=='estudiante':
                for s in p.parent.glob(ident+'-*.jpg'):
                    export(s)
    assert rows.keys()==expected.keys(),sorted(set(expected)-set(rows))
    assert len({r['registro'] for r in rows.values()})==477
    for folder in ['analitica','analitica/antes','estudiante/H23-antes','estudiante/E051-antes','estudiante/guia-antes',
                   'autor/20261221T221729421358inicial','autor/20261221T223453475582anterior_H11_H20',
                   'autor/20261221T223933221138compatibilidad_prev','autor/20261221T224036557818unico_antes']:
        for p in (ROOT/folder).iterdir():
            if p.is_file() and p.suffix in ('.jpg','.json','.txt'):
                export(p)
    for p in (ROOT/'acceso').glob('*/*.jpg'):
        if not p.name.startswith('incidente'):
            export(p)
    for filename in ['antes-ocupado.jpg','antes-asignar.jpg','antes-renombrar.jpg','antes-renombrar.txt',
                     'sondeo/D/antes21.jpg','sondeo/D/antes21.txt','tutores/D/eleccion-progreso.jpg']:
        export(ROOT/filename)
    table('Verificacion-477',[rows[k] for k in sorted(rows)])
    matrix=[]
    for ident,feature in bycode.items():
        rr=[rows[k] for k in sorted(rows) if k[0]==ident]
        assert [r['perfil'] for r in rr]==(['D'] if ident[0]=='D' else ['E1','E2','E3'])
        assert len({r['alcance'] for r in rr})==1
        m=dict(**feature,perfil=' · '.join(r['perfil'] for r in rr),antes=prior[ident]['estado'],
               pendienteInicial=rr[0]['pendienteInicial'],resultado='OK',alcance=rr[0]['alcance'],
               verificado=rr[0]['resultado'],registro1=rr[0]['registro'],registro2='',registro3='')
        if len(rr)==3:
            m.update(registro2=rr[1]['registro'],registro3=rr[2]['registro'])
        matrix.append(m)
    pending=[m for m in matrix if m['pendienteInicial']=='Sí']
    blocks=[v for _,v in sorted(rows.items()) if v['antes']=='Bloqueo']
    assert len(pending)==127 and len(blocks)==14
    table('Matriz-331',matrix)
    table('Pendientes-127',pending)
    table('Bloqueos',blocks)
    return rows,matrix,pending,blocks

def suites():
    runs=[]
    history=[]
    selected={}
    for batch in ['ux-accesos2','ux2-analitica','ux2-estudiante','ux-accesoFinal','ux-continuidadFinal','ux-complemento']:
        for p in sorted((REC/batch).glob('*/run.json')):
            data=json.loads(read(p))
            results=[]
            for log in sorted(p.parent.glob('*/cases.jsonl')):
                events=[json.loads(l) for l in read(log).splitlines() if l]
                for c in events:
                    if c.get('type')!='case_finished':
                        continue
                    results.append(dict(id=c['caseId'],archivo=Path(c['spec']).name,prueba=c['titlePath'][-1],
                                estado=c['status'],esperado=c['expectedStatus'],ms=c['durationMs'],fecha=c['timestamp'],
                                intento=c.get('retry'),sesion=data['runId'],grupo=batch))
            history+=results
            runs.append(dict(sesion=data['runId'],grupo=batch,estado=data['status'],limpieza=data.get('cleanupState',''),
                             total=len(results),aprobadas=sum(v['estado']=='passed' for v in results),
                             firmaEstable=('Sí' if data['before']==data.get('after') else 'No') if 'before' in data else 'Sin par de huellas'))
            if data['status']=='PASS' and batch!='ux-accesos2' and p==max((REC/batch).glob('*/run.json')):
                assert data['cleanupState']=='verified-by-withCluster'
                for r in results:
                    if 'before' in data:
                        assert data['before']==data['after']
                    if r['id'] not in selected or selected[r['id']]['fecha']<r['fecha']:
                        selected[r['id']]=r
    if not arg.preview:
        assert len(selected)==len({(r['archivo'],r['prueba']) for r in selected.values()})==60
        assert all(r['estado']=='passed' for r in selected.values())
        for batch in ['ux2-analitica','ux2-estudiante','ux-accesoFinal','ux-continuidadFinal','ux-complemento']:
            last=[r for r in runs if r['grupo']==batch][-1]
            if batch=='ux-accesoFinal' and last['estado']=='FAIL':
                for x in history:
                    if x['grupo']==batch and x['estado']!='passed':
                        assert x['id'] in selected and x['fecha']<selected[x['id']]['fecha']
                continue
            assert last['estado']=='PASS',last
    table('Sesiones',runs)
    table('Intentos',sorted(history,key=lambda x:x['fecha']))
    table('Integracion',sorted(selected.values(),key=lambda x:(x['archivo'],x['fecha'])))
    return list(selected.values()),runs


def changes(rows):
    notes=[
        ('H27','D009 E009','Acceso temporal','Al perder la respuesta desaparecía la opción de comprobar el acceso.',
         'Conservar los datos visibles de la institución y bloquear el cambio durante el canje. Mostrar un solo aviso de rechazo.',
         'Un solo envío ante pérdida de respuesta, consulta de sesión y recuperación del formulario.','acceso/E3/antes-canjes.jpg','js/views/auth/login.js'),
        ('H28','D061 D065 D067 D068','Acciones del tutor','El navegador convertía a minúsculas las claves de atributos compuestos. Faltaban identificadores o revisiones en las solicitudes.',
         'Usar atributos HTML separados con guiones para identificar la revisión, asignación, perfil y diagnóstico.',
         'Renombrar, pausar, reanudar y registrar avance funcionan con el servidor local. El refuerzo se crea pendiente.','antes-renombrar.jpg','js/views/docente/pedagogy.js'),
        ('H21','D067 D066','Comprobación de aprendizaje','El formulario proponía 100 % e independencia sin elegir objetivo.',
         'Elegir el objetivo del catálogo de la edición o indicar su ID. Conservar objetivos restringidos y solicitar condición y logro.',
         'Un registro incompleto no se envió. Se recuperó 84 % e independencia con la referencia elegida.','sondeo/D/antes21.jpg','js/views/docente/pedagogy.js'),
        ('H10','D129 D130','Intervenciones y trazas','Una consulta rechazada podía presentarse como ausencia de resultados.',
         'Separar fallos por recurso y ofrecer reintento. Mantener los permisos originales.',
         'Ante un 403 simulado se puede usar la otra lista. La lectura autorizada de la traza se ensayó con datos de prueba.','analitica/antes/D130.jpg','js/views/docente/review.js'),
        ('H25','D126','Corrección de notas','El motivo anterior pasaba a la decisión siguiente.',
         'Limpiar el motivo al iniciar otra corrección y confirmar el resumen de la decisión.',
         'Se validaron dos correcciones, un conflicto y el retorno al formulario.','analitica/antes/D126.jpg','js/views/docente/review.js'),
        ('H26','D137 D141 D142 D144','Calibración de notas','La gráfica y el identificador del recibo podían proceder de otro taller o quedar vacíos.',
         'Separar por taller los datos y comandos. Recuperar el recibo por identificador y distinguir las respuestas incompletas.',
         'Se cambió de taller y se comprobó el recibo y su reversión tras perder una respuesta.','analitica/antes/D141.jpg','js/views/docente/gauss.js'),
        ('D134','D134 D150','Apertura de refuerzo','El editor podía reemplazar el contexto al abrir el primer refuerzo.',
         'Conservar el contexto que inició la apertura mientras llegan las preguntas guía.',
         'La revisión abre el borrador sin haber entrado previamente al editor.','analitica/antes/D134.jpg','js/views/docente/creator.js'),
        ('H11','D181 D182 D185','Propuesta aplazada','Al aplazar se perdían ediciones. El historial podía restaurar datos en otra propuesta.',
         'Asociar campos y selección a la operación, borrador, revisión y contexto. Separar la revisión del recibo de la vigente.',
         'Se recuperó el título editado y se mantuvieron separadas dos propuestas. Se ensayó dentro de la misma pestaña.','autor/20261221T224246030838historial_antes/D185.jpg','js/views/docente/creator.js'),
        ('H20','D156','Lectura de consignas','Una extracción sin fases omitía las consignas y podía sugerir otros pesos.',
         'Indicar qué líneas numeradas requieren revisión y evitar aceptar pesos alternativos sin decisión docente.',
         'Con dos líneas y ninguna pregunta extraída se advierten ambas. No se crea una pregunta verificada a partir de una línea.','autor/20261221T223453475582anterior_H11_H20/D156.jpg','js/views/docente/creator.js'),
        ('H22','D219','Pesos y evidencias','Una distribución de dos componentes al 50 % quedaba bloqueada.',
         'Sincronizar componentes y requisitos al aplicar y conservar el caso de una tarjeta sin plan compuesto.',
         'Se guardaron y reabrieron los modelos de una y dos tarjetas. El total inválido se rechazó.','autor/20261221T221729421358inicial/D219.jpg','js/views/docente/creator.js'),
        ('H23','E040','Referencias del tutor','La referencia de una respuesta desaparecía al recargar el historial.',
         'Recuperar y representar la atribución de mensajes con acceso comprobado.',
         'Se conservó la fuente autorizada de un nuevo mensaje. Se contrastaron usuario, perfil, edición y retirada de acceso. Las respuestas históricas sin identificador no reciben citas inferidas.','estudiante/H23-antes/E040-final.jpg','js/views/estudiante/tutor.js + apps/api/src/application/subject-tutor.ts'),
        ('E051','E051','Contador de respuesta','La longitud se quedaba fija mientras se escribía.',
         'Actualizar el contador al escribir y borrar, sin perder el foco.',
         'Se comprobaron escritura, borrado y entrada breve.','estudiante/E051-antes/E051-inmediato.jpg','js/views/estudiante/session.js'),
        ('H15','E048 E049 E069','Guía y evidencia del alumno','Los campos vacíos y el indicador cero daban una imagen incompleta del trabajo realizado.',
         'Precisar la disponibilidad de la rúbrica y separar mensajes propios, evidencia y comentarios de notas publicadas.',
         'El alumno distingue lo publicado de los criterios que requieren consulta al docente. Se conserva la restricción del desglose interno.','estudiante/guia-antes/E049-sin-evidencias.jpg','js/views/estudiante/session.js + js/views/estudiante/profile.js')
    ]
    result=[]
    for id,codes,topic,problem,change,outcome,path,src in notes:
        target=codes.split()[0]
        row=rows[(target,'D' if target.startswith('D') else 'E1')]
        result.append(dict(caso=id,funciones=codes,tema=topic,problema=problem,cambio=change,
                          comprobacion=outcome,archivo=src,antes=export(ROOT/path),despues=row['registro']))
    table('Cambios',result)
    return result


def report(rows,matrix,pending,blocks,checks,runs,notes,n0):
    modes=Counter(v['alcance'] for v in matrix)
    pm=Counter(v['alcance'] for v in pending)
    pe=Counter(v['antes'] for v in rows.values())
    active=Counter(v['alcance'] for v in rows.values())
    mode_table='\n'.join(f"| {k} | {pm[k]} | {n} | {active[k]} |" for k,n in modes.items())
    assert pe==dict(NE=205,OK=164,Parcial=94,Bloqueo=14)
    assert len(set(r['id'] for r in blocks))==11
    for p in (ROOT/'estudiante/conectada').rglob('*'):
        if p.is_file() and p.suffix in ('.jpg','.json'):
            export(p)
    reports=[]
    for p in [ROOT/'analitica/preservacion.json',ROOT/'estudiante/entorno.json',ROOT/'tutores/D/edicion-ajena.jpg']:
        export(p)
    for p in list((ROOT/'practica/E3').glob('*'))+list((ROOT/'autor/20261221T224246030838historial_antes').glob('*')):
        if p.suffix in ('.jpg','.txt','.json'):
            export(p)
    folder=(ROOT/rows[('D145','D')]['registro'].split('evidencias/')[1]).parent
    for p in [folder/'manifest.json',*folder.glob('*-*.jpg')]:
        export(p)
    for log,term in [('api-antes','FAIL '),('api-edicion','PASS '),('tutor-frontend','ℹ pass')]:
        matches=[v for v in read(ROOT/f'estudiante/{log}.log').splitlines() if v.startswith(term)]
        assert matches
        reports.extend(matches)
    (E/'pruebas-tutor.txt').write_text('\n'.join(reports)+'\n',encoding='utf8')
    assert all('CLEAN' in read(ROOT/name) for name in ['lab.log','practica-lab.log'])
    (E/'entorno.txt').write_text('\n'.join(line for n in ['lab.log','practica-lab.log'] for line in read(ROOT/n).splitlines() if line.startswith(('pgvector','CLEAN','Comprobación'))),encoding='utf8')
    table('Cobertura',[dict(modalidad=k,funciones=n,antesSinProbar=pm[k],pruebasPorPerfil=active[k]) for k,n in modes.items()])
    if not arg.preview:
        assert not (ROOT/'runtime.json').exists()
        assert len(checks)==60,len(checks)
    files={}
    for cmd,base in [(['git'],Path('.')),(['git','-C','mockup'],Path('mockup'))]:
        title='frontend' if str(base)=='mockup' else 'backend'
        paths=subprocess.check_output(cmd+['diff','--name-only',('6f8e505' if title=='frontend' else 'c6ae4be')],encoding='utf8').splitlines()
        files[title]={'rama':subprocess.check_output(cmd+['branch','--show-current'],encoding='utf8').strip(),
                      'revisionLocal':subprocess.check_output(cmd+['rev-parse','HEAD'],encoding='utf8').strip(),
                      'archivos':{s:sha(base/s) for s in paths if (base/s).is_file() and not s.startswith('scripts/ux/')}}
    files['instrumentos']={p.name:sha(p) for p in SCRIPTS.iterdir() if p.is_file() and not p.name.startswith('_')}
    dump(out/'Control.json',dict(funciones=len(matrix),anterior=204,pendientes=len(pending),pares=len(rows),
                               originales=pe,alcances=modes,porPerfil=active,bloqueos=len(blocks),pruebas=len(checks),
                               ficherosBaseVerificados=n0,**files))
    detail='\n'.join(f"| {n['caso']} · {n['tema']} | {n['cambio']} | {n['comprobacion']} [Antes]({n['antes']}) · [Registro]({n['despues']}) |" for n in notes)
    results='\n'.join(f"| {k} | {n} |" for k,n in sorted(Counter(v['archivo'] for v in checks).items()))
    body=f"""# Daniela · Cobertura y preservación funcional

21 de diciembre de 2026 · [Abrir el explorador](Continuidad.html) · [Volver a la evaluación inicial]({original}Daniela.html)

**331 de 331 funciones con comprobación técnica.** Las 204 evaluadas antes y las 127 pendientes tienen al menos un resultado verificable en esta ronda. La cobertura de inventario aumentó del 61,63 % al 100 % (+38,37 puntos porcentuales, +62,25 % en cantidad de funciones). Se conserva el catálogo original y se evita contar tres veces una misma función de estudiante.

Los 477 cruces previstos pasaron el criterio específico de su prueba. Son 258 comprobaciones de docente y 73 por cada perfil estudiantil. La línea base registraba 164 OK, 94 parciales, 14 bloqueos y 205 sin ejercicio por perfil. Entre estos últimos hay funciones que otro perfil ya había probado. Los [127 objetivos antes pendientes](Pendientes-127.csv) corresponden a funciones que ningún perfil había ejercitado.

## Qué se comprobó

| Entorno principal | De las 127 | Funciones | Cruces con perfil |
|---|---:|---:|---:|
{mode_table}
| Total | 127 | 331 | 477 |

- **UI integrada** usa navegador, API local y PostgreSQL temporal. El caso de indexación comprueba solicitud, progreso y cancelación. La comparación incluye búsqueda textual y la alternativa que corresponde según la disponibilidad del índice. No mide calidad de recuperación semántica.
- **UI integrada · IA simulada** ejercita el archivo, procesamiento, almacenamiento y recuperación reales. El proveedor local devuelve una propuesta determinista.
- **UI local** comprueba estados y asignación del detalle de taller que solo tienen efecto en el cliente.
- **UI simulada** usa la interfaz de Daniela con respuestas preparadas para escenarios de error, perfiles o datos que requieren un estado concreto.
- **Componente** ejecuta los controles y funciones de autoría en Chromium con estado preparado y respuestas controladas. Demuestra el comportamiento de la pieza ensayada y tiene menos alcance que recorrer toda la ruta con el servidor.

La [matriz por función](Matriz-331.csv) define el alcance de cada control y enlaza sus registros. La [matriz por perfil](Verificacion-477.csv) conserva las notas anteriores y el resultado actual. Los datos auxiliares de la práctica, la versión con controles de acceso y el tutor se enlazan por separado. La prueba principal de cada función determina el reparto de esta tabla. Las comprobaciones adicionales se documentan aparte para evitar el doble conteo.

## Los 14 bloqueos previos

Las [14 observaciones de bloqueo](Bloqueos.csv) corresponden a 11 funciones. Cada una tiene un ejercicio satisfactorio con sus precondiciones. Que una función esté operativa en un escenario preparado no demuestra que los datos originales se hayan reparado.

- **D037**. La operación estaba en cola al recargar la vista. Se recuperó el mismo identificador y se revisó la propuesta sin una segunda carga. [Cola](evidencias/catalogo/D/D036.json) · [Reanudación](evidencias/catalogo/D/D037.json)
- **D067**. El docente eligió el objetivo de la sección y registró un 84 %. D066 volvió a consultar la evidencia. Si la edición no coincide, se omiten las sugerencias de la sección activa. [Decisión](evidencias/tutores/D/eleccion-progreso.jpg) · [Resultado](evidencias/tutores/D/D066.json)
- **D094, D129 y D130**. Se aportaron dos actividades con evidencia, una intervención y una traza autorizada simuladas. La vista separa las respuestas denegadas de los resultados vacíos. No se modificaron las ACL de Windows ni se demostró una lectura real del almacén de trazas bajo la restricción anterior.
- **D156 y D219**. Ante una extracción sin preguntas, las dos consignas numeradas se indican para revisión manual. Sigue sin demostrarse la extracción automática del documento histórico. Se guardó y reabrió una distribución 50/50 y se comprobó el caso de un solo componente.
- **E040 y E047**. Se prepararon el tutor habilitado y recursos visuales. También se verificó el historial autorizado con servidor. Un curso sin recursos sigue sin ofrecer gráficos.
- **E054 y E062**. Se probó la transición de respuesta, el cambio de estado y la apertura del perfil. En un ensayo adicional con servidor el valor 4 permitió avanzar de Despeje a Comprobación y la entrega de una versión válida se conservó al recargar. El simulador de la segunda pregunta reconocía explícitamente el razonamiento usado en la prueba. El simulador predeterminado había devuelto una [orientación neutra](evidencias/practica/E3/respuesta-neutra.jpg). No se restauró una entrega histórica sin versión ni se acreditó la calidad del tutor real. [Avance matemático](evidencias/practica/E3/E054.json) · [Entrega](evidencias/practica/E3/E062.json)

## Cambios comprobados

| Hallazgo | Intervención | Resultado y evidencia |
|---|---|---|
{detail}

[Ver problemas, archivos y funciones afectadas](Cambios.csv) · [Prioridades y criterios de la primera evaluación]({original}Prioridades.csv)

## Preservación y regresión

La matriz conserva las 331 claves, las funciones y los perfiles del primer inventario. Cada cruce tiene un registro individual y una captura. Cada función mantiene el criterio que se ensayó. Esto no garantiza todas las combinaciones de permisos, dispositivos, ediciones o datos históricos. Se contrastó la integridad de los {n0} archivos del manifiesto anterior. No se sustituyeron los resultados de aquella evaluación.

La selección enfocada de integración reúne **{len(checks)} casos únicos aprobados** de sesiones válidas. Incluye acceso, separación de roles, lectura de notas, protección de soluciones privadas, historial de tutor, edición académica, catálogo, autoría y asignación. Las pruebas oficiales también emplean proveedores o rutas locales controladas. Su denominador es distinto de las 331 funciones.

| Archivo | Aprobados |
|---|---:|
{results}

[Resultados por caso](Integracion.csv) · [Sesiones](Sesiones.csv) · [Historial de intentos](Intentos.csv) · [Pruebas de API del tutor](evidencias/pruebas-tutor.txt)

[Recibo de estudiante y tutor](evidencias/estudiante/conectada/recibo.json) · [Referencia tras recargar](evidencias/estudiante/conectada/2026-12-21T22-46-09-416Z-26652-f356555a/H23-recarga.jpg)

Se conservaron los intentos fallidos. La comprobación inicial de estudiante necesitó abrir el lienzo oculto en modo chat. En otra tanda cambiaron los archivos generados durante la ejecución. Se excluyó esa tanda aunque todos sus casos individuales terminaron correctamente. La prueba de acceso temporal detectó un aviso duplicado y pasó tras corregirlo. Las últimas ejecuciones válidas son las utilizadas para el total. Se contó una sola vez cada pareja de archivo y título en las últimas sesiones válidas. La selección se basó en los cambios de producto y sus consumidores. No se repitió cada prueba histórica del repositorio.

## Límites y reproducción

Este resultado mide cobertura de pruebas y preservación del comportamiento ejercitado. No certifica producción, todos los caminos posibles, el proveedor de identidad o de IA externo, ni conformidad WCAG completa. Los recorridos guiados ya conocían el producto. No permiten calcular una nueva tasa de éxito espontáneo, carga cognitiva o mejora del tiempo humano frente a la [línea base]({original}Informe.html). Las mediciones anteriores conservan su validez para las condiciones en que se obtuvieron.

Se trabajó en los dos repositorios locales con la rama codex/ux-daniela-20261221. Las huellas del código y los comandos de las pruebas se documentan en [Control.json](Control.json) y scripts/ux/continuidad/README.md del backend. El backend conserva su referencia anterior al submódulo hasta que se publique la revisión del frontend. No se desplegaron los cambios. [Manifiesto de este informe](SHA256.txt)
"""
    (out/'Informe.md').write_text(body,encoding='utf8')
    page=markdown.markdown(body,extensions=['tables'])
    style="""*{box-sizing:border-box}body{max-width:1070px;margin:0 auto;padding:32px 5%;color:#163134;font:17px/1.58 'Segoe UI',sans-serif}a{color:#006153;text-underline-offset:3px}h1,h2{line-height:1.18}h1{font-size:clamp(32px,4vw,49px);margin-block:24px}h2{margin:40px 0 15px;border-top:2px solid #35826d;padding-top:20px}li{margin-bottom:12px}table{border-collapse:collapse;font-size:15px;overflow-wrap:anywhere;width:100%}thead{background:#14393b;color:#fff;text-align:left}td,th{padding:10px;vertical-align:top;border-bottom:1px solid #c9d9d4}tbody tr:nth-child(even){background:#f1f6f3}p{overflow-wrap:anywhere}body{border-top:7px solid #57ab94}a:focus-visible{outline:3px solid #a74a00}@media(max-width:600px){td,th{padding:5px}table{font-size:14px}}@media print{a{color:#14393b}thead{color:#14393b}tr,h2{break-inside:avoid}h2{break-after:avoid}}"""
    (out/'Informe.html').write_text('<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Daniela · Informe de preservación</title><style>'+style+'</style><main>'+page+'</main></html>',encoding='utf8')
    panel=read(SCRIPTS/'panel.html')
    payload=json.dumps(dict(rows=list(rows.values()),changes=notes,types=modes,tests=len(checks),previous=original),ensure_ascii=False).replace('<','\\u003c')
    (out/'Continuidad.html').write_text(panel.replace('REPORT_DATA',payload),encoding='utf8')
    allfiles=sorted(f for f in out.rglob('*') if f.is_file() and f.name!='SHA256.txt')
    lines=[sha(f)+'  '+f.relative_to(out).as_posix() for f in allfiles]
    (out/'SHA256.txt').write_text('\n'.join(lines)+'\n',encoding='utf8')
    print(len(rows),'verificaciones',len(pending),'pendientes cubiertas',modes,len(checks),'integración',len(lines),'archivos')


if __name__=='__main__':
    args=collect()
    checks,runs=suites()
    report(*args,checks,runs,changes(args[0]),3510 if arg.preview else verify_old())
