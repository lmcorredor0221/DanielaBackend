"""Revisión sin proveedor, entrega de práctica sin aviso en G3 y prueba de lectura."""
from datetime import datetime,timedelta,timezone
from docente_base import *

SEL='[data-act=crPub][data-m="{}"]'

def action(e,selector,endpoint,method='POST'):
    assert method in ['GET','POST','PUT']
    with e.page.expect_response(lambda p:p.request.method==method and urlsplit(p.url).path.endswith(endpoint),timeout=9000) as resp:
        e.click(selector,220)
    z=resp.value
    assert z.ok,(endpoint,z.status,z.text()[:400])
    return z.json()

def openagain(e):
    r=e.r
    r.goto('docente/create',True)
    if r.p.get_by_text('Explorar por mi cuenta').filter(visible=True).count():
        r.click(r.p.get_by_role('button',name='Explorar por mi cuenta'))
    r.wait('#studio-class')
    if e.val('#studio-class')!='ux_section_3':r.select('#studio-class','ux_section_3')
    r.wait(f'[data-act=crOpenDraft][data-draft="{e.id}"]')
    e.click(f'@crOpenDraft[data-draft="{e.id}"]',390)
    assert e.title in r.text()

def delivery_save(e):
    data=action(e,SEL.format('draft'),'/drafts/'+e.id,'PUT')['draft']
    for key in ['revision','publication']:
        assert e.read(e.id)[key]==data[key]
    return data['publication']

def stage2(e):
    e.click('@crStep[data-k="publish"]')
    prepared=action(e,SEL.format('prepare'),'/prepare-publication')['draft']
    e.r.wait(SEL.format('approve'))
    return prepared

def entrega(r):
    e=seeded(r,'entrega',True)
    e.click('@crStep[data-k="publish"]')
    due=(datetime.now(timezone(timedelta(hours=-5)))+timedelta(days=7)).replace(hour=17,minute=42,second=0,microsecond=0)
    for mode in ['Híbrida','Automática','Manual']:
        e.fields('.d7-delivery ',sec='ux_section_3',evalMode=mode)
        e.put('[data-bind="creator.pub.notify"]',False)
        if mode=='Híbrida':
            e.fields('.d7-delivery ',type='Calificable',weight=13,due=due.date().isoformat(),dueTime='17:42')
        else:e.fields('.d7-delivery ',type='Formativo')
        p=delivery_save(e)
        assert p['targetSectionIds']==['ux_section_3'] and not p.get('notify') and p['evalMode']==mode,p
        assert p['dueDate']==int(due.timestamp()*1000) and p['isGraded']==(mode=='Híbrida') and p['weight']==(13 if mode=='Híbrida' else 0),p
        r.event('verificación entrega',mode,peso=p['weight'],vence=p['dueDate'],seccion=p['targetSectionIds'][0])
    r.ok(251,'Guardar tres modos para G3','Se guardaron las modalidades híbrida, automática y manual en el grupo sin estudiantes.')
    r.ok(252,'Programar entrega en hora de Bogotá','Se guardó un peso del 13 % en borrador y luego se sustituyó por práctica del 0 %. Las 17:42 se convirtieron a 22:42 UTC.')
    modal(e,'@crManualWelcome')
    opening='Hoy resolverás tres problemas de cálculo de masas en kilogramos.'
    e.submit(opening=opening)
    r.wait('[data-in=crWelcomeEdit]')
    text=e.val('[data-in=crWelcomeEdit]')
    welcome=e.read(e.id)['config']['pedagogicalWelcome']
    e.test(242,'Redactar bienvenida sin proveedor','El texto recuperado incluye la apertura escrita y las reglas públicas agregadas por el servidor.',opening in text and len(text)>len(opening)+30 and welcome['opening']==opening and welcome['text']==text)
    d=action(e,SEL.format('reviewManual'),'/review')['draft']
    r.wait(SEL.format('prepare'))
    e.test(253,'Registrar revisión manual','Se confirmó la revisión personal y el servidor informó que estaba vigente.',d['status']=='IN_REVIEW' and d['pedagogicalReviewState']=='CURRENT' and d['contentHash'])
    prepared=action(e,SEL.format('prepare'),'/prepare-publication')['draft']
    r.wait(SEL.format('approve'))
    e.test(254,'Preparar versión','La versión preparada tiene revisión vigente y contenido identificado.',prepared['status']=='IN_REVIEW' and prepared['contentHash'] and not prepared.get('approval'))
    first=e.page
    second=r.c.new_page()
    second.on('response',r.response)
    second.on('dialog',lambda d:d.accept())
    second.on('pageerror',lambda er:r.errors.append(str(er)))
    r.p=e.page=second
    second.set_default_timeout(5000)
    try:
        openagain(e)
        other=stage2(e)
        assert prepared['contentHash']==other['contentHash'] and prepared['revision']==other['revision']
        r.event('segunda pestaña',e.id,revision=other['revision'],estado='pendiente de aprobar')
        r.snap('D257-pendiente')
    finally:
        r.p=e.page=first
        first.bring_to_front()
    approved=action(e,SEL.format('approve'),'/approve')['draft']
    r.wait(SEL.format('publish'))
    assert approved['status']=='APPROVED' and approved['approval']['draftRevision']==approved['revision']
    e.test(255,'Aprobar la revisión preparada','La aprobación identifica el mismo contenido preparado y exige otro clic para publicar.',approved['contentHash']==approved['approval']['contentHash']==prepared['contentHash'])
    p=approved['publication']
    assert p['targetSectionIds']==['ux_section_3'] and not p['isGraded'] and p['weight']==0 and not p.get('notify')
    result=action(e,SEL.format('publish'),'/publish')
    r.wait('@goWeights')
    aid=result['assignments'][0]['id']
    wid=result.get('workshopId') or result['workshop']['id']
    r.event('recibo',e.id,taller=wid,asignacion=aid)
    e.test(256,'Publicar la práctica en G3','El recibo confirma una única asignación en el grupo vacío, sin nota ni aviso.',wid and aid and len(result['assignments'])==1 and result['assignments'][0]['sectionId']=='ux_section_3' and e.read(e.id)['status']=='PUBLISHED')
    e.click('@goWeights',350)
    e.test(258,'Abrir la ponderación','Desde el recibo se llegó a la página de pesos sin modificarlos.',r.p.url.endswith('/docente/weights') and 'peso' in r.text().lower())
    r.p=e.page=second
    second.bring_to_front()
    try:
        saved=action(e,SEL.format('approve'),'/publication-readiness','GET')['readiness']
        r.wait('@goWeights')
        rec=saved['publishedResult']
        assert (rec.get('workshopId') or rec['workshop']['id'])==wid and rec['assignments'][0]['id']==aid
        e.test(257,'Recuperar publicación ya confirmada','Al aprobar en la segunda pestaña desactualizada, la interfaz recuperó el mismo recibo por consulta sin repetir publicación. Se ejercitó un conflicto real, sin provocar un corte de red.',saved['state']=='PUBLISHED' and sum(v['op']=='POST' and v['target'].endswith('/publish') for v in r.events)==1)
    finally:
        second.close()
        r.p=e.page=first
        first.bring_to_front()

def prueba(r):
    e=seeded(r,'prueba',True)
    e.click('@crStep[data-k="test"]')
    p=action(e,'@crSbStart','/preview')['preview']
    r.wait('#cr-sbin')
    saved=e.read(e.id)
    item=saved_item(saved)
    assert p['draftId']==e.id and saved['revision']==p['draftRevision'] and p['currentItem']['itemId']==item['id']
    assert item['mathVerificationPolicy']=={'version':1,'verificationMode':'DETERMINISTIC','normalizationMode':'RULES_ONLY'} and item.get('semanticVerificationRequired') is not True
    assert item['mathVerification']['kind']=='NUMERIC' and item['mathVerification']['expectedExpression']=='2'
    assert not item.get('assessmentSpec') and not saved['config'].get('responsePolicy') and saved['config']['hintGenerationMode']=='TEACHER'
    r.event('prueba en servidor',p['previewId'],revision=p['draftRevision'],verificador='DETERMINISTIC/RULES_ONLY')
    e.test(246,'Probar la revisión actual','Se obtuvo una sesión de prueba real sobre la revisión vigente y su primera pregunta.',p['origin']=='SERVER_PREVIEW_SANDBOX' and p['previewUsage']['providerCalls']==0)
    e.click('@crSbToggleEditor')
    assert e.q('@crSbToggleEditor').first.get_attribute('aria-expanded')=='true'
    path='/previews/'+p['previewId']+'/turn'
    clar=action(e,'@crSbClarify',path)
    assert clar['previewUsage']['providerCalls']==0 and clar['totals']['attempts']==0 and clar['reply']
    e.put('#cr-sbin','2')
    turn=action(e,'@crSbSend',path)
    assert turn['generatedBy']=='deterministic' and turn['previewUsage']['providerCalls']==0
    e.test(249,'Ensayar respuesta en el editor ampliado','Se aclaró la consigna sin consumir intentos y la respuesta numérica pasó por el motor de reglas. Se avanzó a la segunda pregunta, sin proveedor.',turn['currentItem']['itemId']==saved_item(saved,1)['id'] and turn['totals']['attempts']==1 and not turn['totals']['hints'])
    e.put('#cr-sbin','16')
    e.click('@crStep[data-k="proposal"]')
    e.click('@crSettings')
    e.fields('#d7-settings ',evalMode='Híbrida',minConfidence=82)
    e.page.keyboard.press('Tab')
    fresh=e.save()
    assert fresh['revision']>p['draftRevision']
    openagain(e)
    e.click('@crStep[data-k="test"]')
    preview=action(e,'@crSbResume','/preview','GET')['preview']
    r.wait('[data-testid=preview-outdated]')
    assert preview['previewId']==p['previewId'] and p['draftRevision']==preview['draftRevision']
    e.test(247,'Reabrir tras guardar otra revisión','El navegador conservó el texto pendiente, el intento anterior y el aviso de revisión desactualizada.',e.val('#cr-sbin')=='16' and preview['totals']==turn['totals'])
    new=action(e,'@crSbAdopt','/adopt-assessment-revision')['preview']
    assert new['previewId']==p['previewId'] and new['draftRevision']==fresh['revision'] and new['totals']==turn['totals']
    e.test(248,'Actualizar las reglas en la prueba','Se adoptó la nueva revisión sin perder el intento ya evaluado ni la respuesta pendiente.',e.val('#cr-sbin')=='16' and not e.vis('[data-testid=preview-outdated]') and new['previewUsage']['providerCalls']==0)

def diagnostico(r):
    e=seeded(r,'diagnóstico',True)
    for i in range(3):
        if i:e.locate(i)
        modal(e,act('crItemAssessment',i))
        if not e.q('#overlay [name=r0_label]').count():e.click('@crAssessmentAdd')
        key='c0_req_'+e.val('#overlay [name=r0_id]')
        e.submit(r0_label='Resultado numérico',r0_description='Calcula el valor correcto en kilogramos.',r0_criterion='crit1',c0_label='Masa numérica',c0_weight=100,c0_criterion='crit1',**{key:True})
        assert not e.vis('#overlay form'),r.text()[-310:]
    modal(e,'@crResponsePolicy')
    e.submit(attempts=4,helps=2,recommend=2)
    e.click('@crStep[data-k="test"]')
    p=action(e,'@crSbStart','/preview')['preview']
    r.wait('#cr-sbin')
    saved=e.read(e.id)
    assert saved['config']['responsePolicy']['version']==2
    item=saved_item(saved)
    clar=action(e,'@crSbClarify','/previews/'+p['previewId']+'/turn')
    assert clar['previewUsage']['providerCalls']==0 and clar['totals']['attempts']==0 and clar['reply']
    diag=action(e,'@crSbDiagnostics','/preview-diagnostics','GET')['diagnostics']
    r.see('Diagnóstico de los últimos turnos')
    e.test(250,'Examinar el diagnóstico','La consulta del docente devolvió el histórico de la primera pregunta de esta revisión.',any(d['item_id']==item['id'] and int(d['draft_revision'])==p['draftRevision'] for d in diag))
