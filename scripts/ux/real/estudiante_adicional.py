"""Talleres complementarios de estructura y modalidad clásica, sin invocar IA."""
from estudiante_publicar import *
from estudiante_serie import OUT

def classic(level,due):
    data=content(level,due)
    cfg=data['config']
    data['title']=cfg['title']='Práctica clásica de equilibrio'
    cfg.update(scoringPolicy='RUBRIC_LEGACY',objective='Despejar el valor de la incógnita y comprobar la igualdad en una balanza.')
    cfg['phases']=cfg['phases'][:1]
    data['publication'].update(dueDate=due-600000,weight=0,isGraded=False)
    return data

def structured(level,due):
    data=content(level,due)
    cfg=data['config']
    data['title']=cfg['title']='Práctica de respuesta y revisión'
    cfg['responsePolicy']=dict(version=2,maxHelpDeliveries=1,maxAttemptsPerItem=5,afterHelpLimit='REVIEW_AND_CONTINUE')
    cfg['phases']=[cfg['phases'][0],cfg['phases'][2]]
    for phase in cfg['phases']:
        item=phase['items'][0]
        item.update(assessmentSpec=dict(version=3,responseType='OPEN_TEXT',evidencePolicy='NONE',requirements=[
          dict(id='req1',criterionId='crit1',label='Masa de la incógnita',description='Indica el valor numérico de la masa desconocida que satisface la igualdad.',kind='CONTENT',demandRole='PRODUCT')]),
          supportPlan=dict(type='RESPONSE_ORGANIZER',usage='SCAFFOLD',trigger='ON_REQUEST',title='Organiza los datos',
             rows=['Valor conocido','Cálculo de la masa'],content='Separa el dato conocido del cálculo para comprobar el resultado.',reviewed=True))
    data['publication'].update(dueDate=due-400000,weight=0,isGraded=False)
    return data

def reviewed(level,due):
    data=structured(level,due)
    cfg=data['config']
    data['title']=cfg['title']='Práctica de revisión con pistas'
    for phase in cfg['phases']:
        for item in phase['items']:
            item['assessmentSpec']['supportHints']=[dict(id='pista_'+item['id'],level=1,strategy='BREAKDOWN',text=item['hints'][0],status='REVIEWED')]
    return data

if __name__=='__main__':
    with sync_playwright() as pw:
        b=pw.chromium.launch()
        try:
            d=Record(b,'D',SUITE)
            d.login()
            for factory in [classic,structured,reviewed]:
                try:
                    publish(d,'Pregrado',True,file=OUT/f'{factory.__name__}.json',factory=factory,legacy=factory is classic)
                except Exception as exc:
                    print(factory.__name__,str(exc)[:510],flush=True)
                    raise
        finally:b.close()
