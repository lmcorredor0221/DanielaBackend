"""Independent text-controller participant. Its only input is visible UI and its own diary."""
import subprocess as s,sys,shutil,json,re,os,argparse
from pathlib import Path
os.environ['PYTHONUTF8']='1'
here=Path(__file__).resolve().parent
cli=argparse.ArgumentParser(description=__doc__)
cli.add_argument('stage',choices=['libre','validacion','ampliacion'],nargs='?',default='libre')
cli.add_argument('--cohort',action='store_true')
cli.add_argument('--profile',choices=['D','E1','E2','E3'],default='E3')
cli.add_argument('--images',action='store_true',help='Include the latest screenshot also during free exploration.')
cli.add_argument('--describe',action='store_true')
args=cli.parse_args()
stage=args.stage
profile=args.profile
who={'D':'Y','E1':'K','E2':'J','E3':'Q'}[profile] if args.cohort else profile
roles={
    'D':('docente de álgebra sin experiencia en Daniela','Prepara y comparte una práctica sobre despejar y comprobar. Intenta averiguar quién necesita ayuda y qué harías a continuación. Solo trabajas en el grupo de ensayo, sin avisos externos.'),
    'E1':('estudiante E1 de desempeño alto, destreza tecnológica y autonomía altas','Organiza tu trabajo pendiente, intenta resolverlo y explicar qué aprendiste. Comprueba cómo vas.'),
    'E2':('estudiante E2 de desempeño, manejo tecnológico y autonomía intermedios','Estudia lo pendiente. Interrumpe una actividad y vuelve a ella. Intenta saber cómo vas y qué hacer después.'),
    'E3':('estudiante E3 con dificultad en álgebra, escasa autonomía y baja familiaridad tecnológica','Descubre lo que te ofrece y estudia lo pendiente. Intenta entender cómo vas y pedir ayuda si te atascas.')
}
role,free_goal=roles[profile]
out=here.parents[1]/'output/ux'/who
codex=shutil.which('codex.exe') or shutil.which('codex')
goal=free_goal if stage=='libre' else (out/'objetivos.txt').read_text(encoding='utf8')
prompt='Eres '+role+', recién llegado a Daniela. '+goal+"""
Estás manejando directamente un navegador Playwright. La pantalla es el texto que recibes y la lista de controles visibles numerados. No uses herramientas ni delegues. Tu respuesta será ejecutada por el navegador. Devuelve solo JSON {"observacion":"valoración corta de la pantalla, qué fue claro o difícil y qué lograste","acciones":["click 1","fill 2 texto"]}. Se admiten click N, fill N texto, press Tab, press Enter, xy X Y (clic en la captura de 1366x820), scroll 500, reload, back, show. Los índices pueden cambiar tras cada clic. Si es posible rellena y pulsa enviar en una sola tanda. Cuenta de inst_andina, correo @correo, contraseña @clave. Para introducirlos usa esos alias literalmente. Si ya cumpliste los objetivos o no sabes cómo continuar, devuelve acciones vacías. Usa la ayuda de la propia plataforma si lo deseas. No reveles datos privados. Es una simulación sin usuarios reales."""
if args.cohort:prompt=prompt.replace('inst_andina','@centro')
if args.describe:
    print(prompt)
    sys.exit()
if not codex:raise RuntimeError('Se requiere Codex CLI configurada')
if (out/(stage+'.json')).exists():raise FileExistsError('Hay un diario de esta fase. No se sobrescribirá.')
def ui(*args):
    return s.check_output([sys.executable,str(here/'ui.py'),who,*args],encoding='utf8',cwd=out)
def agent(txt):
    r=s.run([codex,'exec','--ephemeral','--no-subagents','--sandbox','read-only','--skip-git-repo-check',*(['-i',str(out/(screen[:3]+'.jpg'))] if (args.images or stage!='libre') and screen[:3].isdigit() else []),'-'],cwd=out,input=txt,capture_output=True,encoding='utf8',errors='replace',timeout=135)
    if r.returncode:raise RuntimeError(r.stderr[-360:])
    return r.stdout.strip()
hist=[]
screen=ui('show')
for i in range((48 if profile=='D' else 24) if stage=='libre' else 15):
    ans=agent(prompt+'\nTu diario desde el inicio de esta fase '+json.dumps(hist,ensure_ascii=False)+'\nPantalla actual y controles\n'+screen[:8500])
    print(ans,flush=True)
    try:r=json.loads(ans[ans.index('{'):ans.rindex('}')+1])
    except Exception:continue
    actions=r.get('acciones',[])
    if not all(re.fullmatch(r'(?:xy \d+ \d+|click \d+|fill \d+ .{1,380}|press (?:Tab|Enter|Escape)|scroll -?\d+|reload|back|show)',a) for a in actions):continue
    hist.append({'pantalla':screen[:3],'observación':r['observacion'],'acciones':actions})
    (out/(stage+'.json')).write_text(json.dumps(hist,ensure_ascii=False,indent=1),encoding='utf8')
    if not actions:break
    screen=ui(*actions[:5])
res=agent('Eres '+role+'. Escribe tu informe breve en español en Markdown según este diario de tu navegación sin herramientas ni delegación. Agrupa pasos por objetivo, resultado y descubrimiento, claridad, frustraciones, carga 1-5 según obstáculos y recomendaciones, sin inventar. '+json.dumps(hist,ensure_ascii=False)+'\nÚltima pantalla '+screen[:3000])
(out/(stage+'.md')).write_text(res,encoding='utf8')
