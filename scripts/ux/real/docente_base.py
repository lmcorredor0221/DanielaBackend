"""Acciones en el navegador y comprobación de respuestas de la API local."""
from recorrido import Record, execute, ROOT, BASE
from pathlib import Path
import json, time, re, csv
from urllib.parse import urlsplit

class Editor:
    def __init__(self,r,title='',mode='MANUAL'):
        self.r=r
        self.page=r.p
        self.page.set_default_navigation_timeout(20000)
        if getattr(r,'authenticated',False):
            r.goto('docente/create',True)
            r.wait('#side')
            if r.p.get_by_text('Explorar por mi cuenta').filter(visible=True).count():
                r.click(r.p.get_by_role('button',name='Explorar por mi cuenta'))
        else:
            r.login()
        self.page.set_default_timeout(3400)
        if 'docente/create' not in r.p.url:r.tab('create')
        r.wait('#studio-class')
        if self.val('#studio-class')!='ux_section_1':
            r.select('#studio-class','ux_section_1')
        if title:
            self.title='Autoría '+title+' '+str(time.time_ns())[-6:]
            self.set_title(self.title)
            self.click('[data-m="'+mode+'"]')
            if mode=='MANUAL':self.tab('Fases')
    def set_title(self,value):
        self.put('[data-in=crStartTitle]',value)
    def q(self,sel):
        if not isinstance(sel,str): return sel
        if sel.startswith('@'):
            key,_,tail=sel[1:].partition('[')
            sel='[data-act="'+key+'"]'+('['+tail if tail else '')
        return self.page.locator(sel)
    def show(self,sel):
        loc=self.q(sel)
        if loc.count()>1 and loc.filter(visible=True).count():return loc.filter(visible=True).first
        loc=loc.first
        for _ in range(6):
            if loc.is_visible():break
            summary=loc.locator('xpath=ancestor::details[not(@open)]/summary').filter(visible=True).first
            if not summary.count():break
            self.r.click(summary,70)
        return loc
    def click(self,sel,ms=105):
        self.r.click(self.show(sel),ms)
    def vis(self,sel):
        return self.q(sel).filter(visible=True).count()>0
    def val(self,sel):
        return self.q(sel).first.input_value()
    def put(self,sel,value):
        loc=self.show(sel)
        if isinstance(value,bool):
            self.r.event('marcar',str(sel),valor=value)
            loc.set_checked(value)
        elif loc.evaluate('e=>e.tagName')=='SELECT':
            self.r.select(loc,str(value))
        else:
            self.r.fill(loc,str(value))
    def fields(self,scope='#overlay ',**values):
        for name,value in values.items():
            self.put(scope+'[name="'+name+'"]',value)
    def submit(self,**values):
        self.fields(**values)
        self.click('#overlay form [type="submit"]',170)
    def cancel(self):
        self.r.event('tecla','Escape')
        self.page.keyboard.press('Escape')
        self.page.wait_for_timeout(110)
    def test(self,n,goal,result,check):
        assert check,(n,result,self.r.text()[-350:])
        self.r.ok(n,goal,result)
    def tab(self,label):
        self.click(self.page.locator('.creator-tabs button').filter(has_text=label).first)
    def read(self,draft_id):
        path='/api/v1/authoring/drafts/'+draft_id
        from estudiante_publicar import api
        return api(self.r,'get',path)['draft']
    def save(self, conflict=False):
        with self.page.expect_response(lambda p: re.search(r'/authoring/drafts(?:/[^/?]+)?$',p.url) and p.request.method in ('POST','PUT'),timeout=12000) as response:
            self.click('@crQuickSave',160)
        result=response.value
        if conflict:
            assert result.status==409,result.status
            return result.json()
        assert result.ok,(result.status,result.text()[:440])
        draft=result.json()['draft']
        self.id=draft['id']
        saved=self.read(self.id)
        assert saved['revision']==draft['revision']
        self.r.event('lectura verificada',self.id,revision=draft['revision'],titulo=draft['title'])
        return saved
    def first(self,stem='Resuelve x + 7 = 12 y verifica el resultado por sustitución.'):
        self.put('#d7-first-text',stem)
        self.click('@crCommitFirst')
        self.r.wait('[data-testid=question-card-0-0]')
    def add(self,pi=0,stem='Determina el valor de x en x + 2 = 7.'):
        self.click(f'@crAddItem[data-pi="{pi}"]')
        self.submit(question=stem,expected='5',explanation='Se resta dos en los dos miembros.',hints='Revisa el signo.\nPrueba la igualdad.',scenario='Una balanza en equilibrio.')
    def phase(self,name):
        self.click('@crAddPhase')
        self.submit(name=name)
    def locate(self,pi=0,ii=0):
        self.click(f'.d7-index [data-act=crLocate][data-pi="{pi}"][data-ii="{ii}"]')
    def rubric(self):
        self.tab('Rúbrica')
        for label,weight in [('Despeje equivalente',25),('Comprobación por sustitución',50)]:
            self.click('@crAddCriterion')
            self.submit(name=label,weight=weight,desc=label+' con razonamiento explícito.')
        self.click('@crNormalizeRubric')
        self.tab('Fases')
    def confirm(self):
        if self.vis('#overlay form [type=submit]'):self.submit()
    def reset(self):
        self.click('@crReset')
        self.confirm()
        self.r.wait('#studio-class')

Q='[data-testid=question-card-0-0]'
def act(name,pi=0,ii=0):
    return f'[data-act="{name}"][data-pi="{pi}"][data-ii="{ii}"]'
def saved_item(d,pi=0,ii=0):
    return d['config']['phases'][pi]['items'][ii]

def seeded(r,title,complete=False):
    """Prepare a draft using the authenticated application API."""
    from estudiante_publicar import api, content
    e=Editor(r)
    body=content('Pregrado',int(time.time()+86400*7)*1000)
    e.title='Autoría '+title+' '+str(time.time_ns())[-7:]
    cfg=body['config']
    cfg['title']=body['title']=e.title
    body['publication'].update(targetSectionIds=['ux_section_3' if complete else 'ux_section_1'],isGraded=False,weight=0,notify=False)
    if not complete:
        cfg.pop('scoringPolicy')
        cfg.pop('academicContext')
        cfg['rubricCriteria']=[dict(id='crit1',name='Despeje',weight=50,description='Obtiene el número solicitado.'),dict(id='crit2',name='Verificación',weight=50,description='Comprueba por sustitución.')]
        first=cfg['phases'][0]['items'][0]
        first.update(question='Despeja la variable en x + 3 = 5 y comprueba por sustitución.',expectedSolution='x = 2',scenario='Hay una pesa de tres kilogramos y otra de valor desconocido.')
        for phase in cfg['phases']:
            for it in phase['items']:
                for key in ['mathVerification','mathVerificationPolicy','semanticVerificationRequired','supportPlan']:
                    it.pop(key,None)
                it['curriculum']['criterionIds']=['crit1','crit2']
        cfg['phases'][0]['items'].append(cfg['phases'].pop(1)['items'][0])
    draft=api(r,'post','/api/v1/authoring/drafts',body)['draft']
    e.id=draft['id']
    r.event('preparación por API',e.id,titulo=e.title,revision=draft['revision'])
    r.goto('docente/create',True)
    if r.p.get_by_text('Explorar por mi cuenta').filter(visible=True).count():
        r.click(r.p.get_by_role('button',name='Explorar por mi cuenta'))
    r.wait('#studio-class')
    if complete and e.val('#studio-class')!='ux_section_3':r.select('#studio-class','ux_section_3')
    r.wait(f'[data-act=crOpenDraft][data-draft="{e.id}"]')
    e.click(f'@crOpenDraft[data-draft="{e.id}"]',370)
    if not e.vis(Q) and e.vis('.stepper [data-k=proposal]'):
        e.click('.stepper [data-k=proposal]')
    r.wait('.creator-tabs')
    e.tab('Fases')
    r.wait(Q)
    return e

def modal(e,what):
    e.click(what)
    e.r.wait('#overlay form')

def savecfg(e):
    return e.save()['config']
