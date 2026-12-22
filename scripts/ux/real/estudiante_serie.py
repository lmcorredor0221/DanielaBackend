"""Generar actividades distintas por autoría normal y comprobar los resultados del trabajador real."""
import argparse,json,time,uuid
from estudiante_publicar import SUITE, SUBJECT,SECTION, api,content,publish
from recorrido import ROOT,Record,sync_playwright
OUT=ROOT/SUITE/'serie'

def tutor(r):
    prefix='/api/v1/tutor/subjects/'+SUBJECT+'/tutors/'
    library=api(r,'get','/api/v1/tutor/library?subjectId='+SUBJECT+'&status=ACTIVE')
    candidates=[row for row in library['tutors'] if row['name'].startswith('Tutor de igualdad')]
    assert len(candidates)==1,[(x['id'],x['name'],x.get('status')) for x in library['tutors']]
    url=prefix+candidates[0]['id']+'/assignments'
    def current():
        return {x['studentId']:x['id'] for x in api(r,'get',url)['assignments'] if x['sectionId']==SECTION and x['status'] in ['ASSIGNED','IN_PROGRESS']}
    before=current()
    assert before.get('usr_E1'),before
    wanted=[i for i in ['usr_E2','usr_E3'] if i not in before]
    if wanted:
        api(r,'post',url,dict(sectionId=SECTION,studentIds=wanted))
    after=current()
    assert all(after[k]==v for k,v in before.items()) and all(k in after for k in wanted)
    OUT.mkdir(parents=True,exist_ok=True)
    info=dict(tutor=candidates[0]['id'],before=before,after=after,events=r.events)
    (OUT/'tutor.json').write_text(json.dumps(info,ensure_ascii=False,indent=2),'utf8')
    print('Asignaciones confirmadas',after)

def lesson(n,level,due):
    a,b,x=2+n%4,3+n,4+n
    total=a*x+b
    data=content(level,due)
    config=data['config']
    data['title']=config['title']=f'Práctica breve {n:02} · {a}x + {b} = {total}'
    config['objective']='Resolver una igualdad lineal y comprobar la masa desconocida por sustitución.'
    config['phases']=config['phases'][:1]
    phase=config['phases'][0]
    phase['name']='Despejar la incógnita'
    item=phase['items'][0]
    item.update(id=f'cajas_{n}',scenario=f'Hay {a} cajas de igual masa y una pesa de {b} kilogramos. La balanza marca {total} kilogramos. Comprueba el resultado por sustitución.',
                question=f'En la igualdad {a}x + {b} = {total}, ¿qué valor tiene la masa x de cada caja en kilogramos? Escribe solo el valor numérico.',
                hints=['Identifica la masa que corresponde a la pesa.','Retira la masa conocida de ambos miembros.','Reparte entre las cajas el valor restante.'],
                expectedSolution=str(x),mathVerification=dict(kind='NUMERIC',expectedExpression=str(x)))
    data['publication'].update(dueDate=due+n*60000,weight=0,isGraded=False)
    return data

def send(r,n,pub):
    aid=pub['assignment']
    path='/api/v1/tutor/sessions/'
    opened=api(r,'post',path+'start',dict(assignmentId=aid))
    sid=opened['sessionId']
    session=api(r,'get',path+sid)['session']
    assert session['assignmentId']==aid and session['scoringPolicy']=='QUESTION_HELP_V1'
    if session['status']!='COMPLETED':
        item=session['currentItemResult']
        assert item['itemId']==f'cajas_{n}' and item['status']=='AWAITING_INITIAL_RESPONSE',item
        result=api(r,'post',path+sid+'/turn',dict(intent='SUBMIT_ANSWER',studentMessage=str(4+n),itemId=item['itemId'],expectedRevision=item['revision']),
          dict(headers={'x-idempotency-key':'practice_'+uuid.uuid4().hex}))
        assert result['success'] and result['generatedBy']=='deterministic',result.get('generatedBy')
    done=api(r,'get',path+sid)['session']
    assert done['status']=='COMPLETED' and done['itemResults'][0]['status']=='CORRECT',done['status']
    return sid

def review(r,d,n,sid):
    def status():
        return api(r,'get','/api/v1/evaluator/sessions/'+sid+'/status')
    current=status()
    for _ in range(18):
        if current['status']!='PENDING':break
        time.sleep(1.1)
        current=status()
    assert current['status'] in ('PENDING_REVIEW','APPROVED','PUBLISHED'),current
    url='/api/v1/evaluator/reviews/'+current['evaluationId']
    if current['status']=='PENDING_REVIEW':
        api(d,'post',url+'/approve',dict(expectedRevision=current['revision'],note=f'Práctica {n}. El valor numérico satisface la igualdad.'))
        current=status()
    if current['status']=='APPROVED':
        api(d,'post',url+'/publish',dict(expectedRevision=current['revision']))
        current=status()
    print('Resultado',n,r.actor,current['status'],current.get('finalScore'),flush=True)
    assert current['status']=='PUBLISHED'
    return dict(session=sid,status=current['status'],evaluation=current['evaluationId'],score=current['finalScore'])

def main():
    p=argparse.ArgumentParser()
    p.add_argument('--tutor',action='store_true')
    p.add_argument('--users',nargs='*',choices=['E1','E2','E3'],default=[])
    p.add_argument('--start',type=int,default=1)
    p.add_argument('--end',type=int,default=20)
    args=p.parse_args()
    assert 1<=args.start<=args.end<=20
    OUT.mkdir(parents=True,exist_ok=True)
    with sync_playwright() as pw:
        b=pw.chromium.launch()
        try:
            d=Record(b,'D',SUITE)
            d.login()
            if args.tutor:tutor(d)
            if not args.users:return
            accounts=[Record(b,name,SUITE) for name in args.users]
            for r in accounts:r.login()
            for n in range(args.start,args.end+1):
                pub=publish(d,'Pregrado',file=OUT/f'practica-{n}.json',factory=lambda level,due:lesson(n,level,due))
                for r in accounts:
                    proof=OUT/f'{r.actor}-{n}.json'
                    if proof.exists():continue
                    a,d0=len(r.events),len(d.events)
                    sid=send(r,n,pub)
                    result=review(r,d,n,sid)
                    proof.write_text(json.dumps(dict(**result,publication=pub,learner=r.events[a:],teacher=d.events[d0:]),ensure_ascii=False,indent=2),'utf8')
                    time.sleep(0.65)
        finally:b.close()
if __name__=='__main__':main()
