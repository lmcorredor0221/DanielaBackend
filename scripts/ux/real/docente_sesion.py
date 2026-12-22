"""Opcional, mantiene una sola sesión de prueba entre lotes del mismo entorno."""
import importlib,sys
from recorrido import Record, sync_playwright, HEAD, BASE
import json,traceback,inspect

def batch(r,commands):
    import docente
    for mod in list(sys.modules):
        if mod.startswith('docente_') and mod!='docente_sesion':
            importlib.reload(sys.modules[mod])
    importlib.reload(docente)
    for name in commands:
        fn=getattr(docente,name)
        assert inspect.isfunction(fn) and fn.__module__.startswith('docente')
        r.events=list(r.session_events)
        r.errors=[]
        try:
            fn(r)
        except Exception as exc:
            r.bad(name,exc)
            print('últimas acciones',r.events[-6:],flush=True)
    print('LISTO',len(r.rows),flush=True)

def main():
    with sync_playwright() as p:
        b=p.chromium.launch()
        r=Record(b,'D','docente')
        for path in r.folder.glob('D[0-9][0-9][0-9].json'):
            row=json.loads(path.read_text(encoding='utf8'))
            r.rows[row['id']]={k:row[k] for k in HEAD}
        r.login()
        r.authenticated=True
        r.session_events=list(r.events)
        print('SESION',flush=True)
        if sys.argv[1:]:
            batch(r,sys.argv[1:])
        else:
            for line in sys.stdin:
                if line.strip()=='fin':break
                batch(r,line.strip().split())
        b.close()

if __name__=='__main__':
    main()
