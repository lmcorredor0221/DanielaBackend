"""Complemento de E037 en la institución sin proveedor. Solo respuesta documental de cobertura nula."""
import uuid
from estudiante_ciclo import *
OFFER=SUB+'_1'
QUERY='¿Cómo evolucionan los glaciares antárticos?'
KS='/api/v1/knowledge/subjects/'+SUB
def write(name,data):
    (OUT/(name+'.json')).write_text(json.dumps(data,indent=1,ensure_ascii=False),'utf8')
def cycle(admin,reopen):
    source='cierre' if reopen else 'reapertura'
    dest='reapertura' if reopen else 'cierre-con-turnos'
    if (OUT/(dest+'.json')).exists():return
    prior=json.loads((OUT/(source+'.json')).read_text('utf8'))['period']
    status='ACTIVE' if reopen else 'CLOSED'
    reason='Reabrir el período para una comprobación documental.' if reopen else 'Fin de la comprobación documental del primer período.'
    assert prior['id']=='cycle_sem_1'
    result=api(admin,'patch',API+'periods/cycle_sem_1/lifecycle',dict(status=status,expectedRevision=prior['lifecycleRevision'],reason=reason))['period']
    assert result['lifecycleStatus']==status
    write(dest,dict(period=result,events=admin.events,at=now()))
    print('Estado',result['lifecycleStatus'])
def policy(d):
    setting=api(d,'get',KS+'/retrieval-policy?offeringId='+OFFER)['policy']
    assert setting['strategy']=='LEXICAL_V1' and setting['autoIndex']==False
    result=api(d,'post',KS+'/retrieval-compare',dict(query=QUERY,offeringId=OFFER))
    assert not result['textual']['chunks'] and result.get('llmCalls')==0
    return dict(query=QUERY,policy=setting['strategy'],chunks=len(result['textual']['chunks']),llmCalls=result['llmCalls'])
def strict(d):
    url=TUTOR+SUB+'/tutors'
    profiles=api(d,'get','/api/v1/tutor/library?subjectId='+SUB+'&offeringId='+OFFER)['tutors']
    target=next(row for row in profiles if row['name']=='Tutor de física · ciclo 1')
    url+='/'+target['id']
    source=api(d,'post',url+'/sources',dict(title='Equilibrio y masa',offeringId=OFFER,content='La balanza compara dos pesas. Si permanece horizontal, las masas de ambos platos son iguales.'))
    s=source['source']
    assert s['verified'] and s['llmCalls']==0
    print('Fuente verificada',s['id'])
    control=policy(d)
    info=api(d,'get',url+'/draft')
    config=info['draft']['config']
    if config['knowledgeMode']!='STRICT_DOCS' or info['exists']:
        config.update(knowledgeMode='STRICT_DOCS',knowledgeSourceIds=[s['id']])
        rev=info['draft']['revision'] if info['exists'] else 0
        draft=api(d,'put',url+'/draft',dict(config=config,expectedRevision=rev,expectedBaseVersionNumber=info['profile']['currentVersionNumber']))['draft']
        opened=api(d,'post',url+'/activate',dict(expectedRevision=draft['revision'],requestId=uuid.uuid4().hex))
        assert opened['activated'] and opened['profile']['status']=='ACTIVE'
    control['tutorId']=target['id']
    write('control',dict(**control,source=s['id'],events=d.events))
    return control
def evidence(r,control):
    r.goto('estudiante/tutor',True)
    selector='[data-act=estTutorOpen][data-offering-id=cycle_fis_1]'
    r.click(selector)
    r.wait('#sub-chat-inp')
    r.click('@estTutorNew',600)
    current=api(r,'get',TUTOR+SUB+'/messages?offeringId='+OFFER+'&tutorId='+control['tutorId'])
    assert current['offeringId']==OFFER and current['tutor']['id']==control['tutorId'] and current['knowledgeMode']=='STRICT_DOCS'
    assert current['conversationId'] and not current['messages']
    assert control['chunks']==control['llmCalls']==0 and control['policy']=='LEXICAL_V1' and control['query']==QUERY
    assert CYCLE['tenant']=='inst_ciclo' and r.actor in STUDENTS
    r.fill('#sub-chat-inp',QUERY)
    with r.p.expect_response(lambda resp:resp.request.method=='POST' and resp.url.endswith('/api/v1/tutor/subject/chat')) as op:r.click('@estTutorSend')
    assert op.value.ok,op.value.status
    result=op.value.json()
    assert result['generatedBy']=='knowledge_guard' and not result['sourceIds'] and result['knowledgeMode']=='STRICT_DOCS'
    assert result['conversationId']==current['conversationId']
    r.see(result['reply'])
    r.snap('antes-cierre-documental')
    receipt=dict(question=QUERY,answer=result['reply'],offeringId=result['offeringId'],conversationId=result['conversationId'],source=result['generatedBy'],events=r.events)
    (r.folder/'turno-documental.json').write_text(json.dumps(receipt,indent=1,ensure_ascii=False),'utf8')
    print('Respuesta documental',r.actor,result['generatedBy'])
def main():
    SERVER.clear()
    SERVER.update(CYCLE)
    with sync_playwright() as pw:
        b=pw.chromium.launch()
        try:
            admin=login(b,'admin')
            cycle(admin,True)
            d=login(b,'D')
            control=strict(d)
            actors=[]
            for actor in STUDENTS:
                r=login(b,actor)
                actors.append(r)
                if (r.folder/'turno-documental.json').exists():continue
                try:evidence(r,control)
                except Exception as exc:r.bad('documental',exc);raise
            assert all((r.folder/'turno-documental.json').exists() for r in actors)
            cycle(admin,False)
            for r in actors:
                try:check(r)
                except Exception as exc:r.bad('historial-documental',exc);raise
        finally:b.close()
if __name__=='__main__':main()
