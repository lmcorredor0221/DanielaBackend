"""Pre-intervention record using only the four discovery cohorts."""
import json,hashlib,datetime as dt,statistics as stat
from pathlib import Path
root=Path('output/ux')
def read(p):return json.loads(p.read_text(encoding='utf8'))
def lines(p):return [json.loads(x) for x in p.read_text(encoding='utf8').splitlines()]
def pct(n,d):return round(n/d*100,1) if d else None
def count(r):return r['op'].split()[0] in ('click','fill','select','press','check','scroll','reload','back','xy','upload','hover') and 'driverError' not in r
def duration(a,b):return round((dt.datetime.fromisoformat(b)-dt.datetime.fromisoformat(a)).total_seconds(),2)
def kb(d):return {r[2] for r in d['desktop'] if r[3]=='side' and r[2]} & set(d['items'])
def a11y(folder,exclusive=False):
    rules=set();fails=set();total=0;unknown=set();failids={}
    for f in folder.glob('*.axe.json'):
        a=read(f)
        for rid,tags in a['pass']:
            if any(t.startswith('wcag') for t in tags):rules.add((f.stem,rid))
        for x in a['fail']:
            failids[x['id']]=failids.get(x['id'],0)+1
            if any(t.startswith('wcag') for t in x['tags']):fails.add((f.stem,x['id']))
        for rid,tags in a['unknown']:
            if any(t.startswith('wcag') for t in tags):unknown.add((f.stem,rid))
        total+=1
    if exclusive:rules-=fails
    return dict(vistas=total,passAxe=len(rules),failAxe=len(fails),incompleto=len(unknown),reglasSinFalloPct=pct(len(rules),len(rules)+len(fails)),alertas=failids)
def measure(a,end):
    f=root/a;g=root/'antes'/a;d=read(g/'audit.json')
    actions=lines(f/'actions.jsonl')[:end]
    assert len(actions)==end
    net=[x['ms'] for x in lines(f/'net.jsonl') if x['step']<=end and x['ms']>=0 and x['path'].startswith('/api/')]
    nav=set(x['after'].split('#/')[-1].split('?')[0] for x in actions)&set(d['items'])
    return dict(corte=end,inicio=actions[1]['at'],fin=actions[-1]['end'],interacciones=sum(map(count,actions)),clics=sum(x['op'].split()[0] in ('click','xy') and count(x) for x in actions),tiempoSeg=duration(actions[1]['at'],actions[-1]['end']),apiN=len(net),apiMediana=stat.median(net),apiP95=sorted(net)[int(.95*len(net)+.99999)-1],destinosLibres=sorted(nav),menu=len(d['items']),teclado=len(kb(d)),enter=d['enter'],esc=d['escapeClosed'],**a11y(g),huella=hashlib.sha256(json.dumps(actions,sort_keys=True).encode()).hexdigest())
if __name__=='__main__':
    res={a:measure(a,n) for a,n in dict(D=94,E1=75,E2=66,E3=31).items()}
    receipt=dict(at=dt.datetime.now(dt.timezone.utc).isoformat(),B='dac636a6e857ee4cce7ae67840abe7c7f50878e8',F='c9091ab13ea7cda0583e72c525ab7fb0347a6019',libre=res)
    with (root/'corte.json').open('x',encoding='utf8') as file:json.dump(receipt,file,ensure_ascii=False,indent=2)
    for a,v in res.items():print(a,v['interacciones'],v['apiP95'],len(v['destinosLibres']),v['menu'],v['reglasSinFalloPct'])
