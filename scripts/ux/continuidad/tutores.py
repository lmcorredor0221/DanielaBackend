"""Administración de tutores de la materia y registros de comprobación."""
from recorrido import execute
import time


def create(r,name):
    r.click('@pedCreateTutor')
    r.fill('#overlay [name=name]',name)
    r.select('[name=audienceScope]','SELECTED_STUDENTS')
    r.submit('modalSubmit')
    r.see(name)
    assert 'Borrador' in card(r,name).inner_text()


def card(r,name):
    return r.p.locator('article.card').filter(has_text=name).first


def menu(r,name,action):
    c=card(r,name)
    if not c.locator('details[open]').count():
        r.click(c.locator('summary'))
    r.click(c.locator('[data-act='+action+']'))


def tab(r,t):
    r.click(f'[data-act=pedTutorTab][data-tab={t}]',380)
    assert t in r.p.url


def nombre():
    return 'Tutor de igualdad '+str(time.time_ns())[-8:]


def biblioteca(r):
    r.login()
    r.tab('tutors')
    name=nombre()
    create(r,name)
    r.ok(51,'Crear tutor para alumnado elegido','Se creó el perfil en borrador, sin acceso general.')
    r.select('select[name=type]','SUBJECT')
    r.select('select[name=status]','DRAFT')
    r.fill('input[name=query]',name)
    r.submit('tutorLibrarySearch')
    r.click('@pedTutorLibraryReload',500)
    assert r.p.locator('article.card').count()==1 and name in r.text()
    r.ok(50,'Filtrar biblioteca por tipo, estado y nombre','Solo queda el perfil solicitado al actualizar.')
    menu(r,name,'pedTutorRename')
    r.fill('#overlay [name=name]',name+' revisado')
    r.submit('modalSubmit')
    name+=' revisado'
    r.see(name)
    r.ok(61,'Renombrar el perfil','La tarjeta presenta el nuevo nombre.')
    menu(r,name,'pedTutorDelete')
    r.fill('[name=reason]','Fin de la prueba aislada de borrador')
    r.submit('modalSubmit')
    r.see('Borrador eliminado')
    assert not card(r,name).count()
    r.ok(63,'Eliminar borrador sin uso','El borrador sin sesiones ya no aparece tras confirmar el motivo.')


def tutor(r):
    r.login()
    r.tab('tutors')
    name=nombre()
    create(r,name)
    r.click(card(r,name).locator('[data-act=pedLibrarySelectTutor]'),500)
    for t in ['fuentes','estudiantes','seguimiento','prueba','configuracion']:
        tab(r,t)
    r.wait('[data-field=objective]')
    r.ok(52,'Abrir las cinco vistas del tutor','Las cinco rutas conservaron la ficha seleccionada.')
    values=dict(objective='Despejar una incógnita manteniendo la igualdad.',
                interactionPolicy='Formula una pregunta orientadora por turno.',
                hintsPolicy='Pide una justificación antes de la segunda pista.',
                outOfScope='No resolver tareas de asignaturas distintas.')
    for k,v in values.items():
        r.fill(f'[data-field={k}]',v)
    r.select('[data-field=language]','es')
    assert all(r.loc(f'[data-field={k}]').input_value()==v for k,v in values.items())
    r.ok(53,'Personalizar el acompañamiento','Quedaron editados objetivo, interacción, alcance, pistas e idioma.')
    for regla in ['Pedir una comprobación al final.','Regla de prueba.']:
        r.click('@pedAddRule')
        r.fill('[name=rule]',regla)
        r.submit('modalSubmit')
        r.see(regla)
    r.click(r.p.locator('.tutor-rules .li').filter(has_text=regla).locator('[data-act=pedDelItem]'))
    assert regla not in r.text() and 'Pedir una comprobación' in r.text()
    r.ok(54,'Añadir y retirar reglas','Se eliminó únicamente la segunda regla.')
    tab(r,'fuentes')
    for mode in ['AI_ONLY','STRICT_DOCS','HYBRID']:
        r.select('[data-chg=pedSubKMode]',mode)
        assert r.loc('[data-chg=pedSubKMode]').input_value()==mode
    r.click('[data-chg=pedSourceToggle]:enabled:not(:checked)')
    assert r.p.locator('[data-chg=pedSourceToggle]:checked').count()
    r.ok(55,'Alternar tres modos y seleccionar material','Se eligió una fuente del curso en modo híbrido.')
    r.click('@pedSaveTutorDraft')
    r.see('Borrador del tutor guardado')
    tab(r,'prueba')
    r.see('Borrador guardado')
    r.ok(56,'Persistir borrador','Se identifica la revisión guardada desde la pestaña de prueba.')
    r.click('@pedTutorReadiness')
    r.see('Requisitos cumplidos')
    r.ok(58,'Comprobar requisitos','La revisión está lista para activar.')
    r.click('@pedTutorPreview')
    r.wait('[data-testid=subject-tutor-preview]')
    r.click('@modalClose')
    r.click('@pedTutorPreview')
    r.wait('[name=studentMessage]')
    assert any(x['op']=='confirmar' and 'prueba guardada' in x['target'] for x in r.events)
    r.ok(59,'Abrir y continuar prueba aislada','La conversación de prueba se recupera sin enviar mensajes al modelo.')
    r.click('@modalClose')
    r.click('@pedActivateTutor')
    r.see('Tutor activado en la versión')
    r.ok(60,'Activar cambios','Se confirmó la nueva versión del tutor.')
    tab(r,'configuracion')
    assert r.loc('[data-field=objective]').input_value()==values['objective']
    r.fill('[data-field=objective]','Este objetivo se retirará antes de publicar.')
    r.click('@pedSaveTutorDraft')
    r.see('Borrador del tutor guardado')
    tab(r,'prueba')
    r.click('@pedDiscardTutorDraft')
    r.see('Se descartó el borrador')
    tab(r,'configuracion')
    assert r.loc('[data-field=objective]').input_value()==values['objective']
    r.ok(57,'Descartar una segunda revisión','El objetivo publicado se recupera sin el texto descartado.')
    r.click('@goTutorLibrary')
    r.see(name)
    ciclo(r,name)
    asignar(r,name)


def ciclo(r,name):
    for op,status in [('pause','Pausado'),('resume','Activo'),('archive','Archivado'),('restore','Pausado'),('resume','Activo')]:
        menu(r,name,'pedTutorLifecycle][data-action='+op)
        r.fill('[name=reason]','Cambio por revisión docente')
        r.submit('modalSubmit')
        card(r,name).get_by_text(status,exact=True).wait_for()
    r.ok(62,'Verificar ciclo de vida','Pausa, reanudación, archivo, restauración en pausa y nueva reanudación confirmados.')


def asignar(r,name):
    menu(r,name,'pedTutorAssign')
    r.click('input[name=studentId]')
    r.submit('modalSubmit')
    r.see('Tutor asignado a 1')
    r.ok(64,'Dar acceso a un estudiante','Se confirmó una asignación individual.')
    menu(r,name,'pedTutorAssignments')
    for op,status in [('PAUSED','PAUSED'),('IN_PROGRESS','IN_PROGRESS')]:
        r.click(f'[data-act=pedTutorAssignmentStatus][data-status={op}]')
        r.see(status)
    r.ok(65,'Pausar y reanudar la asignación','La asignación pasa a pausa y vuelve al estado en curso.')
    r.click('@pedRecordTutorProgress')
    r.wait('select[name=objectiveId]')
    assert all(not r.loc(f'[name={k}]').input_value() for k in ('objectiveId','achievementPercent','independence'))
    r.snap('eleccion-progreso')
    target=r.p.locator('select[name=objectiveId] option').filter(has_text='Despejar una variable').first.get_attribute('value')
    r.select('select[name=objectiveId]',target)
    r.fill('[name=evidenceId]','observacion_igualdad_01')
    r.fill('[name=achievementPercent]','84')
    before=len([x for x in r.events if x['op']=='POST'])
    r.submit('modalSubmit')
    r.see('Completa el porcentaje y la condición')
    assert len([x for x in r.events if x['op']=='POST'])==before
    r.select('[name=independence]','INDEPENDENT')
    r.submit('modalSubmit')
    r.see('Evidencia agregada')
    r.ok(67,'Registrar una comprobación individual','Se recibió la confirmación del servidor para el logro del 84 %.')
    menu(r,name,'pedTutorProgress')
    r.see('84%')
    assert 'INDEPENDENT' in r.text()
    r.ok(66,'Verificar avance registrado','Se recuperó el 84 % con logro independiente en la ficha de progreso.')
    r.click('@modalClose')
    distinta(r,name)


def distinta(r,name):
    def other(route,url):
        if url.path.endswith('/assignments') and '/tutor/' in url.path and route.request.method=='GET':
            res=route.fetch()
            data=res.json()
            data["assignments"][0]["offeringId"]="otra_edicion"
            route.fulfill(response=res,json=data)
            return True
        return False
    r.hook=other
    menu(r,name,'pedTutorAssignments')
    r.click('@pedRecordTutorProgress')
    r.wait('[name=achievementPercent]')
    r.snap('edicion-ajena')
    assert not r.loc('select[name=objectiveId]').count()
    assert r.loc('[name=manualObjective]').count()==1
    r.hook=None


def politica(r):
    r.login()
    r.tab('tutors')
    r.click('@pedReinforcementPolicy')
    selects=dict(enabled='true',requireTeacherReview='true',autoAssignConfirmedGaps='false',
                 shareProfileByScope='true',requireTransferCheck='true')
    numbers=dict(maxActivePerStudent='3',readinessThresholdPercent='83',minIndependentChecks='3',
                 cohortMinLearners='4',cohortMinPrevalencePercent='25')
    for k,v in selects.items():
        r.select(f'[name={k}]',v)
    for k,v in numbers.items():
        r.fill(f'[name={k}]',v)
    r.submit('modalSubmit')
    r.see('Política de refuerzo y preparación actualizada')
    r.click('@pedReinforcementPolicy')
    r.wait('[name=enabled]')
    assert all(r.loc(f'[name={k}]').input_value()==v for k,v in {**selects,**numbers}.items())
    r.ok(69,'Configurar política de refuerzo','Se recuperan revisión docente y máximo de tres refuerzos tras guardar.')
    r.loc('[name=cohortMinPrevalencePercent]').scroll_into_view_if_needed()
    r.ok(70,'Definir preparación y prevalencia','Persistieron 83 %, tres comprobaciones, transferencia y grupo de cuatro al 25 %.')


def refuerzo(r):
    r.login()
    r.tab('tutors')
    name='Apoyo con el despeje'
    if r.loc('@pedCreateReinforcement').count():
        r.click('@pedCreateReinforcement')
        r.fill('#overlay [name=name]',name)
        r.submit('modalSubmit')
    r.see(name)
    menu(r,name,'pedTutorAssignments')
    r.see('PENDING_REVIEW')
    assert 'Estudiante 2' in r.loc('#overlay .li').inner_text()
    r.ok(68,'Crear refuerzo a partir de un diagnóstico','El refuerzo quedó en borrador con asignación pendiente para el estudiante del diagnóstico.')


if __name__=='__main__':
    execute('tutores',['D'],[biblioteca,politica,tutor,refuerzo])
