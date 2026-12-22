"""E027–073. Recorridos sobre el servidor de producto con separación por usuario.

Delta E069. El perfil solicitaba el resumen de competencias con historial vacío,
incluso si el recurso completo del alumno devolvía registros. Consumidores de
lectura: perfil, historial confirmado, comentarios y páginas de notas publicadas.
INTEGRATION con E1, E2 y E3 en dos materias. Verificar unión por evaluación y
asignación, carga de otra página, separación entre matrículas y devolución al
primer curso. Conservar E048 sin exponer criterios de la evaluación privada.
"""
import argparse, csv, json, re
from playwright.sync_api import expect
from recorrido import Record, ROOT, BASE, sync_playwright
from estudiante_publicar import STATE, SUITE, SECTION, SUBJECT, TITLE, api

STAGE='.workshop-question-position'
SCORE='[data-testid=final-evaluation-status]'
MODAL='#overlay [role=dialog]'
CLOSE='#overlay footer [data-act=modalClose]'
CONFIRM='#overlay footer button[type=submit]'
HELP='[data-testid=qhelp-help-count]'
QUESTION='[data-testid=active-workshop-case]'
CTX='[data-testid=student-profile-context]'
NOTE='[data-testid=profile-published-feedback]'
SUBJECT_SELECTOR='#student-academic-context'
PRIMARY=('E1','E2','E3')

class Learner(Record):
    def __init__(self,b,who,state):
        super().__init__(b,who,SUITE)
        self.aid=state['published']['assignment']
        self.version=state['published']['revision']
        self.card='[data-assignment-id="'+self.aid+'"]'
        manifest=self.folder/'casos.csv'
        if manifest.exists():
            with manifest.open(encoding='utf-8-sig') as f:
                self.rows={row['id']:row for row in csv.DictReader(f,delimiter=';')}
        self.errors_seen=[]
    def done(self,n):
        return f'E{n:03}' in self.rows
    def mark(self,n,goal,result):
        if self.actor in PRIMARY and not self.done(n):
            self.ok(n,goal,result)
            self.events=[]
    def asserttext(self,what,contains):
        self.event('comprobar texto',str(what),text=contains)
        expect(self.loc(what)).to_contain_text(contains,timeout=8000)
    def visible(self,what):
        return self.loc(what).count()>0
    def step(self,name,fn):
        try:
            fn()
        except Exception as exc:
            self.bad(name,exc)
            self.errors_seen.append(name)
    def get(self,url):
        return api(self,'get','/api/v1/'+url)
    def stage(self,n):
        self.asserttext(STAGE,f'Pregunta {n} de 3')
    def free(self):
        if not self.visible('#ses-in'): self.click('[data-act=sesSetAnsMode][data-m=free]')
        self.wait('#ses-in')
    def turn(self,what,intent):
        with self.p.expect_response(lambda r: r.request.method=='POST' and r.url.endswith('/turn'),timeout=25000) as waiter:
            self.click(what)
        res=waiter.value
        if not res.ok: raise RuntimeError((res.status,res.text()[:380]))
        body=res.json()
        assert res.request.post_data_json['intent']==intent and body.get('success')
        self.event('turno',intent,status=res.status,action=body.get('nextAction'),source=body.get('generatedBy'))
        assert body.get('generatedBy') not in ('mock','mock-provider','llm')
        return body
    def send(self,value):
        self.free()
        self.fill('#ses-in',str(value))
        return self.turn('@sesSend','SUBMIT_ANSWER')
    def open_workshop(self):
        self.goto('estudiante/subjects',True)
        self.wait('[data-testid=student-assignment]')
        while not self.visible(self.card) and self.visible('@studentAssignmentsMore'):
            self.click('@studentAssignmentsMore')
        self.asserttext(self.card,TITLE)
        self.asserttext(self.card,'Peso 20 %')
        self.asserttext(self.card,'Vence')
        self.loc(self.card).scroll_into_view_if_needed()
        self.mark(27,'Distinguir actividades, estado y peso','La asignación indica grupo, vencimiento y peso del 20 %.')
        self.click(self.card+' [data-act=estOpenWs]')
        self.wait('#ses-chat')
        assert self.aid in self.p.url and TITLE in self.text()
        row=self.get('student/assignments?assignmentId='+self.aid)['assignments'][0]
        assert row['section_id']==SECTION and row['assignment_id']==self.aid
        self.sid=row['session_id']
        self.event('sesión',self.sid,assignment=self.aid)
        session=self.get('tutor/sessions/'+self.sid)['session']
        assert session['workshopVersionNumber']==self.version and session['scoringPolicy']=='QUESTION_HELP_V1'
        self.mark(28,'Abrir la asignación publicada','La ficha y la sesión recuperada corresponden a la misma versión del taller.')
        if session['status']=='PAUSED':
            self.click('@sesResume')
            self.wait('@sesPause')
        if session['status']!='COMPLETED':
            self.wait(STAGE)
            self.asserttext('#ses-chat','kilogramos')
            self.mark(42,'Leer la pregunta activa y su contexto','La conversación contiene la consigna de masas y avanza dentro de tres fases.')
        return session
    def help_after_error(self,n):
        for step in range(n):
            if step==0 or not self.loc('@sesHint').is_enabled():
                bad=self.send(11)
                assert bad['nextAction']=='wait_student_reply'
            expect(self.loc('@sesHint')).to_be_enabled()
            hint=self.turn('@sesHint','REQUEST_HELP')
            assert hint['reply'] and hint.get('generatedBy')=='teacher'
            self.asserttext('#ses-chat',hint['reply'][:18])
            self.asserttext(HELP,str(step+1)+' de 3')
            self.mark(55,'Pedir ayuda en una respuesta incorrecta','La pista del docente aparece en el chat y se registra su consumo en la pregunta.')
    def delivery(self):
        s=self.open_workshop()
        if s['status']=='COMPLETED': return self.receipt()
        pos=int(s['currentPhaseIndex'])
        if pos==0:
            self.stage(1)
            if self.actor in PRIMARY and not self.done(56):
                before=self.loc(HELP).inner_text()
                clarified=self.turn('@sesClarify','CLARIFY_STATEMENT')
                self.asserttext('#ses-chat',clarified['reply'][:16])
                assert self.loc(HELP).inner_text()==before
                self.mark(56,'Pedir aclaración','Se aclaró el enunciado sin consumir pistas ni avanzar de pregunta.')
            if self.actor in ('E2','E3','E5'):
                self.help_after_error({'E2':1,'E3':2,'E5':1}[self.actor])
            answer=self.send(2)
            self.stage(2)
            self.asserttext('#ses-chat',answer['reply'][:13])
            self.mark(54,'Responder y observar el avance','La respuesta numérica produce devolución y la segunda pregunta sin recargar.')
            pos=1
        if pos==1:
            if self.actor in PRIMARY:
                for name in ['layout','cases','guide','graph','writing','mobile','pause']:
                    self.step(name,getattr(self,name))
            self.stage(2)
            if self.actor in ('E4','E5'): self.help_after_error(1)
            self.send(16)
            self.stage(3)
        if self.actor in ('E2','E3'):
            self.help_after_error(3)
            self.send(8)
        else:
            if self.actor=='E5':self.help_after_error(1)
            self.send(7)
        self.receipt()
    def receipt(self):
        self.asserttext(SCORE,'Taller entregado')
        self.snap('entregada')
        self.click('@sesRefreshEvaluation')
        self.asserttext(SCORE,'Taller entregado')
        status=self.get('evaluator/sessions/'+self.sid+'/status')
        assert status['status']!='NOT_STARTED'
        print(self.actor,'entrega',self.sid,status['status'],status.get('finalScore'),flush=True)
        self.event('comprobar estado de evaluación',self.sid,estado=status['status'],nota=status.get('finalScore'))
        self.snap('estado')
        self.click('@estGoProfile')
        self.wait(CTX)
        assert '/profile' in self.p.url and self.loc(SUBJECT_SELECTOR).input_value()
        self.mark(62,'Actualizar la evaluación y consultar el perfil','Se confirmó la entrega de la sesión en la versión publicada y se abrió el perfil. Estado consultado '+status['status']+'.')

    def layout(self):
        if self.done(43):return
        self.p.wait_for_load_state('networkidle')
        def tool(name,extra=''):
            if not self.visible('.workshop-options[open]'):
                self.click('.workshop-options summary')
            self.click('.workshop-options [data-act="'+name+'"]'+extra)
        tool('menu')
        self.wait('#side')
        self.p.keyboard.press('Escape')
        tool('sesSetLayout','[data-m=wide]')
        self.wait('.ses-grid.mode-wide')
        tool('sesSetLayout','[data-m=chat]')
        self.wait('.ses-grid.mode-chat')
        self.snap('solo-chat')
        tool('sesToggleRight')
        self.wait('#ses-right-col')
        tool('sesSetLayout','[data-m=split]')
        self.wait('.ses-grid.mode-split')
        tool('toggleFocusMode')
        self.snap('enfoque')
        tool('toggleFocusMode')
        self.wait('.ses-grid.mode-split')
        self.mark(43,'Ajustar el espacio de trabajo','Se alternaron menú, chat amplio, solo chat, panel, pantalla dividida y modo de enfoque.')
    def cases(self):
        case='.workshop-text-case:has-text("cuadrado con fichas")'
        self.wait(case)
        if self.visible(case+'[open]'):self.click(case+' summary')
        self.click(case+' summary')
        self.asserttext(case+' div','cuadrado con fichas')
        self.click(case+' [data-act=sesOpenCases]' if self.visible(case+' [data-act=sesOpenCases]') else '[data-act=sesOpenCases][data-case-id="item:masa_p2"]')
        self.asserttext(QUESTION,'cuadrado con fichas')
        self.mark(44,'Consultar el caso de la segunda pregunta','El lienzo reproduce el mismo caso de las fichas al expandir la referencia.')
        self.click('.workshop-context-card summary')
        self.click('@sesSelectCase')
        self.asserttext('.workshop-context-card.is-selected','pesa roja')
        self.snap('consulta-anterior')
        self.click('@sesReturnCurrentCase')
        self.asserttext(QUESTION,'cuadrado con fichas')
        self.mark(45,'Contrastar los dos contextos','Se recuperó la pesa roja y se volvió al caso activo del cuadrado.')
    def guide(self):
        if not self.visible('[role=tab]:has-text("Guía")'):
            self.click('[data-act=sesOpenCases][data-case-id="item:masa_p2"]')
        self.click('[role=tab]:has-text("Guía")')
        for text in ('Calcular masas','Manual','Competencias','Actividad 2 de 3','criterios'):
            self.asserttext('[role=tabpanel]',text)
        self.mark(48,'Revisar la guía','Se ven objetivo, modalidad y progreso. La guía explica la falta de criterios privados en la vista de estudiante.')
        self.click('[role=tab]:has-text("Evidencias")')
        self.asserttext('[data-testid=workshop-own-messages]','2')
        assert not self.visible('[data-tab=ev] .tag')
        self.mark(49,'Examinar lo registrado','La sesión muestra el mensaje numérico guardado. El panel aclara que carece del desglose docente.')
    def graph(self):
        self.click('@sesRevealGraph')
        self.wait('.function-panel svg')
        self.loc('.function-panel svg').scroll_into_view_if_needed()
        self.mark(46,'Solicitar la gráfica de apoyo','Se recuperó la curva cuadrática de la marca de masa en la segunda pregunta.')
        self.click('.function-panel summary')
        self.asserttext('.function-panel details','número de fichas')
        self.click('@sesZoomVisual')
        self.wait(MODAL+' svg polyline')
        self.snap('ampliada')
        self.click(CLOSE)
        self.wait('#ses-chat')
        self.mark(47,'Examinar la curva y ampliar','Se leyó el texto alternativo, se abrió la curva ampliada y se regresó al chat.')
    def writing(self):
        if not self.visible('[data-pi="0"]'):self.click('[data-act=sesSetAnsMode][data-m=parts]')
        label='[data-act=sesSetAnsMode][data-m=parts]'
        self.fill('[data-pi="0"]','4')
        self.asserttext(label,'1/2')
        self.fill('[data-pi="0"]','')
        self.asserttext(label,'0/2')
        self.fill('[data-pi="0"]','16')
        self.fill('[data-pi="1"]','16')
        self.asserttext(label,'2/2')
        self.free()
        self.click(label)
        assert self.loc('[data-pi="0"]').input_value()==self.loc('[data-pi="1"]').input_value()=='16'
        self.mark(51,'Responder por partes','El contador pasó por 1/2, 0/2 y 2/2. Se conservaron ambos valores al cambiar el modo.')
        self.free()
        self.fill('#ses-in','Borrador de las fichas')
        self.click('@sesToggleEditor')
        self.wait('#ses-in.is-expanded')
        self.snap('editor-amplio')
        self.click('@sesToggleEditor')
        assert self.loc('#ses-in').input_value()=='Borrador de las fichas' and not self.visible('#ses-in.is-expanded')
        self.mark(52,'Ampliar y contraer el campo','Después de ambos cambios sigue visible el mismo texto.')
        if self.visible('@organizerOpen'):
            self.click('@organizerOpen')
            self.fill('[name=organized-part-0]','Cuatro filas')
            self.fill('[name=organized-part-1]','Multiplico las filas por las columnas')
            self.snap('organizador')
            self.click(CONFIRM)
            assert 'Cuatro filas' in self.loc('#ses-in').input_value()
            self.mark(53,'Estructurar el texto','El organizador aporta datos al editor sin enviar la respuesta.')
    def mobile(self):
        self.p.set_viewport_size(dict(width=390,height=844))
        try:
            self.click('@sesShowQuestion')
            self.asserttext(MODAL,'cuadrado')
            self.snap('pregunta-en-movil')
            self.click(CLOSE)
            self.wait('#ses-chat')
            self.mark(50,'Recuperar la consigna en móvil','La vista de 390 píxeles permite abrir la pregunta activa y volver al chat.')
        finally:
            self.p.set_viewport_size(dict(width=1440,height=960))
    def pause(self):
        self.free()
        self.fill('#ses-in','16')
        self.click('@sesPause')
        self.asserttext(self.card,'Pausado')
        self.mark(60,'Pausar con borrador','La lista muestra la sesión como pausada.')
        self.click(self.card+' [data-act=estOpenWs]')
        self.wait('@sesResume')
        self.snap('pausa')
        self.click('@sesResume')
        self.wait('@sesPause')
        self.free()
        assert self.loc('#ses-in').input_value()=='16'
        self.mark(61,'Reanudar sin perder el texto','El borrador numérico se recuperó en la pregunta de las fichas.')

    def enrollment(self):
        items=self.get('student/enrollments')['enrollments']
        enrollment=next(i for i in items if i['section_id']==SECTION and i['subject_id']==SUBJECT)
        self.select(SUBJECT_SELECTOR,enrollment['enrollment_id'])
        assert self.loc(SUBJECT_SELECTOR).input_value()==enrollment['enrollment_id']
        return enrollment
    def path(self):
        self.goto('estudiante/pathway',True)
        chosen=self.enrollment()
        self.see(chosen['period_name'])
        self.mark(30,'Comprobar la edición de la ruta','El selector contiene la matrícula vinculada a la sección del taller y su período.')
        self.wait('.kpis')
        assert self.p.locator('.kpi small').all_text_contents()==['Completados','Refuerzos sugeridos','Disponibles','Bloqueados']
        assert sum(map(int,self.p.locator('.kpi b').all_text_contents()))==self.p.locator('.split .li').count()>0
        self.mark(31,'Contrastar los indicadores de la secuencia','Se cotejó el total de los cuatro estados con el número de actividades en la lista.')
        self.click('[data-act=pwSel][data-id="'+self.aid+'"]')
        detail='.split .card:first-child'
        self.asserttext(detail,TITLE)
        self.asserttext(detail,'Repasar taller')
        self.mark(32,'Consultar el detalle del nodo','El nodo del taller entregado muestra el título y permite repasar.')
        self.click(detail+' [data-aid="'+self.aid+'"]')
        self.asserttext(SCORE,'Taller entregado')
        assert self.aid in self.p.url
        self.mark(33,'Repasar un taller desde el mapa','Se abrió la entrega desde el enlace asociado a su asignación.')
    def profile(self):
        self.goto('estudiante/profile',True)
        row=self.enrollment()
        self.asserttext(CTX,row['subject_name'])
        self.wait('[data-profile-grades][data-state=success]')
        self.click('[data-act=profileRetry]:has-text("Actualizar")')
        self.wait('[data-profile-grades][data-state=success]')
        self.see('Intentos totales')
        self.see('Ayudas recibidas')
        assert re.search(r'Intentos totales: \d+',self.text()) and re.search(r'Ayudas recibidas: \d+',self.text())
        self.mark(64,'Elegir matrícula y refrescar intentos y ayudas','La sección de la matrícula se conserva al actualizar. Los dos totales son numéricos.')
        self.snap('perfil')
        if self.visible('[data-section-id="'+SECTION+'"]'):
            course=self.loc('[data-section-id="'+SECTION+'"]')
            course.scroll_into_view_if_needed()
            self.snap('curso')
            if course.get_attribute('data-course-grade-status') in ('READY','PARTIAL_COMPONENTS'):
                self.mark(68,'Consultar la nota de la asignatura','Se verificó el estado publicado de la sección y su contribución en el período.')
        records=self.get('evaluator/my-grades?sectionId='+SECTION+'&limit=20')
        grade=next((g for g in records['grades'] if g['assignmentId']==self.aid),None)
        if grade:
            entry='[data-official-grade="'+grade['id']+'"]'
            self.asserttext(entry,TITLE)
            self.loc(entry).scroll_into_view_if_needed()
            self.asserttext(entry,str(grade.get('finalScoreExact') or grade['finalScore']))
            self.snap('nota')
            if self.visible('@profileGradesMore'):
                count=self.p.locator('[data-official-grade]').count()
                self.click('@profileGradesMore')
                assert self.p.locator('[data-official-grade]').count()>count
                self.mark(66,'Consultar notas y ampliar la lista','La segunda página se añade a la calificación oficial ya cargada.')
            if self.visible('[data-testid=recovery-ledger]'):
                self.loc('[data-testid=recovery-ledger]').scroll_into_view_if_needed()
                self.snap('recuperacion')
                if self.visible('[data-credit-status=ACTIVE]') and self.visible('[data-credit-status=REVERTED]'):
                    self.mark(67,'Examinar las compensaciones de recuperación','La vista conserva el crédito y distingue la reversión del nuevo crédito activo.')
            if grade.get('teacherNote') and self.visible(NOTE):
                self.asserttext(NOTE,grade['teacherNote'])
                self.loc(NOTE).scroll_into_view_if_needed()
                self.snap('feedback')
                if self.visible('.split .list .li'):
                    self.asserttext('.split .list','Origen')
                    self.mark(69,'Comparar dominio y retroalimentación','El perfil indica el origen del dominio y presenta el comentario publicado de la sesión. El desglose privado queda fuera del perfil.')
        if self.visible('[data-remediation-plan]'):
            self.loc('[data-remediation-plan]').scroll_into_view_if_needed()
            self.snap('planes')
            if self.visible('@profilePlansMore'):
                count=self.p.locator('[data-remediation-plan]').count()
                self.click('@profilePlansMore')
                assert self.p.locator('[data-remediation-plan]').count()>count
                self.mark(70,'Examinar planes individuales y paginar','Se amplió la lista y se revisó el estado de los planes individuales.')
        if self.visible('@profileOpenRemediation'):
            self.click('@profileOpenRemediation')
            self.wait('[data-testid=remediation-message]')
            self.loc('[data-testid=remediation-message]').scroll_into_view_if_needed()
            self.wait('[data-testid=remediation-history]')
            self.mark(71,'Abrir conversación de refuerzo','El perfil abrió el escenario de práctica y su historial en la misma vista.')
        if self.visible('[data-remediation-plan] [data-act=estOpenWs]'):
            button=self.loc('[data-remediation-plan] [data-act=estOpenWs]')
            aid=button.get_attribute('data-aid')
            self.click(button)
            self.wait('#ses-chat')
            assert aid in self.p.url
            self.mark(72,'Seguir el enlace del plan','Se abrió la práctica de la misma asignación que propone el refuerzo.')
    def tutor(self):
        self.goto('estudiante/tutor',True)
        self.click('[data-act=estTutorOpen][data-id="'+SUBJECT+'"]')
        assert SUBJECT in self.p.url
        self.see('Matemáticas')
        self.mark(34,'Abrir la matrícula del tutor','La tarjeta de Matemáticas abre su edición de tutor de asignatura.')
        pick='#est-tutor-select'
        self.wait(pick)
        options=self.p.locator(pick+' option').evaluate_all('els=>els.map(o=>o.value)')
        if len(options)>1:
            for value in (options[1],options[0]):
                self.select(pick,value)
                self.wait('#sub-chat-log')
                assert self.loc(pick).input_value()==value
                self.snap('perfil-'+str(options.index(value)))
            self.mark(35,'Cambiar entre dos tutores','Se consultaron los dos perfiles y se recuperó el selector original.')
        self.wait('@estTutorNew')
        with self.p.expect_response(lambda res: res.request.method=='POST' and res.url.endswith('/conversations')) as result:
            self.click('@estTutorNew')
        assert result.value.ok
        expect(self.p.locator('#sub-chat-log .msg')).to_have_count(0)
        self.mark(38,'Iniciar otra conversación','El servidor creó la conversación y el historial de la nueva quedó vacío.')
        sg=self.loc('@estTutorPickSg')
        text=sg.inner_text()
        self.click(sg)
        assert self.loc('#sub-chat-inp').input_value()==text
        self.mark(39,'Insertar una sugerencia','La pregunta aparece lista para editar sin enviar el mensaje ni activar al proveedor.')

    def pages(self):
        for route,button,attr,name,code in [('subjects','@studentAssignmentsMore','data-assignment-id','talleres',29),
                                         ('profile','@profileGradesMore','data-official-grade','notas',66)]:
            if self.done(code):continue
            self.goto('estudiante/'+route)
            self.wait(button)
            sel='['+attr+']'
            def ids():return self.p.locator(sel).evaluate_all('([ ...els ],attr)=>els.map(el=>el.getAttribute(attr))',attr)
            before=ids()
            assert len(before)==20
            self.loc(button).scroll_into_view_if_needed()
            self.snap('primera-'+name)
            self.click(button)
            self.p.locator(sel).nth(20).wait_for()
            after=ids()
            assert len(after)==len(set(after)) and len(after)>20 and before==after[:20],after
            if route=='profile':
                assert TITLE in self.text()
            self.p.locator(sel).nth(20).scroll_into_view_if_needed()
            self.event('comparar páginas de '+name,'filas conservadas',antes=before,despues=after)
            self.mark(code,'Ampliar la lista de '+name,f'Se pasó de 20 a {len(after)} filas distintas. Las primeras 20 permanecen en el mismo orden.')
    def supplemental(self,name):
        state=json.loads((ROOT/SUITE/'serie'/(name+'.json')).read_text('utf8'))
        assert state['url']==BASE
        aid=state['published']['assignment']
        self.goto('estudiante/workshop/'+aid)
        self.wait('#ses-chat')
        self.p.wait_for_load_state('networkidle')
        assert state['published']['title'] in self.text()
        return aid
    def review(self):
        self.supplemental('reviewed')
        self.wait('#ses-in')
        if not self.done(53):
            self.fill('#ses-in','Anoto los datos.')
            self.click('@organizerOpen')
            self.fill('[name=organized-part-0]','La pesa azul equivale a tres kilogramos.')
            self.fill('[name=organized-part-1]','Resto la masa conocida.')
            self.snap('organizador')
            self.click(CONFIRM)
            draft=self.loc('#ses-in').input_value()
            assert 'tres kilogramos' in draft and 'Resto la masa conocida' in draft
            self.mark(53,'Usar el organizador','Se trasladaron al editor los datos y la operación sin publicar un turno.')
        if not self.done(58):
            if self.loc('@sesHint').is_enabled():
                wrong=self.send(9)
                assert wrong['nextAction']=='wait_student_reply',wrong['nextAction']
                self.turn('@sesHint','REQUEST_HELP')
            self.asserttext('@sesHint','1/1')
            self.asserttext('#ses-chat','Identifica la masa total')
            self.mark(55,'Pedir ayuda y comprobar el contador','La pista docente figura en la conversación y el botón indica la única ayuda consumida.')
            if not self.visible('@sesContinueAfterHelps'):
                wrong=self.send(8)
                assert wrong['nextAction']=='wait_student_reply',wrong['nextAction']
            self.wait('@sesContinueAfterHelps')
            self.fill('#ses-in','Falta revisar la igualdad')
            self.click('@sesContinueAfterHelps')
            self.asserttext(MODAL,'Continuar con revisión pendiente')
            self.snap('confirmar-avance')
            self.click(CLOSE)
            assert self.loc('#ses-in').input_value()=='Falta revisar la igualdad'
            self.click('@sesContinueAfterHelps')
            advance=self.turn(CONFIRM,'REQUEST_REVIEW_AND_CONTINUE')
            assert advance['nextAction']=='advance_phase'
            self.asserttext(STAGE,'Pregunta 2 de 2')
            if self.visible('.session-progress-history summary'):self.click('.session-progress-history summary')
            self.see('Pendiente de revisión docente')
            self.mark(58,'Confirmar una revisión y avanzar','Cancelar conservó el borrador. La confirmación abrió la segunda pregunta y dejó la primera pendiente de revisión.')
    def recover(self):
        self.supplemental('reviewed')
        self.wait('@sesClarify')
        for _ in range(3):
            if self.visible('@sesRecoverTurn'):break
            with self.p.expect_request(lambda req:req.url.endswith('/turn') and req.method=='POST') as outbound:
                self.loc('@sesClarify').click()
            self.event('recargar al solicitar aclaración',outbound.value.url.split('/api/')[1])
            self.p.reload(wait_until='domcontentloaded',timeout=30000)
            self.wait('#ses-chat')
            self.p.wait_for_load_state('networkidle')
        self.wait('@sesRecoverTurn')
        self.asserttext('[data-testid=session-turn-error]','pendiente')
        self.snap('turno-interrumpido')
        with self.p.expect_response(lambda res:res.request.method=='POST' and res.url.endswith('/turn')) as response:
            self.click('@sesRecoverTurn')
        res=response.value
        assert res.ok and res.request.post_data_json['intent']=='CLARIFY_STATEMENT'
        if 'outbound' in locals():
            key=outbound.value.headers.get('x-idempotency-key')
            assert key and key==res.request.headers.get('x-idempotency-key') and outbound.value.post_data==res.request.post_data
            self.event('comprobar envío', 'misma clave de operación y cuerpo que antes de recargar')
        self.asserttext('#ses-chat',res.json()['reply'][:16])
        assert not self.visible('@sesRecoverTurn')
        self.mark(59,'Recuperar después de recargar durante una consulta','Se recuperó el turno de aclaración mediante el control de la sesión sin teclear de nuevo.')
    def restart(self):
        aid=self.supplemental('classic')
        self.wait('@sesRestart')
        before=self.get('student/assignments?assignmentId='+aid)['assignments'][0]['session_id']
        self.click('@sesRestart')
        self.click(CLOSE)
        self.asserttext(SCORE,'Taller entregado')
        self.click('@sesRestart')
        self.click(CONFIRM)
        self.wait('#ses-in')
        after=self.get('student/assignments?assignmentId='+aid)['assignments'][0]['session_id']
        assert before!=after
        previous=self.get('tutor/sessions/'+before)['session']
        assert previous['status']=='COMPLETED' and previous['log']
        assert self.get('tutor/sessions/'+after)['session']['status']=='ACTIVE'
        self.mark(63,'Cancelar y reiniciar la práctica','Al cancelar queda la entrega inicial. El reinicio confirmado crea otra sesión y la anterior mantiene el historial.')

    def inspect(self):
        print(self.actor,'asignaciones',[(x['title'],x['weight']) for x in self.get('student/assignments?sectionId='+SECTION)['assignments'] if x.get('is_graded')])
        items=self.get('remediation/plans?sectionId='+SECTION+'&subjectId='+SUBJECT+'&limit=20')['plans']
        print('planes',len(items),[(x['status'],x.get('remediationWorkshop',{}).get('publishedAssignmentId') if x.get('remediationWorkshop') else '-',bool(x.get('practice'))) for x in items if x['status']!='COMPLETED'])
        print('tutores',[(x['name'],x.get('assignedPractice')) for x in self.get('tutor/subjects/'+SUBJECT+'/tutors')['tutors']])

    def plans(self):
        self.goto('estudiante/profile',True)
        self.wait('[data-remediation-plan]')
        self.wait('[data-profile-grades][data-state=success]')
        if self.visible('@profilePlansMore'):
            def plans():
                return self.p.locator('[data-remediation-plan]').evaluate_all("els=>els.map(e=>e.dataset.remediationPlan)")
            before=plans()
            self.loc('@profilePlansMore').scroll_into_view_if_needed()
            self.snap('mas-planes')
            self.click('@profilePlansMore')
            self.p.locator('[data-remediation-plan]').nth(20).wait_for()
            after=plans()
            assert len(after)==len(set(after)) and len(before)==20 and len(after)>20 and after[:20]==before
            self.p.locator('[data-remediation-plan]').nth(20).scroll_into_view_if_needed()
            self.mark(70,'Consultar el estado de los planes individuales y paginar',f'Se amplió la lista desde 20 a {len(after)} planes sin perder ni duplicar los anteriores.')
        btn='[data-remediation-plan] [data-act=estOpenWs]'
        if self.visible(btn):
            link=self.loc(btn)
            link.scroll_into_view_if_needed()
            self.snap('enlace-refuerzo')
            aid=link.get_attribute('data-aid')
            self.click(link)
            self.wait('#ses-chat')
            assert aid in self.p.url
            self.mark(72,'Entrar al taller enlazado en el plan','El plan señala la misma asignación que se abre en el taller de refuerzo.')

    def switch(self):
        self.goto('estudiante/tutor',True)
        self.click('[data-act=estTutorOpen][data-id="'+SUBJECT+'"]')
        pick='#est-tutor-select'
        self.wait(pick)
        profiles=self.get('tutor/subjects/'+SUBJECT+'/tutors')['tutors']
        normal=[p for p in profiles if p.get('type')=='SUBJECT']
        assert len(normal)>=2
        for num,tutor in enumerate(normal[:2]+normal[:1]):
            self.select(pick,tutor['id'])
            self.wait('#sub-chat-inp')
            expect(self.loc(pick)).to_have_value(tutor['id'],timeout=8000)
            self.p.wait_for_timeout(450)
            expect(self.loc(pick)).to_have_value(tutor['id'],timeout=8000)
            self.snap('cambio-'+str(num))
        self.mark(35,'Comparar tutores de la misma matrícula','Se alternaron los dos perfiles y se volvió al primero sin enviar un mensaje ni iniciar otra conversación.')
        practice=next((p for p in profiles if p.get('assignedPractice')),None)
        if not practice:
            individual=next((p for p in profiles if p.get('type')=='REINFORCEMENT'),None)
            if individual:
                self.select(pick,individual['id'])
                expect(self.loc(pick)).to_have_value(individual['id'])
                self.wait('#sub-chat-inp')
                self.snap('refuerzo-individual')
                self.event('refuerzo individual',individual['name'],practica=False)
        if practice:
            self.select(pick,practice['id'])
            self.wait('[data-testid=remediation-message]')
            self.wait('[data-testid=remediation-history]')
            self.see('Tutor de refuerzo')
            self.mark(36,'Seleccionar una práctica en el tutor','La selección del tutor asignado abre el escenario y la conversación de refuerzo del alumno.')

    def check_classic(self):
        history=json.loads((self.folder/'E063.json').read_text('utf8'))
        requests=[e['target'] for e in history['acciones'] if e['target'].startswith('/api/v1/tutor/sessions/ses_') and e['target'].endswith('/restart')]
        prior=requests[-1].split('/')[-2]
        log=self.get('tutor/sessions/'+prior)['session']['log']
        print(self.actor,'respuesta clásica',[(v.get('text') or v.get('content')) for v in log if v.get('role') in ('student','me')][-1:])
    def recommended(self):
        self.goto('estudiante/profile',True)
        self.wait(CTX)
        self.wait('[data-profile-grades][data-state=success]')
        self.p.wait_for_timeout(550)
        btn='[data-act=estOpenWs]:has-text("Ir a practicar")'
        self.wait(btn)
        aid=self.loc(btn).get_attribute('data-aid')
        self.snap('siguiente-paso')
        message=self.loc('.card:has-text("Siguiente recomendación") h3').inner_text()
        print('Recomendación',self.actor,message[:95],aid)
        self.click(btn)
        self.wait('#ses-chat')
        assert aid in self.p.url
        self.snap('ir-practicar')
        if 'no hay una recomendación' not in message and 'Consultando' not in message:
            self.mark(65,'Leer la recomendación y abrir el taller','Se muestra la recomendación del perfil y el enlace abre la asignación indicada.')

    def counters(self):
        x=self.get('insight/student/usr_'+self.actor+'?sectionId='+SECTION+'&subjectId='+SUBJECT+'&view=summary')
        print(self.actor,str(x.get('profile',x).get('competencies'))[:680],str(x.get('recommendations',None))[:300])

    def lab(self):
        from estudiante_historial import SUB, SEC, OUT
        self.goto('estudiante/profile',True)
        row=next(r for r in self.get('student/enrollments')['enrollments'] if r['section_id']==SEC and r['subject_id']==SUB)
        self.select(SUBJECT_SELECTOR,row['enrollment_id'])
        self.asserttext(CTX,row['subject_name'])
        self.wait('[data-profile-grades][data-state=success]')
        self.p.wait_for_timeout(550)
        btn='[data-act=estOpenWs]:has-text("Ir a practicar")'
        self.wait(btn)
        aid=self.loc(btn).get_attribute('data-aid')
        report=self.get('insight/student/usr_'+self.actor+'?sectionId='+SEC+'&subjectId='+SUB+'&view=summary')
        counters=report['profile']['competencies']
        message=self.loc('.card:has-text("Siguiente recomendación") h3').inner_text()
        print('Recomendación',self.actor,message[:110],str(counters)[:310])
        self.snap('laboratorio')
        course=self.loc('[data-section-id="'+SEC+'"]')
        if course.count():
            course.scroll_into_view_if_needed()
            status=course.get_attribute('data-course-grade-status')
            print('Nota',status,course.inner_text()[:180])
            if status in ('READY','PARTIAL_COMPONENTS'):
                self.mark(68,'Consultar la nota de la asignatura','La sección de laboratorio muestra su estado y el aporte de las evaluaciones al cierre.')
        assert counters[0]['assistedEvidenceCount']>=3 and counters[0]['independentEvidenceCount']==0
        assert 'no hay una recomendación' not in message and 'Consultando' not in message
        assert aid in {json.loads(x.read_text('utf8'))['published']['assignment'] for x in OUT.glob('taller-*.json')}
        self.event('recomendación del perfil',message,id=aid)
        self.loc(btn).scroll_into_view_if_needed()
        self.snap('recomendacion')
        self.click(btn)
        self.wait('#ses-chat')
        assert aid in self.p.url
        self.mark(65,'Leer la recomendación y abrir el taller','Con tres evidencias asistidas y ninguna independiente, el perfil ofrece una recomendación y abre la práctica de la matrícula elegida.')

    def credit(self):
        assert self.actor=='E6'
        self.p.set_default_navigation_timeout(30000)
        self.tab('profile')
        row=next(r for r in self.get('student/enrollments')['enrollments'] if r['section_id']=='ux_section_3')
        self.select(SUBJECT_SELECTOR,row['enrollment_id'])
        self.wait('[data-profile-grades][data-state=success]')
        ledger='[data-testid=recovery-ledger]'
        self.wait(ledger)
        self.loc(ledger).scroll_into_view_if_needed()
        print(self.loc(ledger).inner_text()[:475])
        if self.visible('[data-credit-status=ACTIVE]'):
            self.asserttext('[data-credit-status=ACTIVE]','Crédito publicado')
            self.asserttext('[data-credit-status=ACTIVE]','8.00000000 puntos exactos')
            self.asserttext('[data-credit-status=ACTIVE]','delta oficial 4')
            self.snap('credito-activo')
            data=dict(credit=self.loc('[data-credit-status=ACTIVE]').get_attribute('data-credit-id'),events=self.events)
            (self.folder/'credito-activo.json').write_text(json.dumps(data,ensure_ascii=False,indent=1),'utf8')
        if self.visible('[data-credit-status=REVERTED]'):
            old=json.loads((self.folder/'credito-activo.json').read_text('utf8'))
            self.asserttext('[data-credit-status=REVERTED]','Crédito revertido')
            self.asserttext('[data-credit-status=REVERSAL]',old['credit'])
            self.events=old['events']+self.events
            self.ok(67,'Comparar el crédito de recuperación antes y después de la reversión','El alumno auxiliar E6 vio el crédito de 8 puntos, el delta oficial de 4 y la reversión asociada al crédito original en G3.')

    def delivered(self):
        start=len(self.events)
        self.p.set_default_navigation_timeout(32000)
        self.goto('estudiante/subjects',True)
        self.wait('[data-testid=student-assignment]')
        for _ in range(5):
            if self.visible(self.card):break
            self.click('@studentAssignmentsMore',600)
        self.asserttext(self.card,TITLE)
        self.loc(self.card).scroll_into_view_if_needed()
        self.snap('ficha-publicada')
        self.click(self.card+' [data-act=estOpenWs]')
        self.asserttext(SCORE,'Nota oficial publicada')
        self.click('@sesRefreshEvaluation')
        self.asserttext(SCORE,'Nota oficial publicada')
        previous=json.loads((self.folder/'E062.json').read_text('utf8'))
        event=next(e for e in previous['acciones'] if e['op']=='comprobar estado de evaluación')
        sid=event['target']
        session=self.get('tutor/sessions/'+sid)['session']
        assert session['assignmentId']==self.aid and session['workshopVersionNumber']==self.version and self.aid in self.p.url
        status=self.get('evaluator/sessions/'+sid+'/status')
        assert status['status']=='PUBLISHED'
        self.asserttext(SCORE,str(status['finalScore'])+' / 5')
        self.loc(SCORE).scroll_into_view_if_needed()
        self.snap('estado-publicado')
        self.click('@estGoProfile')
        self.enrollment()
        self.wait('[data-profile-grades][data-state=success]')
        query='evaluator/my-grades?sectionId='+SECTION+'&limit=20'
        for _ in range(6):
            res=self.get(query)
            grade=next((g for g in res['grades'] if g['assignmentId']==self.aid),None)
            if grade or not self.visible('@profileGradesMore'):break
            self.click('@profileGradesMore',400)
            query='evaluator/my-grades?sectionId='+SECTION+'&limit=20&cursor='+res['page']['nextCursor']
        assert grade
        entry='[data-official-grade="'+grade['id']+'"]'
        self.asserttext(entry,TITLE)
        self.loc(entry).scroll_into_view_if_needed()
        self.asserttext(entry,str(grade.get('finalScoreExact') or grade['finalScore']))
        self.snap('perfil-publicado')
        evidence=dict(assignment=self.aid,session=sid,version=self.version,first=event['estado'],current=status['status'],grade=status['finalScore'],profile=grade['id'],events=self.events[start:])
        (self.folder/'estado-publicado.json').write_text(json.dumps(evidence,indent=1,ensure_ascii=False),'utf8')
        print(self.actor,evidence['first'],evidence['current'],evidence['grade'])

    def audit_access(self):
        start=len(self.events)
        self.p.set_default_navigation_timeout(30000)
        classic=json.loads((ROOT/SUITE/'serie'/'classic.json').read_text('utf8'))['published']
        aid=classic['assignment']
        row=next(x for x in self.get('student/assignments?assignmentId='+aid)['assignments'] if x['assignment_id']==aid)
        assert row['session_id']
        current=self.get('tutor/sessions/'+row['session_id'])['session']
        assert current['assignmentId']==aid and current.get('scoringPolicy') in (None,'RUBRIC_LEGACY')
        data=self.get('student/assignments/'+aid)['workshop']
        self.supplemental('classic')
        if not self.visible('[role=tab]:has-text("Guía")'):self.click('@sesOpenCases')
        self.click('[role=tab]:has-text("Guía")')
        self.wait('[role=tabpanel] .cfgrow')
        pane=self.loc('[role=tabpanel]')
        actual=pane.inner_text()
        self.loc('[role=tabpanel] .cfgrow:has-text("Rúbrica")').scroll_into_view_if_needed()
        self.snap('guia-clasica')
        print(self.actor,'Clásica',actual[-450:])
        self.goto('estudiante/profile',True)
        self.enrollment()
        self.wait('[data-profile-grades][data-state=success]')
        self.wait(NOTE)
        self.p.wait_for_load_state('networkidle')
        self.p.wait_for_timeout(550)
        self.loc(NOTE).scroll_into_view_if_needed()
        self.snap('detalle-perfil')
        details=self.loc(NOTE).inner_text()
        summary=self.get('insight/student/usr_'+self.actor+'?sectionId='+SECTION+'&subjectId='+SUBJECT+'&view=summary')
        aliases=('rubricSpec','rubricCriteria','competencyIds','compIds','evidences','evidence')
        fields={n:n in data for n in aliases}
        assert self.loc('.split .list').count()>0
        competence=self.loc('.split .list').inner_text()
        records=summary['profile']['competencies']
        assert not any(e['op'] in ['POST','PATCH','PUT','DELETE'] and e['target'].startswith('/api/v1/tutor/') for e in self.events[start:])
        full=self.get('insight/student/usr_'+self.actor+'?sectionId='+SECTION+'&subjectId='+SUBJECT+'&view=full')
        hist=[len(c.get('history',[])) for c in full['profile']['competencies']]
        payload=dict(assignment=aid,mode=current.get('scoringPolicy'),fields=fields,keys=sorted(data.keys()),guide=actual,profile=competence,
             fullApiHistoryLengths=hist,itemsWithCompetency=sum(1 for ph in data['phases'] for item in ph['items'] if item.get('competencyId')),
             insightFields=sorted(summary['profile'].keys()),competencyFields=sorted(records[0].keys()) if records else [],historyLengths=[len(c.get('history',[])) for c in records],
             feedback=details[:460],actions=self.events[start:])
        (self.folder/'auditoria-detalle.json').write_text(json.dumps(payload,indent=1,ensure_ascii=False),'utf8')
        print(self.actor,fields,payload['historyLengths'],details[:90])

    def history_ui(self):
        from estudiante_historial import SEC
        start=len(self.events)
        self.p.set_default_navigation_timeout(30000)
        self.goto('estudiante/profile',True)
        enrollments={r['section_id']:r for r in self.get('student/enrollments')['enrollments']}
        history='[data-testid=profile-evidence-history]'
        btn='@profileHistory'
        reports=[]
        def select(section):
            row=enrollments[section]
            self.select(SUBJECT_SELECTOR,row['enrollment_id'])
            self.asserttext(CTX,row['subject_name'])
            self.wait('[data-profile-grades][data-state=success]')
            self.wait(btn)
            self.p.wait_for_load_state('networkidle')
            self.p.wait_for_timeout(550)
            assert self.loc(SUBJECT_SELECTOR).input_value()==row['enrollment_id']
        def check(section,name):
            row=enrollments[section]
            if not self.visible(history):
                with self.p.expect_response(lambda res:'view=full' in res.url and '/insight/student/' in res.url) as op:
                    self.click(btn)
                response=op.value
                assert response.ok
                profile=response.json()['profile']
                assert profile['studentId']=='usr_'+self.actor and profile['sectionId']==section and profile['subjectId']==row['subject_id']
            else:
                profile=self.get('insight/student/usr_'+self.actor+'?sectionId='+section+'&subjectId='+row['subject_id']+'&view=full')['profile']
            self.wait(history)
            rendered=self.p.locator(history+' [data-history-grade]').evaluate_all('els=>els.map(el=>[el.dataset.historyGrade,el.innerText])')
            seen=self.p.locator('[data-official-grade]').evaluate_all('els=>els.map(el=>el.dataset.officialGrade)')
            grades={}
            query='evaluator/my-grades?sectionId='+section+'&limit=20'
            while True:
                data=self.get(query)
                grades.update({g['id']:g for g in data['grades']})
                if set(seen)<=set(grades) or not data.get('page',{}).get('hasMore'):break
                query='evaluator/my-grades?sectionId='+section+'&limit=20&cursor='+data['page']['nextCursor']
            assert set(seen)<=set(grades)
            expected=[]
            for comp in profile['competencies']:
                ordered=sorted(comp.get('history') or [],key=lambda x:x.get('confirmedAt') or 0)
                latest={e['evaluationId']:e for e in ordered if e['status']=='CONFIRMED_TEACHER'}
                for item in latest.values():
                    key=item['evaluationId']
                    if item['status']=='CONFIRMED_TEACHER' and key in seen and grades[key]['assignmentId']==item['assignmentId']:
                        expected.append((key,comp['competencyName'],item['independenceMode']))
            print(self.actor,name,len(expected),'registros esperados',len(rendered),'visibles',len(seen),'notas')
            assert expected and sorted(k for k,text in rendered)==sorted(k for k,_,_ in expected)
            text=self.loc(NOTE).inner_text()
            for key,comp,mode in expected:
                assert any(k==key and comp in line and grades[key]['workshopTitle'] in line and ('Con ayuda' if mode=='ASSISTED' else 'Sin ayuda') in line for k,line in rendered)
                if grades[key].get('teacherNote'):assert grades[key]['teacherNote'] in text
            assert any(g.get('teacherNote') for g in grades.values())
            assert self.loc('.split .list').count() and 'Origen' in self.loc('.split .list').inner_text()
            counts=self.p.locator('[data-testid=profile-evidence-counts]').all_inner_texts()
            source=['Evidencias sin ayuda ('+str(comp['independentEvidenceCount'])+') · Con ayuda ('+str(comp['assistedEvidenceCount'])+')'
                    for comp in profile['competencies'] if comp['status']=='CONFIRMED_TEACHER']
            assert counts==source and len(counts)>0,(counts,source)
            self.event('contrastar recuentos de evidencias por competencia',section,values=counts)
            self.loc(btn).scroll_into_view_if_needed()
            self.snap(name)
            self.loc(NOTE+' h3').scroll_into_view_if_needed()
            self.snap(name+'-comentarios')
            reports.append(dict(step=name,section=section,records=len(expected),grades=len(seen),items=rendered))
            return {k for k,text in rendered}
        select(SECTION)
        initial=check(SECTION,'historial-matematicas')
        self.click(btn)
        assert not self.visible(history)
        self.click(btn)
        self.wait(history)
        assert self.visible('@profileGradesMore')
        self.click('@profileGradesMore')
        self.p.locator('[data-official-grade]').nth(20).wait_for()
        more=check(SECTION,'historial-ampliado')
        assert initial<more
        select(SEC)
        assert not self.visible(history)
        lab=check(SEC,'historial-laboratorio')
        assert lab.isdisjoint(more)
        select(SECTION)
        assert check(SECTION,'historial-regreso')==more
        assert not [e for e in self.events[start:] if e['op'] in ['POST','PUT','PATCH','DELETE']]
        assert not self.errors
        result=dict(actor=self.actor,case='E069',mode='Lectura de registros confirmados y calificaciones publicadas',reports=reports,events=self.events[start:])
        result['profileScope']='Última confirmación por evaluación y competencia de las notas publicadas en la sección'
        (self.folder/'historial-verificado.json').write_text(json.dumps(result,indent=1,ensure_ascii=False),'utf8')
        self.loc(btn).scroll_into_view_if_needed()
        self.event('comparar historial con notas y comentarios publicados','historial-verificado.json',materiaInicial=len(more),segundaMateria=len(lab),solapamiento=len(lab&more))
        self.ok(69,'Comparar dominio, evidencias y comentarios publicados',
          f'Se contrastaron los recuentos con y sin ayuda, el origen del dominio y los comentarios publicados junto a {len(more)} evidencias de Matemáticas y {len(lab)} de laboratorio, sin mezclar materias.')

    def profile_regression(self):
        start=len(self.events)
        self.p.set_default_navigation_timeout(30000)
        self.goto('estudiante/profile',True)
        if self.actor=='E6':
            row=next(r for r in self.get('student/enrollments')['enrollments'] if r['section_id']=='ux_section_3')
            self.select(SUBJECT_SELECTOR,row['enrollment_id'])
            self.wait('[data-credit-status=REVERTED]')
            self.asserttext('[data-credit-status=REVERSAL]',json.loads((self.folder/'credito-activo.json').read_text('utf8'))['credit'])
            self.wait('@profileHistory')
            self.p.wait_for_load_state('networkidle')
            self.click('@profileHistory')
            self.wait('[data-testid=profile-evidence-history]')
            self.asserttext('[data-credit-status=REVERTED]','Crédito revertido')
            self.loc('[data-credit-status=REVERTED]').scroll_into_view_if_needed()
            self.snap('regresion-credito')
            cases=['E067']
        else:
            from estudiante_historial import SEC
            row=self.enrollment()
            self.wait('[data-profile-grades][data-state=success]')
            self.p.wait_for_load_state('networkidle')
            self.click('@profileRetry')
            self.wait('@profileHistory')
            self.p.wait_for_load_state('networkidle')
            assert self.loc(SUBJECT_SELECTOR).input_value()==row['enrollment_id']
            assert re.search(r'Intentos totales: [0-9]+',self.text()) and re.search(r'Ayudas recibidas: [0-9]+',self.text())
            self.snap('regresion-actualizar')
            self.click('@profilePlansMore')
            self.p.locator('[data-remediation-plan]').nth(20).wait_for()
            before=self.p.locator('[data-remediation-plan]').count()
            assert before>20
            self.click('@profileOpenRemediation')
            self.wait('[data-testid=remediation-history]')
            self.loc('[data-testid=remediation-history]').scroll_into_view_if_needed()
            self.snap('regresion-refuerzo')
            self.click('@profileHistory')
            self.wait('[data-history-grade]')
            assert self.visible('[data-testid=remediation-history]') and self.p.locator('[data-remediation-plan]').count()==before
            self.wait('[data-remediation-plan] [data-act=estOpenWs]')
            alternate=next(r for r in self.get('student/enrollments')['enrollments'] if r['section_id']==SEC)
            self.select(SUBJECT_SELECTOR,alternate['enrollment_id'])
            self.wait('[data-section-id="'+SEC+'"][data-course-grade-status=READY]')
            self.see('Asignar taller de afianzamiento')
            self.wait('[data-act=estOpenWs]:has-text("Ir a practicar")')
            self.snap('regresion-recomendacion')
            self.loc('[data-section-id="'+SEC+'"]').scroll_into_view_if_needed()
            self.snap('regresion-curso')
            cases=['E064','E065','E068','E070','E071']
        assert not self.errors
        assert not [e for e in self.events[start:] if e['op'] in ['POST','PUT','PATCH','DELETE']]
        (self.folder/'regresion-perfil.json').write_text(json.dumps(dict(actor=self.actor,checks=cases,events=self.events[start:]),indent=1,ensure_ascii=False),'utf8')
        print(self.actor,'regresión de lectura',cases)

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--users',nargs='+',default=list(PRIMARY))
    parser.add_argument('--steps',nargs='+',default=['delivery'])
    args=parser.parse_args()
    state=json.loads(STATE.read_text('utf8'))
    assert state['url']==BASE
    problems=[]
    with sync_playwright() as pw:
        browser=pw.chromium.launch()
        try:
            for actor in args.users:
                r=Learner(browser,actor,state)
                try:
                    r.login()
                    for name in args.steps:
                        r.step(name,getattr(r,name))
                    problems.extend(actor+' '+name for name in r.errors_seen)
                finally:
                    r.c.close()
        finally:
            browser.close()
    if problems:raise SystemExit(', '.join(problems))

if __name__=='__main__':
    main()
