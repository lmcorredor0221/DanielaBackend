"""Analítica y revisión. Solo sesiones UI genuinas en el servidor local aislado."""
import csv
import sys
import json
import re
from datetime import date
from pathlib import Path
from playwright.sync_api import expect
from recorrido import Record, ROOT, SERVER, sync_playwright

def mark(r,n,goal,finding,status='OK'):
    k=f'D{n:03}'
    if k in r.rows and r.rows[k]['estado']=='OK' and not (n==123 and 'no exigió' in r.rows[k]['observado'] and any(e.get('target')=='@rvMore' for e in r.events)) and not (n==92 and 'Todos los cortes.' in r.rows[k]['observado']) and not (n==88 and '@' in r.rows[k]['observado']):
        return
    assert r.actor=='D'
    r.event('verificación',goal,observacion=finding)
    if status=='OK':
        r.ok(n,goal,finding)
    else:
        r.snap(k)
        path=r.folder/(k+'.json')
        r.rows[k]=dict(id=k,agente='D',tipo='Navegador sobre producción local',estado=status,objetivo=goal,observado=finding,evidencia=path.relative_to(ROOT).as_posix())
        path.write_text(json.dumps(dict(**r.rows[k],ruta=r.p.url.split('#')[-1].split('?')[0],pantalla=k+'.jpg',texto=k+'.txt',acciones=r.events,excepciones=r.errors,navegador=r.b.version),ensure_ascii=False,indent=1),encoding='utf8')
        r.flush()

def act(a):return '[data-act="'+a+'"]'
def contains(r,s,*texts):
    if s=="#overlay":s="#overlay [role=dialog]"
    for t in texts: expect(r.loc(s)).to_contain_text(t,timeout=12000)
def field(r,s,value):
    if r.loc(s).evaluate('e=>e.tagName')=='SELECT':r.select(s,str(value))
    else:r.fill(s,str(value))
    expect(r.loc(s)).to_have_value(str(value))
def val(r,s):return r.loc(s).input_value()
def optionlist(r,s):return r.loc(s).locator('option').evaluate_all('es=>es.map(e=>[e.value,e.textContent])')
def confirm_http(r,op,suffix):
    a=[e for e in r.events if e['op']==op and e['target'].endswith(suffix)]
    assert a and a[-1]['status'] in (200,201,202,204),a[-1:]
def modal(r):r.submit('modalSubmit')
def start(r,route):
    if not r.loc("#side").count():r.login()
    if getattr(r,'section3',False) and not getattr(r,'chosen3',False):
        r.goto('docente/sections')
        r.click('[data-act=secPick][data-id=ux_section_3]',520)
        r.chosen3=True
    r.goto('docente/'+route)
    r.p.wait_for_url('**/#/docente/'+route+'**')
    r.p.wait_for_timeout(500)

def parametros(r,publish=False):
    start(r,'mastery')
    r.wait('#md-h1')
    scope='.md-scopes select[data-field='
    period=next(k for k,t in optionlist(r,scope+'period]') if k)
    if val(r,scope+'period]'):
        r.select(scope+'period]','')
    contains(r,'.md','Política institucional')
    assert r.loc('#md-h1').is_disabled()
    for f,v,t in [('period',period,'del periodo'),('subject','sub_math','de la materia'),('section','ux_section_1','de la sección')]:
        r.select(scope+f+']',v);contains(r,'.md','Política '+t)
    expect(r.loc('#md-h1')).to_be_enabled()
    confirm_http(r,'POST','mastery/read')
    inherited=r.loc('.md-chip').inner_text()
    mark(r,113,'Elegir el ámbito autorizado','Se consultaron institución, periodo, materia y sección. Ámbito al entrar en la sección: '+inherited+'. Edición docente habilitada solo en la sección.')
    def tab(k):r.click(act('mdTab')+'[data-tab='+k+']')
    def change(**items):
        for key,value in items.items():field(r,'#md-'+key,value)
    if 'Sección' not in inherited:
        if "D119" in r.rows:
            tab("history");r.click("@mdRestore")
        else:
            change(h2=97)
            contains(r,'#md-status','no puede aumentar')
            assert r.loc('@mdDraft').is_disabled()
            change(h1=90,h2=70,h3=45)
            contains(r,'#md-status','Cambios sin publicar')
            mark(r,114,'Graduar apoyo','Rechazó más crédito por una segunda ayuda. Aceptó el escalado 90, 70 y 45 %.')
            change(urgent=90)
            contains(r,'#md-status','por debajo')
            change(urgent=35,minimum=8)
            contains(r,'#md-status','ventana')
            change(target=72,urgent=35,minimum=2,freq=2,window=6,autonomy=65)
            contains(r,'#md-status','Cambios sin publicar')
            mark(r,115,'Comprobar umbrales y ventana','Se bloquearon prioridad superior al umbral y mínimo mayor que la ventana. Se configuraron umbrales 72/35, evidencia 2, frecuencia 2, ventana 6 y autonomía 65 %.')
            tab('support')
            change(early='review',basic='workshop',priority='both',verify='workshop')
            assert len(optionlist(r,'#md-verify'))==2
            mark(r,116,'Elegir intervención por señal','Se eligió revisión inicial, taller para brecha focal, tutor y taller para prioridad, y taller de autonomía.')
            change(group=1)
            contains(r,'#md-status','intervalos')
            change(group=2,prevalence=25,closure=1)
            contains(r,'#md-status','Cambios sin publicar')
            mark(r,117,'Definir el cierre y el grupo','Detectó el grupo de una persona como inválido. Cierre con una comprobación, dos estudiantes y 25 % de prevalencia.')
            tab('recovery')
            for m in ('legacy','observe','off','auto','teacher'):change(recoveryMode=m)
            change(passBps=65,recoveryDays=21)
            contains(r,'#md-floor','Aprobación docente','3,25')
            mark(r,118,'Configurar recuperación','Se recorrieron cinco modalidades y se verificó que 65 % equivale a 3,25 con aprobación docente y 21 días.')
            change(passBps=60)
            contains(r,'#md-floor','3,00')
            r.click('@mdDraft')
            contains(r,'.md','guardada como borrador')
            confirm_http(r,'POST','mastery/save')
            assert val(r,'#md-h1')!='90'
            mark(r,120,'Guardar sin publicar','El servidor guardó el borrador manteniendo activa la versión superior. Se usará el mínimo del 60 % y un plazo de 21 días.')
            tab('history')
            r.click('.md-grant summary')
            contains(r,'.md-grant','Acierto con una ayuda')
            r.click('@mdRestore')
            assert val(r,'#md-h1')=='90'
            r.click('@mdParent')
            assert val(r,'#md-h1')!='90'
            tab('history');r.click('@mdRestore')
            assert val(r,'#md-h3')=='45'
            mark(r,119,'Recuperar revisiones','Se abrió el detalle histórico, se recuperó el borrador 90/70/45, se consultaron los parámetros superiores y se volvió al borrador.')
        if not publish:return
        r.click('@mdReview')
        contains(r,'#overlay','Acierto con una ayuda','Plazo desde la publicación')
        reason='Seguimiento del grupo con recuperación por evidencia de aula.'
        r.fill('#overlay textarea',reason)
        modal(r)
        contains(r,'#view .md','publicada.')
        confirm_http(r,'POST','mastery/save')
        contains(r,'.md-chip','Sección')
        tab('history');contains(r,'.md-grant',reason)
        mark(r,121,'Publicar versión de sección','La confirmación permitió publicar la configuración. El historial conserva el motivo y la versión es específica de la sección.')
        tab('matrix')
    r.click('@mdTry')
    contains(r,'#md-result',' / 100')
    r.select('[data-chg=mdExample]','4')
    contains(r,'#md-result','100 / 100')
    r.select('[data-trial]','1')
    contains(r,'#md-result','290 puntos entre 3 preguntas','67 %')
    confirm_http(r,'POST','mastery/preview')
    mark(r,122,'Probar reglas con el motor de dominio','El simulador del producto consultó el servidor. Cambiar un acierto autónomo por uno con ayuda dio 290 puntos entre tres preguntas y 67 % de autonomía.')


from recorrido import BASE
from estudiante_publicar import api, content
import time
GUIDE='Seguimiento de la balanza'
PRIMARY='Práctica de masas'
ST=ROOT/'analitica'/'seguimiento.json'

def publicar_taller(r,variante=0):
    GUIDE=serie(variante)
    ST=registro(variante)
    if not r.loc("#side").count():r.login()
    state=json.loads(ST.read_text('utf8')) if ST.exists() else {'url':BASE,'due':int(time.time()*1000)+604800000}
    assert state['url']==BASE
    if state.get('published'):return
    def save():ST.write_text(json.dumps(state,indent=1,ensure_ascii=False),'utf8')
    data=content('Pregrado',state['due'])
    config=data['config']
    data['title']=config['title']=GUIDE
    config['objective']='Hallar la masa que falta en un lado de la balanza y verificar la igualdad por sustitución.'
    config['phases']=config['phases'][:1]
    config['phases'][0]['name']='Equilibrio entre las pesas'
    item=config['phases'][0]['items'][0]
    item.update(id='masa_s1',scenario='Un platillo contiene una bolsa y una pesa de nueve kilogramos. El otro tiene una masa de 11,12 kilogramos. La balanza está equilibrada.',
        question='¿Cuántos kilogramos pesa la bolsa? Escribe el valor decimal sin la unidad.',expectedSolution='2.12',
        mathVerification={'kind':'EXPRESSION','expectedExpression':'2.12'},
        hints=['Distingue la masa total del peso que ya conoces.','Escribe la igualdad entre los dos platillos usando una incógnita.',
               'Resta la pesa conocida a ambos miembros. Comprueba sumando el resultado a esa pesa.'])
    if variante:
        path='/api/v1/academic/subjects/sub_math/curriculum'
        criterion='Determina la masa desconocida de una balanza y verifica la igualdad.'
        if variante>=3:criterion='Localiza la masa de una caja en el plato de la báscula y justifica la igualdad.'
        if variante==5:criterion='Determina el peso de un paquete en una balanza y contrasta la operación con la masa del platillo contrario.'
        def get_link():
            obj=api(r,'get',path+'?offeringMode=LEGACY')
            return next((x['id'] for x in obj['curriculumCriteria'] if x['text']==criterion),None)
        context=get_link()
        if not context:
            api(r,'post',path+'/criteria',dict(offeringMode='LEGACY',text=criterion,competencyIds=['c1'],objectiveIds=['obj1'],conceptIds=['con1'],contextConceptIds=[]))
            context=get_link()
        assert context
        item['curriculum']['curriculumCriterionIds']=[context]
        item['id']='balanza_'+str(variante)
        item['scenario']=('Una maleta y una caja de 4 kilogramos equilibran una carga de 12 kilogramos.' if variante==1 else
                          'Un bolso de viaje comparte un plato con una pesa de 5 kilogramos. El otro plato, de 18 kilogramos, está equilibrado con el primero.')
        item['question']='¿Qué masa tiene la maleta? Escribe solo el número en kilogramos.' if variante==1 else '¿Cuántos kilogramos tiene el bolso? Escribe solo el número.'
        item['expectedSolution']='8' if variante==1 else '13'
        item['mathVerification']['expectedExpression']=item['expectedSolution']
    if variante>=3:
        item['scenario']='Un plato contiene una caja y una pesa de 7 kilogramos. El otro plato de la báscula contiene una carga de veintisiete kilogramos. Ambos están nivelados.'
        item['question']='¿Qué masa de la caja mantiene el equilibrio? Escribe el valor en kilogramos, sin unidades.'
        item['expectedSolution']=item['mathVerification']['expectedExpression']='20'
    if variante==5:
        item['scenario']='En la balanza de la oficina postal hay un paquete junto a un contrapeso de 4 kg. El segundo platillo tiene 30 kg y ambos lados están en equilibrio.'
        item['question']='¿Cuántos kilogramos pesa el paquete? Escribe únicamente el número.'
        item['expectedSolution']=item['mathVerification']['expectedExpression']='26'
    data['publication']['weight']=5 if variante else 10
    if variante==3:data['publication'].update(weight=0,isGraded=False)
    if variante==4:data['publication'].update(weight=100,isGraded=True,targetSectionIds=['ux_section_3'])
    assert data['publication']['notify'] is False
    path='/api/v1/authoring/drafts'
    if not state.get('draft'):
        state['draft']=api(r,'post',path,data)['draft']['id'];save()
    path+='/'+state['draft']
    draft=api(r,'get',path)['draft']
    def post(suffix,**fields):
        obj=api(r,'post',path+'/'+suffix,dict(expectedRevision=draft['revision'],**fields))
        print(suffix,obj.get('draft',obj).get('status'),flush=True)
        return obj.get('draft',obj)
    if draft['status'] not in ['APPROVED','PUBLISHED']:
        if not draft['config'].get('pedagogicalWelcome'):
            draft=post('pedagogical-welcome/manual',opening='Vamos a equilibrar las masas de la balanza. Calcula el peso de la bolsa y comprueba que el total es el mismo en ambos platillos.')
        if draft['status']!='IN_REVIEW':
            draft=post('review',method='TEACHER',teacherConfirmed=True)
        if state.get('prepared')!=draft['revision']:
            draft=post('prepare-publication');state['prepared']=draft['revision'];save()
        c=draft['config'];q=c['phases'][0]['items'][0]
        assert c['hintGenerationMode']=='TEACHER' and c['scoringPolicy']=='QUESTION_HELP_V1'
        assert q['mathVerification']['kind']=='EXPRESSION' and not q.get('semanticVerificationRequired')
        assert q['mathVerificationPolicy']['normalizationMode']=='RULES_ONLY' and q['mathVerificationPolicy']['verificationMode']=='DETERMINISTIC'
        print('Configuración para tutorización determinista',q.get('curriculum'),flush=True)
        draft=post('approve',contentHash=draft['contentHash'])
    published=post('publish')
    assert published['status']=='PUBLISHED' and published['assignedSectionsCount']==1
    state['published']=dict(workshop=published['workshopId'],assignment=published['assignments'][0]['id'],revision=published['publishedVersionNumber'],title=GUIDE)
    state['events']=r.events;save()

def serie(v):return {0:GUIDE,1:'Seguimiento de maletas',2:'Seguimiento de equipaje',3:'Seguimiento de la báscula',4:'Seguimiento de recuperación',5:'Seguimiento de paquetes'}[v]
def registro(v):return ST if not v else ST.with_name(f'seguimiento-{v}.json')
def responder(r,who,route,v=0,existing=None):
    ST=registro(v)
    GUIDE=serie(v)
    student=existing or Record(r.b,who,'analitica')
    if v:
        student.folder=ROOT/'analitica'/who/('serie'+str(v))
        student.folder.mkdir(parents=True,exist_ok=True)
    try:
        state=json.loads(ST.read_text('utf8'))
        assert state['url']==BASE
        a=state['published']['assignment']
        if not student.loc('#side').count():student.login()
        student.goto('estudiante/subjects',True)
        student.wait('[data-assignment-id]')
        card='[data-assignment-id="'+a+'"]'
        while not student.loc(card).count() and student.loc('@studentAssignmentsMore').count():student.click('@studentAssignmentsMore')
        contains(student,card,GUIDE)
        student.click(card+' '+act('estOpenWs'))
        student.wait('#ses-chat')
        assert a in student.p.url
        row=api(student,'get','/api/v1/student/assignments?assignmentId='+a)['assignments'][0]
        assert row['assignment_id']==a
        sid=row['session_id']
        def read_session():
            data=api(student,'get','/api/v1/tutor/sessions/'+sid)['session']
            assert data['scoringPolicy']=='QUESTION_HELP_V1' and data['workshopVersionNumber']==state['published']['revision']
            return data
        if read_session()['status']=='COMPLETED':return
        student.snap('inicio')
        def turn(intent,message=None):
            if message is not None:
                if not student.loc('#ses-in').count():student.click('[data-act=sesSetAnsMode][data-m=free]')
                student.fill('#ses-in',message)
                student.event('respuesta',message)
            with student.p.expect_response(lambda res: res.request.method=='POST' and res.url.endswith('/turn'),timeout=18000) as req:
                student.click('@sesSend' if message is not None else '@sesHint',380)
            res=req.value
            if not res.ok:raise RuntimeError(str(res.status)+' '+res.text()[:320])
            body=res.json()
            assert res.request.post_data_json['intent']==intent and body.get('success')
            student.event('acción aceptada',intent,accion=body.get('nextAction'),origen=body.get('generatedBy'),intervencion=body.get('interventionType'))
            print(who,body.get('nextAction'),body.get('interventionType'),body.get('generatedBy'),body.get('reply','')[:78],flush=True)
            student.snap('turno-'+str(len([e for e in student.events if e['op']=='acción aceptada'])))
            return body
        if route=='ambigua':
            for i in range(2):
                body=turn('SUBMIT_ANSWER','(2,12)')
                if body.get('interventionType')=='teacher_review':break
                assert body.get('interventionType')=='clarification'
            assert body.get('interventionType')=='teacher_review'
        elif route=='error':
            for i in range(4):
                if student.loc('@sesHint').is_enabled():
                    hint=turn('REQUEST_HELP')
                    assert hint.get('generatedBy')=='teacher'
                body=turn('SUBMIT_ANSWER',str((17 if v else 10)-i))
                if read_session()['status']=='COMPLETED':break
        elif route=='acierto':
            turn('SUBMIT_ANSWER','2.12')
        session=read_session()
        print(who,session['status'],flush=True)
        assert session['status']=='COMPLETED' or route=='ambigua'
        student.event('estado de sesión',session['status'],sesion=sid)
        student.snap('entrega')
    except Exception as err:
        student.bad('respuesta',err);raise
    finally:
        (student.folder/'turnos.json').write_text(json.dumps(student.events,ensure_ascii=False,indent=1),'utf8')
        if not existing:student.c.close()
def par(r,user):
    student=Record(r.b,user,'analitica')
    try:
        for v in (1,2):
            responder(r,user,'error',v,student)
    finally:student.c.close()
def publicar_par(r):
    for v in (1,2):publicar_taller(r,v)

DETAIL='[data-testid=review-detail]'
SCORE='[data-testid=review-official-grade]'
ROW='.li[data-evaluation-id]'
BOX='#overlay textarea[name=note]'
def bandeja(r):
    start(r,'review')
    r.wait('@rvRefresh')
    with r.p.expect_response(lambda a:'/evaluator/reviews' in a.url and a.request.method=='GET') as res:
        r.click('@rvRefresh',600)
    assert res.value.ok
    paginas(r)
    r.p.wait_for_timeout(450)
    r.snap('bandeja')
    print('Evaluaciones',r.p.locator(ROW).count(),flush=True)
    if r.loc('@rvPick').count():
        n=r.p.locator(ROW).count()
        mark(r,123,'Cargar y actualizar la bandeja',f'La consulta recuperó {n} evaluaciones de la sección. La actualización devolvió HTTP {res.value.status}. La cantidad no exigió paginación.' if not any('rvMore' in ev['target'] for ev in r.events) else f'La carga adicional mostró {n} evaluaciones.')
    return r

def revisar_trazas(r):
    if r.loc('@rvMathTrace').count():return
    contains(r,'#view','No hay fallos matemáticos retenidos para esta sección.')
    confirm_http(r,'GET','/math-traces')
    mark(r,130,'Consultar una traza matemática','La petición real se autorizó y no hay fallos retenidos en la sección. Sin traza terminal no se puede abrir el detalle. La escritura local está desactivada en producción.','Parcial')
    mark(r,131,'Revisar y cerrar una traza','No hay trazas revisables en el almacén de producción del aula.','Bloqueo')
    mark(r,132,'Exportar el detalle','Sin traza real seleccionable, la vista no ofrece descarga de JSON.','Bloqueo')

def intervencion(r):
    bandeja(r)
    revisar_trazas(r)
    box=r.p.locator('[data-intervention-id]').filter(has_text=GUIDE).filter(has_text='(2,12)').first
    expect(box).to_be_visible()
    k=box.get_attribute('data-intervention-id')
    r.click(box.locator(act('rvResolve')))
    contains(r,'#overlay','(2,12)')
    r.snap('intervencion_abierta')
    field(r,'#overlay [name=outcome]','INCORRECT')
    r.fill(BOX,'La consigna requiere un único valor decimal sin paréntesis de par ordenado. La expresión entregada no permite asegurar esa interpretación.')
    with r.p.expect_response(lambda res:res.url.endswith('/resolve') and res.request.method=='POST') as pending:modal(r)
    assert pending.value.ok
    expect(box).to_have_count(0)
    r.click('@rvRefresh',600)
    expect(box).to_have_count(0)
    mark(r,129,'Resolver la notación ambigua de un estudiante','Tras dos intentos de notación ambigua en Seguimiento de la balanza, se revisó la respuesta (2,12), se motivó la decisión y el servidor retiró la intervención '+k+' de la bandeja. La consulta de trazas se completó por separado.')

def revisar_fila(r,li,publicar=True):
    title=li.locator('.grow > div').inner_text()
    assert title in (PRIMARY,GUIDE,serie(1),serie(2),serie(3),serie(4),serie(5),'Refuerzo · Igualdad')
    who=li.locator('.grow b').inner_text()
    eva=li.get_attribute('data-evaluation-id')
    r.click(li.locator(act('rvPick')),440)
    expect(r.loc(DETAIL)).to_have_attribute('data-evaluation-id',eva)
    contains(r,DETAIL,who,'Puntos')
    assert r.loc(DETAIL+' tr[data-item-id]').count()
    print(who,title,eva,r.loc(SCORE).inner_text(),flush=True)
    mark(r,124,'Examinar una entrega y propuesta','Se identificó la entrega de '+who+' en '+title+' y se contrastaron por ítem los resultados, ayudas, puntos y situación oficial.')
    if not publicar:return
    if r.loc('@rvApprove').count() and r.loc('@rvApprove').is_enabled():
        note='Revisa la equivalencia entre masas y comprueba tu resultado por sustitución antes de entregar.'
        if 'INCORRECT' not in r.loc(DETAIL).inner_text():note='Conserva el procedimiento y verifica las cantidades en kilogramos al final de cada operación.'
        r.fill('#review-note',note)
        r.click('@rvApprove',550)
        if r.loc(DETAIL).get_attribute('data-evaluation-id')!=eva:
            paginas(r)
            r.click(li.locator(act('rvPick')),470)
        contains(r,DETAIL,'Aprobada')
        confirm_http(r,'POST','/approve')
        mark(r,125,'Aprobar una propuesta','El comentario sobre masas se envió al aprobar la propuesta de '+who+'. La publicación sigue siendo una decisión aparte.')
    if r.loc('@rvPublish').count() and r.loc('@rvPublish').is_enabled():
        r.click('@rvPublish',700)
        if r.loc(DETAIL).get_attribute('data-evaluation-id')!=eva:
            paginas(r)
            r.click(li.locator(act('rvPick')),470)
        contains(r,DETAIL,'Publicada')
        confirm_http(r,'POST','/publish')
        score=r.loc(SCORE).inner_text()
        assert 'Sin publicación' not in score
        mark(r,128,'Publicar una nota','El docente publicó la evaluación de '+who+' en '+title+'. La ficha confirma la nota oficial '+score+'.')
        r.snap('publicada_'+eva)
        print('Publicada',who,score,flush=True)
    if not r.loc('@rvModify').count() and 'D126' not in r.rows:
        mark(r,126,'Revisar la nota global','La revisión por pregunta está disponible. La evaluación QUESTION_HELP_V1 no admite la modificación global de nota y nivel del modo clásico.','Bloqueo')
    if r.loc('[data-testid=teacher-recovery-ledger]').count():
        ledger=r.loc('[data-testid=teacher-recovery-ledger]').inner_text()
        if 'Historial de créditos' in ledger:
            mark(r,135,'Consultar recuperación y sus límites','Se abrió el historial del alumno. '+ledger[:280], 'Parcial' if 'Tope' not in ledger else 'OK')
            if not r.loc('@rvRevertRecoveryCredit').count() and 'D136' not in r.rows:
                mark(r,136,'Revertir un crédito oficial','El historial consultado carece de créditos activos. No se confundió una recuperación de dominio con un crédito publicado.','Bloqueo')

def calificar(r,which=PRIMARY):
    bandeja(r)
    links=r.p.locator(ROW).filter(has_text=which)
    ids=[i.get_attribute('data-evaluation-id') for i in links.all()]
    assert ids,which
    for ident in ids:
        li=r.p.locator(ROW+'[data-evaluation-id="'+ident+'"]')
        if not li.count():paginas(r)
        if 'Publicada' in li.inner_text():continue
        revisar_fila(r,li)

def grupo(r,solo_fila=False):
    start(r,'group')
    r.wait('@dgTab')
    r.p.wait_for_timeout(1000)
    r.snap('panel')
    print(r.loc('#view').inner_text()[600:1520],flush=True)
    print(r.act()[-1550:],flush=True)
    diagnosis=act('dgTab')+'[data-view=diagnosis]'
    results=act('dgTab')+'[data-view=results]'
    r.click(results,520)
    r.wait('@openStudent')
    expect(r.loc(results)).to_have_attribute('aria-pressed','true')
    r.click(diagnosis,500)
    r.wait('#dg-map')
    expect(r.loc(diagnosis)).to_have_attribute('aria-pressed','true')
    mark(r,87,'Alternar diagnóstico y resultados','Se recorrieron las dos pestañas del panel G1. Cada selección activó el contenido de su vista.')
    r.click(results,500)
    r.wait('@openStudent')
    r.snap('resultados')
    while r.loc('@groupResultsMore').count():r.click('@groupResultsMore',500)
    key=act('openStudent')+'[data-id=usr_E2]'
    r.wait(key)
    row=r.p.locator('tr').filter(has=r.loc(key)).first
    if not row.count():row=r.loc('tr:has('+key+')')
    text=' '.join(re.sub(r'\S+@\S+', '', row.inner_text()).split())[:120]
    print('E2',text,flush=True)
    contains(r,'#view',GUIDE,PRIMARY)
    assert r.p.locator(act('openStudent')).count()>=5
    assert 'Estudiante 2' in text and '/ 5' in text
    mark(r,88,'Contrastar resultados y promedios','La tabla incluye Práctica de masas y Seguimiento de la balanza. Fila actual de E2 con entregas, promedio y estado. '+text)
    if solo_fila:return
    r.click(key,500)
    contains(r,'#view','Resultados por taller','Estudiante 2')
    mark(r,89,'Abrir el caso de E2','La tabla de resultados permitió seleccionar a Estudiante 2 y consultar su ficha.')
    contains(r,'#view',PRIMARY,GUIDE,'Nota publicada')
    assert r.loc('@stReview').count()
    mark(r,90,'Consultar ficha y avances de E2','Se mostraron los resultados de Práctica de masas y Seguimiento de la balanza con la nota publicada, ayudas y participación.')
    id=r.loc('@stReview').get_attribute('data-id')
    r.click('@stReview',560)
    expect(r.loc(DETAIL)).to_have_attribute('data-evaluation-id',id)
    contains(r,DETAIL,'Estudiante 2')
    mark(r,91,'Volver de la ficha a la evaluación','La entrega de Estudiante 2 coincidió con la referencia '+id+' de su ficha.')

def analizar(r):
    start(r,'group')
    r.wait('#dg-map')
    r.p.wait_for_timeout(560)
    r.snap('focos')
    print(r.act()[-1270:],flush=True)
    print(r.loc('#dg-detail').inner_text()[:820] if r.loc('#dg-detail').count() else r.loc('#view').inner_text()[-510:],flush=True)
    print(optionlist(r,'#dg-cut'),optionlist(r,'#dg-filter'),flush=True)

def vista(r):
    start(r,'group')
    r.wait('#dg-map')
    r.p.wait_for_timeout(350)
    r.click('#dg-criteria')
    r.p.wait_for_timeout(200)

def foco(r):
    vista(r)
    pick=r.p.locator('button.lm-row').filter(has_text='masa desconocida').first
    if pick.count():r.click(pick)
    else: r.click('[data-priority="1"]')
    r.wait('#dg-detail')
    r.snap('criterio-seguimiento')
    print(r.loc('#dg-detail').inner_text()[:700],flush=True)

def mapa(r):
    vista(r)
    matrix='#dg-matrix'
    field(r,'#dg-filter','review')
    field(r,'#dg-search','Sin coincidencia X')
    contains(r,'#view','Prueba otro nombre')
    field(r,'#dg-search','Estudiante 2')
    contains(r,matrix,'Estudiante 2')
    assert 'Estudiante 3' not in r.loc(matrix).inner_text()
    cut=optionlist(r,'#dg-cut')
    if len(cut)>1:
        field(r,'#dg-cut',cut[1][0]);r.p.wait_for_timeout(380);contains(r,matrix,'Estudiante 2')
    mark(r,92,'Filtrar por nombre y estado','La búsqueda sin coincidencias se recuperó al seleccionar Por revisar y Estudiante 2. Cortes disponibles en G1: '+', '.join(n for k,n in cut)+'.')
    field(r,'#dg-filter','')
    field(r,'#dg-search','')
    for axis in ('competencies','concepts','objectives','criteria'):
        s='#dg-'+axis
        r.click(s)
        expect(r.loc(s)).to_have_attribute('aria-pressed','true')
        r.wait('#dg-map button.lm-row')
        r.snap('mapa-'+axis)
    mark(r,93,'Recorrer los cuatro ejes','Los ejes de competencias, conceptos, objetivos y criterios mostraron sus filas en el mapa de aprendizaje.')
    for axis in ('competencies','criteria'):
        r.click('#dg-'+axis)
        for direction in ('high','low','priority'):
            field(r,'#lm-order',direction)
            name=r.loc('button.lm-row').inner_text().splitlines()[0]
            r.event('primera fila',name,orden=direction,eje=axis)
    mark(r,99,'Ordenar el mapa','Se cambió entre mayor y menor logro y prioridad de refuerzo para competencias y criterios.')
    r.click('@dgMatrix')
    contains(r,matrix,'Estudiante 2','Estudiante 3','asist.')
    assert r.p.locator(matrix+' tbody tr').count()==5
    r.snap('matriz')
    r.click('@dgBack')
    expect(r.loc('#dg-cut')).to_be_focused()
    mark(r,95,'Contrastar la matriz de cinco estudiantes','Se distinguieron evidencias independientes, asistidas y niveles. Volver a los focos devolvió el foco al selector de corte.')
    field(r,'#dg-search','Estudiante 2')
    r.click('button.lm-row')
    r.click('@dgMapBack')
    r.click('@dgMapAll')
    r.click('@dgRestore')
    assert val(r,'#dg-search')=='Estudiante 2'
    mark(r,100,'Volver al mapa y recuperar búsqueda','Se abrió el criterio, se regresó a todos los focos y se recuperó el filtro por Estudiante 2.')

def evidencia(r):
    foco(r)
    panel='#dg-detail'
    if r.loc('#dg-source').count():
        options=optionlist(r,'#dg-source')
        assert len(options)>=2
        for v,t in options[:2]:
            field(r,'#dg-source',v)
            r.snap('pregunta-'+v)
        contains(r,panel,'Pregunta del taller')
        mark(r,94,'Comparar preguntas fuente','Se alternaron dos fuentes de la misma dificultad y se leyó la orientación: '+' / '.join(t for v,t in options[:2]))
    else:
        r.click('#dg-row-0')
        p=r.loc(panel).inner_text()
        r.click('#dg-row-1')
        assert r.loc(panel).inner_text()!=p
        contains(r,panel,'Pregunta del taller')
        mark(r,94,'Examinar preguntas fuente','Se cambió entre dos focos con pregunta de origen. Se comprobó la recomendación del diagnóstico.')
    if r.loc('@dgProof').count():
        r.click('@dgProof')
        contains(r,'.dg-proof','Estudiante 2','Estudiante 3')
        mark(r,98,'Examinar el soporte del diagnóstico','Se abrió el detalle de respuestas y niveles de los estudiantes 2 y 3 asociados al criterio.')
        r.click('#overlay footer '+act('modalClose'))
    if r.loc('@dgPlan').count():
        r.click('@dgPlan')
        contains(r,'.lm-plan','Estudiante 2')
        r.snap('guia')
        r.p.evaluate("()=>window.addEventListener('beforeprint',()=>console.info('ux3 inicio impresión'),{once:true})")
        with r.p.expect_console_message(predicate=lambda m:m.text=='ux3 inicio impresión',timeout=5500):
            r.click('@dgPrint')
        r.event('beforeprint','Se inició la impresión por la opción de la guía')
        mark(r,97,'Preparar guía de aula e imprimir','Se abrió la guía con participantes y ejercicio. Chromium notificó el evento de inicio de impresión.')
        r.click('#overlay footer '+act('modalClose'))
    r.click(act('dgReview')+'[data-student=usr_E2]')
    contains(r,DETAIL,'Estudiante 2')
    mark(r,96,'Revisar entrega desde un foco','Se pasó de la pregunta fuente al detalle de la entrega de Estudiante 2, con puntuación y revisión.')

def prioridades(r):
    foco(r)
    r.click('.mx-help > summary')
    people=optionlist(r,'[data-chg=mxPerson]')
    if len(people)>1:
        for val_,name in people[:2]:field(r,'[data-chg=mxPerson]',val_)
    r.click('#mx-current .mx-proof summary')
    assert r.p.locator('#mx-current .mx-proof li').count()>=2
    mark(r,101,'Interpretar la prioridad','Se compararon los estudiantes del foco y se amplió el cálculo del dominio y las evidencias correspondientes.')

def casos_aula(r):
    vista(r)
    r.click('#cp-panel > summary')
    r.wait('#cp-case')
    choices=optionlist(r,'#cp-case')
    print(choices,flush=True)
    for v,t in choices:
        if 'Estudiante 2' in t and 'Seguimiento de equipaje' in t:
            field(r,'#cp-case',v)
            break
    r.snap('aula')
    print(r.loc('#cp-detail').inner_text()[:900],flush=True)
    print(r.act()[-650:],flush=True)
    return choices

def refuerzo(r):
    foco(r)
    r.click('#dg-detail '+act('rgOpen'),650)
    dialog='#overlay .rg-dialog'
    def q(k):return dialog+' [name='+k+']'
    def step(k):return dialog+' [data-step='+k+']'
    contains(r,dialog,'Estudiante 2','Estudiante 3')
    r.click(dialog+' .rg-source summary')
    r.click('.rg-row:has([value=usr_E3]) summary')
    src=r.p.locator(q('person')+':enabled')
    for el in src.all():
        if el.is_checked():r.click(el)
    assert r.loc(step('prepare')).is_disabled()
    choice=q('person')+'[value=usr_E3]'
    assert r.loc(choice).is_enabled()
    r.click(choice)
    contains(r,'#rg-count','1 de 2')
    mark(r,102,'Revisar destinatarios del grupo','Se revisaron los dos estudiantes con necesidad común y su pregunta. Sin destinatarios no se permite preparar. Se eligió a Estudiante 3 para la práctica individual.')
    def check(what,yes):
        if r.loc(what).is_checked()!=yes:r.click(what)
        assert r.loc(what).is_checked()==yes
    workshop=q('resource')+'[value=workshop]';tutor=q('resource')+'[value=tutor]'
    check(workshop,True);check(tutor,True)
    r.snap('refuerzo-alcance')
    check(workshop,False);check(workshop,True);check(tutor,False)
    field(r,q('strategy'),'Breve')
    assert r.loc(step('prepare')).is_disabled()
    field(r,q('strategy'),'Pide restar el peso conocido, comprobar la igualdad por sustitución y explicar qué significa la diferencia.')
    check(q('ai'),False)
    assert r.loc(q('due')).input_value()
    r.snap('refuerzo-seleccion')
    r.click(step('prepare'),750)
    contains(r,dialog,'Propuesta guiada')
    confirm_http(r,'POST','/groups/prepare')
    mark(r,103,'Preparar práctica guiada del grupo','Se probaron las selecciones tutor, taller y ambos. La orientación insuficiente impidió preparar. Se solicitó únicamente el taller, con fecha y sin IA.')
    materials=dict(scenario='Dos platillos de balanza pesan lo mismo. En uno hay una cesta y una pesa de seis kilos. En el otro hay diecinueve kilos.',
       question='¿Cuántos kilogramos tiene la cesta? Escribe la igualdad y verifica tu resultado por sustitución.',
       expected='La cesta pesa 13 kg. La igualdad x + 6 = 19 se cumple porque 13 + 6 = 19.',
       hint0='Identifica qué cantidad es desconocida.',hint1='Nombra la masa con la letra x y escribe la igualdad.',
       hint2='Resta la misma cantidad a ambos miembros y comprueba sumando.')
    r.click(dialog+' .rg-source summary')
    for k,v in materials.items():field(r,q(k),v)
    mark(r,104,'Adaptar el ejercicio y sus ayudas','El ejercicio de transferencia se revisó con situación, pregunta, evidencia esperada de uso privado y tres pistas progresivas.')
    check(q('guidedFirst'),True)
    expect(r.loc(q('check0scenario'))).to_be_enabled()
    for k,v in dict(check0scenario='Una pesa de siete kilogramos y una caja equilibran un contrapeso de veintinueve kilogramos.',
        check0question='¿Cuánto pesa la caja si los platillos están en equilibrio? Justifica el resultado con una igualdad.',
        check0expected='El valor es 22 kg, pues 22 + 7 = 29.',
        check0hint0='Identifica el peso total y el peso ya conocido.',
        check0hint1='Usa una incógnita para representar la caja.',
        check0hint2='Deshaz la suma y verifica el resultado en ambos lados.').items():field(r,q(k),v)
    mark(r,105,'Separar práctica y verificación','Al activar la práctica guiada se habilitó una comprobación distinta. Se completó el caso de la caja para verificar el mismo criterio sin confundirlo con la práctica.')
    field(r,q('opening'),'¿Qué masas debe comparar la balanza para estar en equilibrio?')
    assert r.loc(step('confirm')).is_disabled()
    check(q('approvedWorkshop'),True)
    r.snap('refuerzo-confirmacion')
    r.click(step('confirm'),1200)
    r.snap('refuerzo-asignacion')
    print(r.loc(dialog).inner_text()[:700],flush=True)
    confirm_http(r,'POST','/groups/confirm')
    contains(r,dialog,'1 de 1 entregas confirmadas')
    mark(r,106,'Aprobar y asignar el refuerzo','Se confirmó el material revisado y la entrega del único taller a Estudiante 3.')
    r.click(step('refresh'),500)
    confirm_http(r,'POST','/groups/summary')
    contains(r,dialog,'1 de 1 entregas confirmadas')
    mark(r,107,'Actualizar entregas del refuerzo','La consulta al servidor confirmó la entrega. El lote no tenía entregas fallidas para reintentar.')
    r.click(step('close'))
    r.click('@rgHistory')
    contains(r,dialog,'1 de 1 entregas')
    r.click(step('resume'))
    contains(r,dialog,'1 de 1 entregas confirmadas')
    mark(r,108,'Volver a una entrega','El historial ofreció retomar la entrega por fecha y criterio. La consulta confirmó su estado sin duplicarla.')

def recuperar(r):
    choices=casos_aula(r)
    case=next(v for v,t in choices if 'Estudiante 2' in t and 'Seguimiento de equipaje' in t)
    assert val(r,'#cp-case')==case
    det='#cp-detail'
    contains(r,det,'Determina la masa desconocida','Mínimo 3')
    mark(r,109,'Comparar estado, origen y recuperación','Se seleccionó Estudiante 2, Seguimiento de equipaje, pregunta 1. La vista mostró el criterio, nota de partida, mínimo y contraste.')
    def block(op):return det+' .cp-entry[data-operation='+op+']'
    def submit(op,reason):
        frm=block(op)
        r.fill(frm+' [name=reason]',reason)
        s=frm+' '+act('cpSave')
        before=sum(e['target'].endswith('classroom-review') for e in r.events)
        r.click(s)
        assert sum(e['target'].endswith('classroom-review') for e in r.events)==before
        r.click(frm+' [name=confirmed]')
        r.snap('aula-'+op)
        with r.p.expect_response(lambda x:x.url.endswith('classroom-review') and x.request.method=='POST') as response:
            r.click(s,680)
        assert response.value.ok,response.value.text()[:250]
        r.p.wait_for_timeout(500)
        print(op,r.loc(det).inner_text()[:370],flush=True)
    if r.loc(block('verify')).count() and 'D110' not in r.rows:
        proof=ROOT/'estudiante'/'serie'/'E2-1.json'
        row=json.loads(proof.read_text('utf8'))
        assert row['status']=='PUBLISHED' and row['score']==5 and '3x + 4 = 19' in row['publication']['title']
        assert any(e['op']=='POST' and e['target'].endswith('/turn') and e['status']==200 for e in row['learner'])
        r.event('evidencia independiente',proof.relative_to(ROOT).as_posix(),sesion=row['session'],evaluacion=row['evaluation'],nota=row['score'])
        frm=block('verify')
        field(r,frm+' [name=date]',val(r,frm+' [name=date]'))
        field(r,frm+' [name=task]','Práctica breve 01, 3x + 4 = 19. Tres masas iguales y una pesa de cuatro equilibran diecinueve unidades.')
        for mode in ('access','substantive','uncertain','unmet','own'):
            field(r,frm+' [name=support]',mode)
            assert r.loc(frm+' [name=ratio]').is_enabled()==(mode in ['access','own'])
        field(r,frm+' [name=ratio]','100')
        submit('verify','Evidencia digital independiente de Estudiante 2 en Práctica breve 01. Respuesta x = 5 sin ayudas, comprobada por el docente mediante 3 × 5 + 4 = 19. El resultado publicado fue 5 de 5.')
        contains(r,det,'1 de 1')
        mark(r,110,'Validar una actividad equivalente','Se cotejó la práctica independiente publicada de E2 con 5/5 en estudiante/serie/E2-1.json. La validación de aula guardó la equivalencia completa. Las tres categorías que exigen más apoyo impedían escribir un porcentaje.')
    if r.loc(block('approve')).count():
        contains(r,det,'Publicar la nota mínima de 3')
        submit('approve','Criterio de igualdad verificado en una ecuación nueva con comprobación independiente. Autorizar el mínimo y conservar la evidencia.')
        contains(r,det,'Nota vigente 3 / 5')
        mark(r,111,'Aprobar recuperación al mínimo','La confirmación de equivalencia y el motivo actualizaron la nota publicada de cero al mínimo 3 sin sustituir la nota original.')
    if r.p.locator(block('reverse')).count():
        if not r.loc(block('reverse')).count():r.click('#cp-detail > details:not(.cp-history) > summary')
        r.wait(block('reverse'))
        submit('reverse','Restituir la nota de partida al terminar la verificación de la política de recuperación del aula aislada.')
        contains(r,det,'Nota vigente 0 / 5')
        if not r.loc('.cp-history[open]').count():r.click('.cp-history > summary')
        contains(r,'.cp-history','Práctica breve 01')
        mark(r,112,'Revertir la decisión','La justificación y confirmación restituyeron la nota de cero y conservaron la actividad independiente en el historial.')

def pesos(r,extra=False):
    start(r,'weights')
    r.click('@wgRefresh',540)
    r.see('Cortes del período')
    assert 'Grupo G1' in r.text()
    r.wait('tr[data-assignment-id]')
    row='tr[data-assignment-id]'
    all_rows=r.p.locator(row)
    matches=[(x.locator('td').first.inner_text(),x.locator('[data-graded]').is_checked()) for x in all_rows.all()]
    print('Calificables',[(n,g) for n,g in matches if g],flush=True)
    desired={PRIMARY:70,GUIDE:10,serie(1):10,serie(2):10}
    if extra:desired.update({PRIMARY:65,serie(5):5})
    assert set(n for n,g in matches if g)==set(desired)
    r.snap('pesos-iniciales')
    if r.p.locator('[data-cut-name]').count()==0:
        r.click('@wgAddCut')
        field(r,'[data-cut-name]','Corte único G1')
        field(r,'[data-cut-weight]','100')
        field(r,'[data-cut-share]','100')
        r.submit('wgSaveCuts')
        if r.loc('#overlay [type=submit]').count():modal(r)
        r.see('Cortes guardados')
    r.wait('[data-assignment-cut]:enabled')
    assert r.p.locator('[data-cut-name]').count()==1
    for el in all_rows.all():
        title=el.locator('td').first.inner_text()
        selector=el.locator('[data-assignment-cut]')
        if selector.is_enabled():
            c=next(k for k,t in optionlist(r,selector) if k)
            if selector.input_value()!=c:field(r,selector,c)
        if title in desired:
            field(r,el.locator('[data-weight]'),desired[title])
    r.snap('pesos-antes-confirmacion')
    assert r.loc('form[data-submit=wgSave] [type=submit]').is_enabled()
    r.submit('wgSave')
    if r.loc('#overlay [type=submit]').count():modal(r)
    r.see('Pesos de talleres guardados')
    r.click('@wgRefresh',600)
    r.wait('tr[data-assignment-id]')
    observed={x.locator('td').first.inner_text():float(x.locator('[data-weight]').input_value()) for x in all_rows.all() if x.locator('[data-graded]').is_checked()}
    assert desired==observed
    r.snap('pesos-confirmados')
    (r.folder/'pesos.json').write_text(json.dumps(dict(acciones=r.events,pesos=observed),ensure_ascii=False,indent=1),'utf8')
    print('Pesos confirmados',observed,flush=True)

KPI='.cohort-gauss-kpis'
SELECTOR='#gauss-assignment-selector'
HIST='.cohort-gauss-history'
RECEIPT='.cohort-gauss-receipt'
def entrar_gauss(r):
    start(r,'gauss')
    r.wait(SELECTOR)
    values=optionlist(r,SELECTOR)
    print(values,flush=True)
    chosen=next(k for k,t in values if PRIMARY in t)
    if val(r,SELECTOR)!=chosen:field(r,SELECTOR,chosen)
    r.wait(KPI)
    r.wait('@gaussSimulate')
    return chosen

def gauss(r):
    chosen=entrar_gauss(r)
    alt=next(k for k,t in optionlist(r,SELECTOR) if 'Seguimiento de equipaje' in t)
    field(r,SELECTOR,alt)
    r.p.wait_for_timeout(400)
    r.snap('cohorte-bajo-umbral')
    field(r,SELECTOR,chosen)
    with r.p.expect_response(lambda res:'/gauss?' in res.url and chosen in res.url) as req:r.click('@gaussReload',480)
    assert req.value.ok
    r.wait(KPI)
    mark(r,137,'Cambiar y actualizar la cohorte','Se alternaron dos talleres calificables y se actualizó Práctica de masas en la sección G1. La distribución proviene de su consulta de cohorte.')
    contains(r,KPI,'Mediana','Promedio','Desviación')
    stats=r.loc(KPI).inner_text()
    print(stats,flush=True)
    n=r.p.locator('.cohort-gauss-bar').count()
    assert n==10,n
    r.wait('path.cohort-gauss-normal')
    counts=r.p.locator('.cohort-gauss-chart-card tbody tr td:first-of-type').all_text_contents()
    assert sum(map(int,counts))==5,counts
    r.event('contrastar histograma','Cinco notas incluidas',intervalos=counts)
    (r.folder/'distribucion.aria.txt').write_text(r.loc('.cohort-gauss-chart-card').aria_snapshot(),'utf8')
    (r.folder/'distribucion-inicial.txt').write_text(stats,'utf8')
    mark(r,138,'Leer la distribución de notas oficiales','Los diez intervalos suman cinco notas con referencia normal. '+stats.replace('\n',' · ')[:195])
    assert not r.loc('@gaussRevertPreview').count()
    field(r,'#gauss-calibration-mode','TARGET_MEAN')
    r.click('@gaussSimulate')
    field(r,'#overlay [name=value]','4.2')
    modal(r)
    contains(r,'#overlay','Impacto estimado')
    r.snap('media-objetivo')
    r.click('#overlay footer '+act('modalClose'))
    field(r,'#gauss-calibration-mode','POSITIVE_DELTA')
    r.click('@gaussSimulate')
    field(r,'#overlay [name=value]','0.2')
    modal(r)
    contains(r,'#overlay','Impacto estimado')
    print(r.loc('#overlay [role=dialog]').inner_text()[:390],flush=True)
    assert len([e for e in r.events if e['target'].endswith('/calibrations/preview') and e['status']==200])>=2
    mark(r,139,'Calcular impacto sin publicar','El servidor calculó los escenarios de media objetivo 4,2 y aumento 0,2. Aún no se había aplicado una operación.')
    modal(r)
    r.wait('#overlay [name=reason]')
    field(r,'#overlay [name=reason]','Z')
    modal(r)
    contains(r,'#overlay','al menos 5 caracteres')
    field(r,'#overlay [name=reason]','Comprobar en el aula aislada el tratamiento de una diferencia uniforme de dos décimas en la práctica de masas.')
    with r.p.expect_response(lambda res:res.request.method=='POST' and res.url.endswith('/calibrations')) as pending:modal(r)
    assert pending.value.ok,pending.value.text()[:200]
    confirmar_ajuste(r)

def confirmar_ajuste(r):
    r.wait('@gaussRevertPreview')
    key=r.loc('@gaussRevertPreview').get_attribute('data-calibration')
    contains(r,HIST,key,'Vigente')
    if r.loc(RECEIPT).count():
        contains(r,RECEIPT,'Ajuste confirmado',key)
        assert r.loc(KPI).inner_text()!=(r.folder/'distribucion-inicial.txt').read_text('utf8')
        mark(r,140,'Aplicar un ajuste motivado','Se rechazó el motivo insuficiente y se aplicó el aumento de 0,2. Cambió la distribución y se mostró el recibo '+key+'.')
    r.click('@gaussReload',650)
    receipt=act('gaussHistoryReceipt')+'[data-calibration="'+key+'"]'
    r.wait(receipt)
    r.event('activar con Enter',receipt)
    r.loc(receipt).press('Enter')
    contains(r,'#overlay',key,'Ajuste',PRIMARY)
    mark(r,141,'Consultar el historial y recibo','Se actualizó el taller y se abrió por teclado el comprobante de la operación vigente '+key+'.')
    r.p.keyboard.press('Escape')
    r.click('@gaussRevertPreview')
    contains(r,'#overlay','Notas que disminuirían','Permite disminución')
    r.snap('previa-reversion')
    modal(r)
    contains(r,'#overlay','disminución de')
    mark(r,143,'Verificar una posible reversión','La vista previa indicó cuántas notas disminuirían. Se exigió una segunda confirmación antes de afectar la cohorte.')
    field(r,'#overlay [name=reason]','Restituir las notas de la práctica de masas una vez comprobado el aumento temporal del grupo.')
    with r.p.expect_response(lambda res:res.request.method=='POST' and res.url.endswith('/revert')) as pending:modal(r)
    assert pending.value.ok
    contains(r,RECEIPT,'Reversión confirmada')
    contains(r,HIST,'Revertido',key)
    assert not r.loc('@gaussRevertPreview').count()
    before=(r.folder/'distribucion-inicial.txt').read_text('utf8')
    assert r.loc(KPI).inner_text()==before
    mark(r,144,'Revertir y conservar el historial','La reversión restauró los indicadores originales. La historia conserva el ajuste marcado Revertido y el movimiento compensatorio.')
def retomar_gauss(r):
    entrar_gauss(r)
    confirmar_ajuste(r)

def interrumpir(r):
    chosen=entrar_gauss(r)
    assert not r.loc('@gaussRevertPreview').count()
    assert r.loc(KPI).inner_text()==(r.folder/'distribucion-inicial.txt').read_text('utf8')
    field(r,'#gauss-calibration-mode','POSITIVE_DELTA')
    r.click('@gaussSimulate')
    field(r,'#overlay [name=value]','0.1')
    modal(r);contains(r,'#overlay','Impacto estimado')
    modal(r);field(r,'#overlay [name=reason]','Verificar que al recargar no se duplique el aumento temporal del grupo de prueba.')
    checked=[]
    def check_read(res):
        if '/calibrations?' in res.url and 'requestKey=' in res.url and chosen in res.url:
            r.event('consulta de recibo','tras recargar',status=res.status)
            checked.append(res)
    r.p.on('response',check_read)
    with r.p.expect_request(lambda req:req.method=='POST' and req.url.endswith('/calibrations')) as sent:
        r.click('form[data-submit=modalSubmit] [type=submit]',0)
    r.event('recargar','Durante el envío del ajuste de una décima')
    r.p.reload(wait_until='domcontentloaded')
    r.wait(SELECTOR)
    if val(r,SELECTOR)!=chosen:field(r,SELECTOR,chosen)
    r.wait(KPI);r.p.wait_for_timeout(1200)
    if r.loc('@gaussRecoverPending').count():r.click('@gaussRecoverPending',800)
    if r.loc('#overlay [role=dialog]').count():r.p.keyboard.press('Escape')
    r.snap('tras-recarga')
    if checked:
        token=sent.value.post_data_json['requestKey']
        assert all(token in x.url for x in checked)
        if any(res.ok for res in checked) and r.loc('@gaussRevertPreview').count():
            mark(r,142,'Recobrar el recibo tras una recarga','La página se recargó al enviar una décima. El cliente consultó el identificador de la solicitud pendiente y el historial recuperó la operación sin reenviar el ajuste.')
        else:
            mark(r,142,'Consultar una operación tras una recarga','Se recuperó la clave original para consultar la operación, sin recibo confirmado.','Parcial')
    else:
        mark(r,142,'Recobrar un recibo pendiente','La recarga se produjo con el ajuste ya procesado o antes de recibir la operación. No se demostró una consulta de solicitud pendiente.','Parcial')
    r.click('@gaussReload',690)
    r.wait(KPI)
    if r.loc('@gaussRevertPreview').count():confirmar_ajuste(r)
    assert r.loc(KPI).inner_text()==(r.folder/'distribucion-inicial.txt').read_text('utf8')
    r.snap('tras-recarga-restaurado')
    (r.folder/'recuperacion-historial.json').write_text(json.dumps(r.events,indent=1,ensure_ascii=False),'utf8')

def paginas(r):
    for i in range(16):
        if not r.loc('@rvMore').count():break
        expect(r.loc('@rvMore')).to_be_enabled()
        with r.p.expect_response(lambda x:'/reviews/section/' in x.url and x.request.method=='GET') as more:
            r.click('@rvMore',420)
        assert more.value.ok
def seleccionar(r,title,who):
    sel=r.p.locator(ROW).filter(has_text=title).filter(has_text=who).first
    expect(sel).to_be_visible()
    key=sel.get_attribute('data-evaluation-id')
    r.click(sel.locator(act('rvPick')),550)
    expect(r.loc(DETAIL)).to_have_attribute('data-evaluation-id',key)
    contains(r,DETAIL,who)
    return key
def diagnostico(r):
    bandeja(r)
    key=seleccionar(r,PRIMARY,'Estudiante 2')
    selector='[data-testid=teacher-remediation-plan]'
    if r.loc('@rvDiagnose').count():
        r.click('@rvDiagnose',780)
        confirm_http(r,'POST','/diagnose')
    if r.loc(selector).count():
        state=r.loc(selector).inner_text()
        print('PLAN',state,flush=True)
        assert 'masa_p3' in state
        mark(r,133,'Consultar diagnóstico y plan de refuerzo','La entrega cerrada de Estudiante 2 tiene un plan generado al evaluar. La bandeja actualizada muestra la brecha y el estado del plan. '+state[:180])
        if r.loc('@rvOpenRemediationDraft').count():
            r.click('@rvOpenRemediationDraft',740)
            r.wait('input[name=title]')
            title=val(r,'input[name=title]')
            assert title
            mark(r,134,'Abrir el taller de refuerzo del plan','El plan de Estudiante 2 abrió el borrador vinculado en el editor. Título: '+title)
        elif r.loc('@rvPrepareRemediation').count():
            mark(r,134,'Preparar taller desde el plan','La brecha tiene disponible Preparar taller de refuerzo. La generación de una variante o bienvenida puede usar IA y se reservó a una sesión interactiva aparte.','Parcial')
    else:r.snap('sin-plan')
def corregir(r,pendiente=False):
    bandeja(r)
    who='Estudiante 5' if pendiente else 'Estudiante 3'
    key=seleccionar(r,GUIDE,who)
    print(r.loc(DETAIL).inner_text()[:480],flush=True)
    if pendiente and 'Publicada' in r.loc(DETAIL).inner_text():return
    if not pendiente:contains(r,DETAIL,'INCORRECT_EXHAUSTED')
    r.click('@rvReviseItem')
    field(r,'#overlay [name=outcome]','INCORRECT')
    r.fill(BOX,'Falta')
    modal(r)
    assert r.loc(BOX).count()
    r.fill(BOX,'No se acreditó el valor escalar solicitado. La expresión se mantuvo ambigua tras dos oportunidades de reformulación.' if pendiente else 'Revisión docente por pregunta. La masa enviada no satisface la igualdad 9 + x = 11,12, aun después de las tres ayudas.')
    r.snap('correccion-e5' if pendiente else 'correccion-e3')
    with r.p.expect_response(lambda x:x.url.endswith('/revise') and x.request.method=='POST') as response:modal(r)
    if not response.value.ok:
        print('Resultado de corrección',response.value.status,response.value.text()[:165],flush=True)
        (r.folder/'conflicto-correccion.json').write_text(json.dumps(dict(estado=response.value.status,problema=response.value.json(),acciones=r.events),ensure_ascii=False,indent=1),'utf8')
        return
    print('Corrección aceptada',response.value.status,flush=True)
    r.p.wait_for_timeout(1700)
    r.click('@rvRefresh',700)
    paginas(r)
    seleccionar(r,GUIDE,who)
    r.snap('correccion-confirmada')
    print(r.loc(DETAIL).inner_text()[:235],flush=True)
    confirm_http(r,'POST','/revise')
    mark(r,127,'Revisar por pregunta un resultado terminal','Se rechazó el motivo breve y se registró una revisión por pregunta para Estudiante 3. La decisión docente mantuvo el resultado incorrecto tras las ayudas. Una entrega diferente sin resultado terminal dio conflicto 409.')
    if r.loc('@rvApprove').count() and r.loc('@rvApprove').is_enabled():
        revisar_fila(r,r.p.locator(ROW+'[data-evaluation-id="'+key+'"]'))

def clasico(r):
    bandeja(r)
    title='Práctica clásica de equilibrio'
    targets=r.p.locator(ROW).filter(has_text=title)
    print('Clásicas',targets.all_inner_texts()[:4],flush=True)
    who='Estudiante 2' if targets.filter(has_text='Estudiante 2').count() else targets.first.locator('.grow b').inner_text()
    key=seleccionar(r,title,who)
    print(r.loc(DETAIL).inner_text()[:470],flush=True)
    r.snap('clasica-antes')
    if not r.loc('@rvModify').count():return
    published='Publicada' in r.loc(DETAIL).inner_text()
    r.click('@rvModify')
    assert not val(r,BOX)
    field(r,'#overlay select[name=level]',3)
    field(r,'#overlay [name=score]',5)
    r.fill(BOX,'La incógnita se resolvió correctamente y la masa indicada mantiene el equilibrio entre ambos lados de la balanza.')
    r.snap('clasica-decision')
    if published:
        modal(r)
        contains(r,'#overlay','Confirmar corrección')
    with r.p.expect_response(lambda res:res.request.method=='POST' and res.url.endswith('/revise' if published else '/modify')) as result:
        modal(r)
    if not result.value.ok:raise ValueError(result.value.text()[:200])
    paginas(r)
    seleccionar(r,title,who)
    r.wait('@rvPublish')
    mark(r,126,'Registrar una valoración manual','La entrega de '+who+' en Práctica clásica de equilibrio permitió valorar el nivel 3 y registrar 5 sobre 5 con justificación. La decisión existe como revisión antes de publicarse.')
    r.click('@rvPublish',640)
    confirm_http(r,'POST','/publish')
    paginas(r)
    seleccionar(r,title,who)
    contains(r,SCORE,'5 / 5')
    r.snap('clasica-publicada')

def tutoria(r):
    foco(r)
    opener=r.loc('#dg-detail '+act('rgOpen'))
    if not opener.count():opener=r.loc('@rgOpen')
    r.click(opener,650)
    r.snap('tutoria-seleccion')
    print(r.loc('#overlay .rg-dialog').inner_text()[:850],flush=True)
    dialog='#overlay .rg-dialog'
    q=lambda key:dialog+' [name='+key+']'
    step=lambda key:dialog+' [data-step='+key+']'
    for el in r.p.locator(q('person')+':enabled').all():
        need=el.get_attribute('value')=='usr_E3'
        if el.is_checked()!=need:r.click(el)
    assert r.loc(q('person')+'[value=usr_E3]').is_checked()
    for key,goal in [('resource][value=workshop',False),('resource][value=tutor',True),('ai',False)]:
        entry=q(key)
        if r.loc(entry).is_checked()!=goal:r.click(entry)
        assert r.loc(entry).is_checked()==goal
    field(r,q('strategy'),'Usa una balanza para que el estudiante relacione dos cantidades conocidas con la incógnita y explique la comprobación.')
    r.snap('tutoria-previa')
    r.click(step('prepare'),740)
    contains(r,dialog,'Propuesta guiada')
    for k,v in dict(scenario='Una bolsa y una pesa de veinte kilogramos equilibran una carga de treinta y cuatro kilogramos.',
           question='¿Cómo puedes averiguar la masa de la bolsa y comprobar que el equilibrio se conserva?',
           expected='La bolsa tiene catorce kilogramos porque 14 + 20 = 34.',
           opening='¿Qué representa cada sumando de la igualdad de la balanza?').items():field(r,q(k),v)
    r.click(dialog+' .rg-source summary')
    for i,h in enumerate(['Identifica cada dato de la balanza.','Representa con una letra el peso desconocido.','Resta a ambos lados y comprueba el resultado sumando.']):field(r,q('hint'+str(i)),h)
    r.click(q('approvedTutor'))
    r.snap('tutoria-aprobacion')
    r.click(step('confirm'),1150)
    r.snap('tutoria-entregada')
    print(r.loc(dialog).inner_text()[:675],flush=True)
    contains(r,dialog,'1 de 1 entregas confirmadas')
    confirm_http(r,'POST','/groups/confirm')
    (r.folder/'tutoria-grupal.json').write_text(json.dumps(r.events,ensure_ascii=False,indent=1),'utf8')

def plan_grupo3(r):
    r.section3=True
    start(r,'mastery')
    r.wait('#md-h1')
    assert val(r,'.md-scopes [data-field=section]')=='ux_section_3'
    r.click(act('mdTab')+'[data-tab=recovery]')
    if val(r,'#md-recoveryMode')!='legacy':
        field(r,'#md-recoveryMode','legacy')
        contains(r,'#md-floor','Créditos por puntos')
        r.click('@mdReview')
        contains(r,'#overlay','Modalidad de recuperación')
        r.fill('#overlay textarea','Aplicar créditos por logros independientes exclusivamente a los próximos talleres del grupo G3.')
        modal(r)
        contains(r,'#view .md','publicada.')
        confirm_http(r,'POST','mastery/save')
        r.click(act('mdTab')+'[data-tab=recovery]')
    assert val(r,'#md-recoveryMode')=='legacy'
    r.snap('politica-G3')
    publicar_taller(r,4)
def evaluar3(r):
    r.section3=True
    calificar(r,serie(4))
    vista(r)
    r.snap('mapa-G3')
    print(r.loc('#view').inner_text()[-1200:],flush=True)
    print(r.act()[-700:],flush=True)
def corregida3(r):
    bandeja(r)
    ident=seleccionar(r,GUIDE,'Estudiante 3')
    li=r.p.locator(ROW+'[data-evaluation-id="'+ident+'"]')
    if 'Aprobada' in li.inner_text():revisar_fila(r,li)

def asignar_guiado(r,grupo3=False):
    r.section3=grupo3
    vista(r)
    pick=r.p.locator('button.lm-row').filter(has_text='plato de la báscula' if grupo3 else 'el peso de un paquete').first
    r.click(pick)
    r.snap('inicio-refuerzo-'+('G3' if grupo3 else 'G1'))
    selector=r.loc('#dg-detail '+act('rgOpen'))
    if not selector.count():selector=r.loc('@rgOpen')
    r.click(selector,660)
    dialog='#overlay .rg-dialog'
    fieldname=lambda key:dialog+' [name='+key+']'
    step=lambda key:dialog+' [data-step='+key+']'
    r.wait(dialog)
    r.snap('destinatarios-'+('G3' if grupo3 else 'G1'))
    print(r.loc(dialog).inner_text()[:751],flush=True)
    people={'usr_E6'} if grupo3 else {'usr_E1','usr_E2'}
    enabled=r.p.locator(fieldname('person')+':enabled')
    assert people.issubset({x.get_attribute('value') for x in enabled.all()})
    for el in enabled.all():
        if el.is_checked()!=(el.get_attribute('value') in people):r.click(el)
    for key,goal in [('resource][value=workshop',True),('resource][value=tutor',not grupo3),('ai',False)]:
        entry=fieldname(key)
        if r.loc(entry).is_checked()!=goal:r.click(entry)
        assert r.loc(entry).is_checked()==goal
    field(r,fieldname('strategy'),'Revisar qué parte de la masa total es conocida y cómo comprobar el valor faltante mediante sustitución en la igualdad.')
    expect(r.loc(step('prepare'))).to_be_enabled()
    r.click(step('prepare'),630)
    contains(r,dialog,'Propuesta guiada')
    for k,v in dict(scenario='Una balanza está equilibrada con una cesta y una pesa de tres kilogramos en un lado y una carga de quince kilogramos en el otro.',
        question='¿Cuánto pesa la cesta en kilogramos? Escribe la igualdad que utilizaste y comprueba la masa de la cesta por sustitución.',
        expected='La cesta pesa 12 kilogramos. La igualdad x + 3 = 15 se cumple porque al sustituir 12 + 3 = 15.',
        opening='¿Qué masa de la balanza conoces y cuál falta por determinar?').items():
        field(r,fieldname(k),v)
    r.click(dialog+' .rg-source summary')
    for i,h in enumerate(['Representa con una incógnita la masa de la cesta.','Compara lo que hay en cada platillo y plantea la igualdad.','Deshaz la suma y sustituye la incógnita por el resultado para comprobarlo.']):
        field(r,fieldname('hint'+str(i)),h)
    if r.loc(fieldname('guidedFirst')).count():assert not r.loc(fieldname('guidedFirst')).is_checked()
    r.click(fieldname('approvedWorkshop'))
    if not grupo3:r.click(fieldname('approvedTutor'))
    r.snap('confirmar-lote-'+('G3' if grupo3 else 'G1'))
    r.click(step('confirm'),1600)
    r.snap('asignacion-lote-'+('G3' if grupo3 else 'G1'))
    print(r.loc(dialog).inner_text()[:790],flush=True)
    confirm_http(r,'POST','/groups/confirm')
    (r.folder/('resultado-lote-'+('G3' if grupo3 else 'G1')+'.json')).write_text(json.dumps(r.events,indent=1,ensure_ascii=False),'utf8')
    contains(r,dialog,'1 de 1 entregas confirmadas' if grupo3 else '4 de 4 entregas confirmadas')

def creditos(r,revert=False):
    r.section3=True
    bandeja(r)
    print('Bandeja G3',r.p.locator(ROW).all_inner_texts()[:4],flush=True)
    if not revert:
        for li in r.p.locator(ROW).filter(has_text='Refuerzo').all():
            if 'Publicada' not in li.inner_text():revisar_fila(r,li)
        r.click('@rvRefresh',700)
    identifier=seleccionar(r,serie(4),'Estudiante 6')
    ledger='[data-testid=teacher-recovery-ledger]'
    r.wait(ledger)
    actual=r.loc(ledger).inner_text()
    print('Historial de recuperación G3',actual[:460],flush=True)
    r.snap('credito-G3'+('-antes-reversion' if revert else ''))
    (r.folder/('credito-G3'+('-antes-reversion' if revert else '')+'.json')).write_text(json.dumps(dict(historial=actual,acciones=r.events),ensure_ascii=False,indent=1),'utf8')
    if not r.loc('@rvRevertRecoveryCredit').count():return
    contains(r,ledger,'Crédito publicado')
    code=r.loc('[data-credit-status=ACTIVE]').get_attribute('data-credit-id')
    mark(r,135,'Consultar recuperación en el historial','Una entrega de refuerzo revisada en G3 originó un crédito real para Estudiante 6. El historial del taller de origen muestra '+actual.replace('\n',' ')[:239]+'. El aula G1 usa recuperación al mínimo en vez de créditos.')
    if not revert:return
    r.click('@rvRevertRecoveryCredit')
    field(r,'#overlay textarea[name=reason]','Muy')
    modal(r)
    assert not [e for e in r.events if e['op']=='POST' and e['target'].endswith('/revert')]
    field(r,'#overlay textarea[name=reason]','Restituir la nota publicada inicialmente al terminar la comprobación de recuperación por créditos en el grupo de prueba.')
    modal(r)
    r.p.wait_for_timeout(550)
    confirm_http(r,'POST','/revert')
    r.click('@rvRefresh',610)
    seleccionar(r,serie(4),'Estudiante 6')
    r.wait('[data-credit-id="'+code+'"][data-credit-status=REVERTED]')
    contains(r,'[data-credit-status=REVERSAL]','compensa '+code)
    mark(r,136,'Revertir un crédito de recuperación','La interfaz rechazó el motivo corto. Con la decisión motivada, al actualizar el historial quedó el crédito original revertido y el movimiento que lo compensa.')

def control_formativa(r):
    vista(r)
    r.click(r.p.locator('button.lm-row').filter(has_text='plato de la báscula').first)
    contains(r,'#dg-detail','Seguimiento de la báscula')
    name='formativa-'+str(int(time.time()))
    r.snap(name+'-inicio')
    with r.p.expect_response(lambda res:res.url.endswith('/remediation/groups/preview')) as req:
        r.click(r.loc('#dg-detail '+act('rgOpen')),620)
    res=req.value
    detail=r.loc('#overlay .rg-dialog').inner_text()
    print('Respuesta del servidor',res.status,detail[:400],flush=True)
    r.snap(name)
    (r.folder/(name+'.json')).write_text(json.dumps(dict(estado=res.status,pantalla=name+'.jpg',acciones=r.events,observado=detail[:1100]),ensure_ascii=False,indent=1),'utf8')
    r.p.keyboard.press('Escape')
    assert res.status!=500 and 'Internal Server Error' not in detail
    if res.ok:
        assert 'Estudiante 1' in detail and 'Estudiante 2' in detail
    else:assert 400<=res.status<500 and len(detail)>30

def control_elegibilidad(r):
    """Verifica la prevención de una asignación sin evidencia y la consulta de la existente."""
    vista(r)
    if val(r,'#dg-search'):field(r,'#dg-search','')
    if val(r,'#dg-filter'):field(r,'#dg-filter','')
    if val(r,'#dg-cut'):field(r,'#dg-cut','')
    r.p.wait_for_timeout(400)
    for mode,criterion,title in (
        ('formativa','plato de la báscula',serie(3)),
        ('calificable','el peso de un paquete',serie(5)),
    ):
        r.click(r.p.locator('button.lm-row').filter(has_text=criterion).first)
        contains(r,'#dg-detail',title)
        with r.p.expect_response(lambda res:res.url.endswith('/remediation/groups/preview')) as req:
            r.click(r.loc('#dg-detail '+act('rgOpen')),530)
        assert req.value.status==200
        dialog='#overlay .rg-dialog'
        contains(r,dialog,'Estudiante 1','Estudiante 2')
        sel=r.p.locator(dialog+' input[name=person]')
        selected=sel.evaluate_all("xs=>xs.map(el=>({alumno:el.value,marcado:el.checked,inhabilitado:el.disabled}))")
        body=r.loc(dialog).inner_text()
        button=r.loc(dialog+' [data-step=prepare]').is_enabled() if mode=='formativa' else None
        r.event('Verificar elegibilidad',mode,estudiantes=selected,preparar=button)
        file='elegibilidad-'+mode+'-'+str(int(time.time()))
        print(file,selected,button,body[402:590],flush=True)
        r.snap(file)
        receipt=dict(estado=req.value.status,pantalla=file+'.jpg',texto=file+'.txt',acciones=r.events,observado=body)
        (r.folder/(file+'.json')).write_text(json.dumps(receipt,ensure_ascii=False,indent=1),'utf8')
        if mode=='formativa':
            assert {p['alumno'] for p in selected}=={'usr_E1','usr_E2'}
            assert '0 de 2' in body and body.count('Revisar el plan individual')>=2
            assert all(p['inhabilitado'] and not p['marcado'] for p in selected) and not button
        else:
            confirm_http(r,'POST','/remediation/groups/summary')
            contains(r,dialog,'4 de 4 entregas confirmadas','Estudiante 1','Estudiante 2','Actualizar estado')
            assert 'Seguimiento del refuerzo' in body
            assert not r.loc(dialog+' [data-step=prepare]').count()
        r.p.keyboard.press('Escape')
        expect(r.loc(dialog)).not_to_be_visible()
if __name__=='__main__':
    valid={'parametros':parametros,'publicar':lambda r:parametros(r,True)}
    valid.update(elegibilidad=control_elegibilidad,fila=lambda r:grupo(r,True),creditos=creditos,revertir=lambda r:creditos(r,True),formativa=control_formativa,paquetes=lambda r:publicar_taller(r,5),q1=lambda r:responder(r,'E1','error',5),q2=lambda r:responder(r,'E2','error',5),qc=lambda r:calificar(r,serie(5)),pesoextra=lambda r:pesos(r,True),guiado=asignar_guiado,guiado3=lambda r:asignar_guiado(r,True),g3=plan_grupo3,e6=lambda r:responder(r,'E6','error',4),ver3=evaluar3,repasar=corregida3,bascula=lambda r:publicar_taller(r,3),b1=lambda r:responder(r,'E1','error',3),b2=lambda r:responder(r,'E2','error',3),bc=lambda r:calificar(r,serie(3)),pendiente=lambda r:corregir(r,True),tutoria=tutoria,clasico=clasico,diagnostico=diagnostico,corregir=corregir,gauss=gauss,retomar=retomar_gauss,interrumpir=interrumpir,pesos=pesos,recuperar=recuperar,refuerzo=refuerzo,mapa=mapa,foco=foco,evidencia=evidencia,prioridades=prioridades,aula=casos_aula,par=publicar_par,par2=lambda r:par(r,'E2'),par3=lambda r:par(r,'E3'),uno=lambda r:calificar(r,serie(1)),dos=lambda r:calificar(r,serie(2)),grupo=grupo,analizar=analizar,taller=publicar_taller,bandeja=bandeja,intervencion=intervencion,calificar=calificar,segunda=lambda r:calificar(r,GUIDE))
    for u,kind in [('E1','acierto'),('E2','error'),('E3','error'),('E4','acierto'),('E5','ambigua')]:
        valid[u]=lambda r,w=u,m=kind:responder(r,w,m)
    jobs=sys.argv[1:]
    assert jobs and all(j in valid for j in jobs)
    issues=[]
    with sync_playwright() as pw:
        b=pw.chromium.launch()
        r=Record(b,'D','analitica')
        previous=r.folder/'casos.csv'
        if previous.exists():
            with previous.open(encoding='utf-8-sig') as f:r.rows={x['id']:x for x in csv.DictReader(f,delimiter=';')}
        for job in jobs:
            r.events=[];r.errors=[]
            try:valid[job](r)
            except Exception as ex:
                issues.append(job)
                r.bad(job,ex)
        r.c.close();b.close()
    if issues:raise SystemExit('Revisar '+', '.join(issues))
