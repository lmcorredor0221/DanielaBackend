"""Precondición real de la primera recomendación en la asignatura adicional."""
import argparse, json, uuid
from recorrido import Record, sync_playwright, now
from estudiante_historial import SUB, SEC, CID, ACTORS, OUT
from estudiante_publicar import api, SUITE, publish
from estudiante_serie import lesson, review

def lab(n,level,due):
    data=lesson(n+20,level,due)
    cfg=data['config']
    data['title']=cfg['title']=data['title'].replace('Práctica breve','Práctica de laboratorio')
    data['subjectId']=cfg['academicContext']['subjectId']=SUB
    cfg['competencyIds']=[CID]
    cfg['phases'][0]['items'][0]['curriculum']=dict(competencyIds=[CID],criterionIds=['crit1'],conceptIds=[],learningObjectiveIds=[])
    data['publication'].update(targetSectionIds=[SEC],weight=[30,30,40,0][n-1],isGraded=n<4)
    return data

def solve(r,n,aid):
    url='/api/v1/tutor/sessions/'
    sid=api(r,'post',url+'start',dict(assignmentId=aid))['sessionId']
    def read():
        state=api(r,'get',url+sid)['session']
        assert state['assignmentId']==aid and state['scoringPolicy']=='QUESTION_HELP_V1'
        return state
    def turn(item,intent,**extra):
        data=dict(intent=intent,itemId=item['itemId'],expectedRevision=item['revision'],**extra)
        result=api(r,'post',url+sid+'/turn',data,dict(headers={'x-idempotency-key':'lab_'+uuid.uuid4().hex}))
        assert result.get('success') and result.get('generatedBy')==('teacher' if intent=='REQUEST_HELP' else 'deterministic'),result.get('generatedBy')
        r.event('turno',intent,source=result['generatedBy'],action=result.get('nextAction'))
    state=read()
    if state['status']!='COMPLETED':
        item=state['currentItemResult']
        assert item['itemId']==f'cajas_{n+20}'
        if item['status']=='AWAITING_INITIAL_RESPONSE':
            turn(item,'REQUEST_HELP')
            item=read()['currentItemResult']
        assert item['status']=='AWAITING_ASSISTED_RESPONSE',item['status']
        turn(item,'SUBMIT_ANSWER',studentMessage=str(24+n))
    done=read()
    assert done['status']=='COMPLETED',done['status']
    return sid
def run():
    p=argparse.ArgumentParser()
    p.add_argument('--publish',action='store_true')
    p.add_argument('--solve',action='store_true')
    p.add_argument('--update',action='store_true')
    a=p.parse_args()
    with sync_playwright() as pw:
        browser=pw.chromium.launch()
        try:
            d=Record(browser,'D',SUITE)
            d.login()
            users=[]
            if a.solve:
                users=[Record(browser,actor,SUITE) for actor in ACTORS]
                for r in users:r.login()
            for n in range(1,5):
                path=OUT/f'taller-{n}.json'
                if a.publish:
                    publication=publish(d,'Pregrado',a.update,file=path,factory=lambda l,t:lab(n,l,t))
                else: publication=json.loads(path.read_text('utf8'))['published']
                if n==4:break
                for r in users:
                    receipt=OUT/f'{r.actor}-{n}.json'
                    if receipt.exists():continue
                    s1,s2=len(r.events),len(d.events)
                    sid=solve(r,n,publication['assignment'])
                    confirmation=review(r,d,n,sid)
                    receipt.write_text(json.dumps(dict(at=now(),**confirmation,student=r.events[s1:],teacher=d.events[s2:]),ensure_ascii=False,indent=2),'utf8')
        finally:browser.close()
if __name__=='__main__':run()
