"""Recorridos del cliente real de Daniela con respuestas HTTP sintéticas aisladas."""
import argparse
import csv
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import json
from pathlib import Path
import subprocess
import threading
import traceback

from playwright.sync_api import sync_playwright, expect
from estudiante_datos import Student

ROOT = Path(__file__).resolve().parents[3]
OUT = ROOT / "output/ux2/estudiante"
HEAD = ["id","agente","tipo","estado","objetivo","observado","evidencia"]
USERS = {"E1":(1440,960), "E2":(1280,900), "E3":(1152,864)}
COURSE = "#student-academic-context"
HELP = '[data-testid="qhelp-help-count"]'
MODAL = '#overlay [role="dialog"]'
SUBMIT = "#overlay footer button[type=submit]"
CLOSE = "#overlay footer [data-act=modalClose]"
STATUS = '[data-testid=final-evaluation-status]'
INPUT = "#sub-chat-inp"
LOG = "#sub-chat-log"
CHAT = "#ses-chat"
CURRENT = '[data-testid=active-workshop-case]'
SCORE = "[data-official-grade=g1]"


class Local(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path.split("?")[0] in ("/","/index.html","/config.json") or self.path.startswith(("/js/","/css/","/img/")):
            super().do_GET()
        else:
            self.send_error(404)


def act(name):
    return f'[data-act="{name}"]'


class Journey:
    def __init__(self, page, who, url, folder):
        self.who,self.p,self.url,self.folder = who,page,url,folder
        self.errors,self.results,self.events = [],[],[]
        page.on("pageerror",lambda exc:self.errors.append(str(exc)))
        page.set_default_timeout(2400)
        self.api = Student(who)
        page.route("**/*",lambda route:self.api.handle(route))
        self.find=page.locator

    def open(self, route, reset=False):
        if reset:
            self.api=Student(self.who)
        self.events.append(["abrir",route])
        self.p.goto(self.url+"/index.html?perfil="+self.who+"&grupo="+route.replace("/","-")+"#/estudiante/"+route,
                    wait_until="networkidle",timeout=15000)

    def snap(self, name):
        path=self.folder/f"{self.id}-{name}.jpg"
        self.p.screenshot(path=str(path),quality=81,animations="disabled",timeout=5000)
        self.events.append(["captura",path.name])

    @contextmanager
    def case(self, num, goal, success):
        self.id=f"E{num:03}"
        before=self.api
        initial=len(before.calls)
        nerr=len(self.errors)
        state,observed="OK",success
        self.events=[]
        error=""
        try:
            yield
            assert not self.errors[nerr:], self.errors[nerr:]
        except Exception as exc:
            state="Bloqueo"
            error=traceback.format_exc()
            observed=" ".join((str(exc) or error).split())[:390]
            print(self.who,self.id,observed[:190],flush=True)
        self.snap("final")
        out=self.folder/f"{self.id}.json"
        details={"id":self.id,"agente":self.who,"tipo":"UI simulada","estado":state,
                 "objetivo":goal,"observado":observed,"url":self.p.url,"acciones_y_comprobaciones":self.events,
                 "http":self.api.calls[initial if self.api is before else 0:],"incidencias":self.errors[nerr:],
                 "error":error,"vista":" ".join(self.find("body").inner_text().split())[:6500]}
        out.write_text(json.dumps(details,ensure_ascii=False,indent=2),"utf8")
        self.results.append([self.id,self.who,"UI simulada",state,goal,observed,out.relative_to(OUT.parent).as_posix()])

    def check(self, description, condition):
        self.events.append(["verificar",description,bool(condition)])
        assert condition,description

    def see(self, selector, text=None):
        self.events.append(["visible",selector,text])
        obj=self.find(selector)
        expect(obj).to_be_visible(timeout=2400)
        if text is not None:
            expect(obj).to_contain_text(text,timeout=2200)
        return obj

    def click(self, selector):
        self.events.append(["pulsar",selector])
        self.find(selector).click()

    def do(self,name,extra=""):
        self.click(act(name)+extra)

    def select(self, selector, value):
        self.events.append(["seleccionar",selector,value])
        self.find(selector).select_option(value=value)
        expect(self.find(selector)).to_have_value(value,timeout=2400)

    def fill(self, selector, value):
        self.events.append(["escribir",selector,value])
        self.find(selector).fill(value)

    def focus(self,selector):
        self.events.append(["desplazar hasta",selector])
        self.find(selector).scroll_into_view_if_needed()

    def tab(self, name):
        self.click(f'[role=tab]:has-text("{name}")')

    def calls(self,path):
        return [r for r in self.api.calls if r["path"].endswith(path)]

    def subjects(self):
        with self.case(27,"Comparar el estado y peso de las actividades","La ficha activa distingue grupo A, período, fecha y peso del 30 % de la práctica pendiente sin vencimiento."):
            self.open("subjects",True)
            for token in ["En progreso","Peso 30 %","Vence","Grupo A","2026-II"]:
                self.see('[data-assignment-id=main]',token)
            for token in ["Pendiente","Sin fecha límite","Formativo"]:
                self.see('[data-assignment-id=new]',token)
        with self.case(29,"Reintentar una segunda página sin perder la primera","Tras un error simulado, reintentar con el mismo cursor conservó las cinco fichas y añadió una sexta sin duplicados."):
            self.do("studentAssignmentsMore")
            self.see("body","Página temporalmente inaccesible")
            self.see('[data-assignment-id=main]')
            self.snap("error")
            self.do("studentAssignmentsMore")
            self.see('[data-assignment-id=next]',"Nueva experiencia")
            self.check("Seis tarjetas",self.find("[data-assignment-id]").count()==6)
            self.check("Mismo cursor", [r["query"].get("cursor") for r in self.calls("student/assignments")][-2:]==["t2","t2"])
        with self.case(28,"Iniciar y volver a la lista","Iniciar abre la sesión pedida. Al volver, la ficha cambia de Pendiente a En progreso."):
            self.do("estOpenWs","[data-aid=new]")
            self.see(".workshop-session-heading","Medición inicial")
            self.check("Inicio de la asignación correcta",self.calls("sessions/start")[-1]["body"]=={"assignmentId":"new"})
            self.snap("iniciado")
            self.do("estBack")
            self.see("[data-assignment-id=new]","En progreso")
        with self.case(30,"Cambiar entre ediciones de la ruta","La histórica queda sin ruta. Al volver a la vigente recupera sus nodos. Las consultas distinguen las dos secciones."):
            self.open("pathway")
            self.see(".kpis")
            self.select(COURSE,"matB")
            self.see("[data-testid=pathway-empty]","Ver mis talleres")
            self.snap("historica")
            self.select(COURSE,"matA")
            self.see(".kpis")
            self.check("Secciones consultadas",{r["query"]["sectionId"] for r in self.calls("pathway/"+self.who)}=={"secA","secB"})
        with self.case(31,"Consultar progreso y secuencia completa","Los cuatro totales coinciden con los nodos, uno por estado. La secuencia distingue el requisito pendiente."):
            self.focus(".split .list")
            self.check("Orden de indicadores",self.find(".kpi small").all_text_contents()==["Completados","Refuerzos sugeridos","Disponibles","Bloqueados"])
            self.check("Un nodo por estado",self.find(".kpi b").all_text_contents()==["1"]*4 and self.find(".split .li").count()==4)
            self.see(".split .list","Requiere medición")
        with self.case(32,"Seleccionar y comparar nodos en el mapa","Desafío explica el prerrequisito sin ofrecer acceso. El nodo completado ofrece repaso."):
            self.do("pwSel","[data-id=locked]")
            self.see(".split .card:first-child","Bloqueado por prerrequisito")
            self.check("Bloqueado sin acceso",self.find("[data-aid=locked]").count()==0)
            self.snap("bloqueado")
            self.do("pwSel","[data-id=done]")
            self.see(".split .card:first-child","Repasar taller")
        with self.case(33,"Seguir el enlace del refuerzo recomendado","El botón del nodo de refuerzo lleva a la práctica de masa correcta."):
            self.do("pwSel","[data-id=ref]")
            self.click(".split .card:first-child [data-aid=ref]")
            self.see(".workshop-session-heading","Práctica de masa")
            self.check("Identificador ref",self.p.url.endswith("/workshop/ref"))

    def tutor(self):
        pick="#est-tutor-select"
        with self.case(37,"Consultar la edición cerrada sin escribir","El historial de 2025 abre en modo de lectura con el campo bloqueado y sin sugerencias."):
            self.open("tutor",True)
            self.do("estTutorOpen","[data-offering-id=ofB]")
            self.see("[data-testid=tutor-readonly]","Edición histórica")
            self.see(LOG,"Experimento archivado en 2025")
            self.check("Entrada bloqueada sin sugerencias",self.find(INPUT).is_disabled() and self.find(act("estTutorPickSg")).count()==0)
            self.check("Historial autorizado",self.calls("/messages")[-1]["query"]==dict(conversationId="ant",offeringId="ofB"))
        with self.case(34,"Abrir la matrícula vigente de Física","La edición de 2026 abre con el selector y tres perfiles sin mostrar el archivo de 2025."):
            self.p.go_back()
            self.do("estTutorOpen","[data-offering-id=ofA]")
            self.see("body","2026-II")
            self.see(pick)
            self.check("Tres perfiles",self.find(pick+" option").count()==3 and "archivado" not in self.find("body").inner_text())
        with self.case(35,"Cambiar de tutor y recuperar su conversación","Física y Laboratorio presentan mensajes independientes. Volver recupera el primer historial."):
            self.select(pick,"t1")
            self.see(LOG,"¿Cómo comparas dos masas?")
            self.select(pick,"t2")
            self.see(LOG,"Calibra la balanza")
            self.snap("laboratorio")
            self.select(pick,"t1")
            self.see(LOG,"¿Cómo comparas dos masas?")
            self.check("Sin mezcla de conversaciones","Calibra" not in self.find(LOG).inner_text())
        with self.case(36,"Seleccionar una práctica individual","El perfil asignado muestra el caso de la balanza, la pregunta inicial y el taller de refuerzo."):
            self.select(pick,"t3")
            self.see("body","La balanza marca ocho kilogramos")
            self.see("body","¿Qué representa una división de la escala?")
            self.see("[data-aid=ref]","Abrir taller de refuerzo")
        with self.case(38,"Iniciar nueva conversación con el tutor elegido","Se abre un historial vacío en Física general con la misma edición y una nueva identidad de conversación."):
            self.select(pick,"t1")
            self.see(LOG,"¿Cómo comparas dos masas?")
            self.do("estTutorNew")
            expect(self.find(LOG+" .msg")).to_have_count(0,timeout=2000)
            self.check("Tutor y edición",self.calls("/conversations")[-1]["body"]==dict(tutorId="t1",offeringId="ofA"))
            self.check("Conversación creada",self.calls("/messages")[-1]["query"]["conversationId"]=="new")
        with self.case(39,"Insertar sugerencia en el editor","La pregunta elegida se inserta con el foco en el editor sin enviarse."):
            sg=act("estTutorPickSg")+":nth-of-type(2)"
            question=self.see(sg).inner_text()
            self.click(sg)
            self.check("Sugerencia literal",self.find(INPUT).input_value()==question and not self.calls("subject/chat"))
            expect(self.find(INPUT)).to_be_focused()
        with self.case(40,"Editar y enviar pregunta, leer respuesta y continuar","El chat conserva el turno con fuente concreta, libera el editor y recupera la cita al volver al perfil."):
            self.fill(INPUT,"¿Cómo comparo dos cajas?")
            self.do("estTutorSend")
            self.see(LOG+" .me","¿Cómo comparo dos cajas?")
            self.see(LOG+" .ai","Compara cada caja")
            self.see(LOG+" .ai","Guía de masa")
            self.check("Editor habilitado",self.find(INPUT).is_enabled() and not self.find(INPUT).input_value())
            self.check("Conversación nueva",self.calls("subject/chat")[-1]["body"]["conversationId"]=="new")
            self.snap("respuesta")
            self.events.append(["recargar"])
            self.p.reload(wait_until="networkidle")
            self.select(pick,"t1")
            self.see(LOG+" .ai","Compara cada caja")
            self.check("Conserva la fuente del mensaje sin atribuir todo el material",
                       "Guía de masa" in self.find(LOG+" .ai").inner_text() and "Libro auxiliar" not in self.find(LOG).inner_text())
        with self.case(41,"Consultar una respuesta incierta sin volver a preguntar","El borrador permanece durante el fallo. Consultar estado usa el mismo identificador y recupera la respuesta sin segundo envío."):
            count=len(self.calls("subject/chat"))
            self.fill(INPUT,"Consulta incierta")
            self.do("estTutorSend")
            self.see(act("estTutorRecover"))
            self.check("Conserva la duda",self.find(INPUT).input_value()=="Consulta incierta")
            self.snap("antes")
            self.do("estTutorRecover")
            self.see(LOG,"Turno recuperado sin repetir.")
            self.check("Sin duplicar",len(self.calls("subject/chat"))==count+1 and self.find(act("estTutorRecover")).count()==0)
            rid=self.calls("subject/chat")[-1]["body"]["requestId"]
            self.check("Estado del mismo turno",len(self.calls("/turns/"+rid))==1)



    def profile(self):
        feedback="[data-testid=profile-published-feedback]"
        empty="Las notas cargadas no incluyen comentarios."
        with self.case(64,"Cambiar de edición y actualizar totales","La nota de 2025 no incluye comentarios. Un fallo al consultar 2026 se distingue del vacío y permite reintentar. Se recuperan la devolución, cuatro intentos y dos ayudas."):
            self.open("profile",True)
            self.see("body","Intentos totales: 3")
            self.see(feedback,"Explica las conversiones")
            self.select(COURSE,"matB")
            self.see("[data-testid=student-profile-context]","2025-II")
            self.see("body","Intentos totales: 1")
            self.snap("anterior")
            self.see("[data-official-grade=prior]","Medición de 2025")
            self.see(feedback,empty)
            self.check("Sin comentarios de otra edición","Explica las conversiones" not in self.find(feedback).inner_text())
            self.focus(feedback)
            self.snap("sin-comentarios")
            self.select(COURSE,"matA")
            self.see("body","Intentos totales: 3")
            self.api.grade_error=True
            pending=[]
            def pause(route):
                pending.append(route)
            self.p.route("**/evaluator/my-grades?*",pause)
            try:
                self.do("profileRetry")
                self.see(feedback,"Consultando comentarios")
                self.see("[data-course-grade-status=READY]")
                self.see("[data-plan-status=ACTIVE]")
                self.see("body","Intentos totales: 3")
                self.focus(feedback)
                self.check("Sin vacío mientras carga",empty not in self.find(feedback).inner_text())
                self.snap("consultando")
                self.check("Consulta de notas retenida",len(pending)==1)
            finally:
                for route in pending:
                    self.api.handle(route)
                self.p.unroute("**/evaluator/my-grades?*",pause)
            self.see(feedback,"No se pudieron consultar los comentarios")
            expect(self.find("[data-act=profileRetry]:has-text('Actualizar')")).to_be_enabled()
            self.check("Sin vacío ante el error",empty not in self.find(feedback).inner_text())
            self.focus(feedback)
            self.snap("error-consulta")
            self.api.grade_error=False
            self.api.profile_attempts=4
            self.click("[data-profile-grades] [data-act=profileRetry]")
            self.see(feedback,"Explica las conversiones")
            expect(self.find("[data-act=profileRetry]:has-text('Actualizar')")).to_be_enabled()
            self.see("body","Intentos totales: 4")
            self.see("body","Ayudas recibidas: 2")
        with self.case(66,"Cargar más calificaciones","Una segunda página fallida conserva el comentario. Reintentar añade la nota de 4.5 conservando la base publicada de 3.5 y la efectiva de 4."):
            self.see(SCORE,"Nota efectiva: 4/5.0")
            self.see(feedback,"Quedan notas por consultar")
            self.focus(feedback)
            self.snap("quedan-notas")
            self.api.grade_error=True
            self.do("profileGradesMore")
            self.see(feedback,"No se pudieron cargar más notas")
            self.see(feedback,"Explica las conversiones")
            self.focus(feedback)
            self.snap("error-ampliacion")
            self.api.grade_error=False
            self.do("profileGradesMore")
            self.see("[data-official-grade=g2]","4.5/5.0")
            self.check("Sin sugerir ampliación después de la última nota","Cargar más calificaciones" not in self.find(feedback).inner_text())
            self.see(SCORE,"Nota base publicada: 3.5")
            self.check("Mismo cursor g2",[r["query"].get("cursor") for r in self.calls("my-grades")[-2:]]==["g2","g2"])
            self.focus("[data-official-grade=g2]")
        with self.case(67,"Leer política y reversión en una publicación","La misma nota distingue el crédito revertido, su compensación y el crédito activo de 0.5. Aparecen el tope y el logro exigido."):
            self.see("[data-testid=profile-published-feedback]","Explica las conversiones")
            self.focus("[data-testid=profile-published-feedback]")
            self.snap("comentario-publicado")
            self.focus("[data-testid=recovery-ledger]")
            for status,text in [("ACTIVE","0.5 puntos"),("REVERTED","Crédito revertido"),("REVERSAL","compensa c1")]:
                self.see("[data-credit-status="+status+"]",text)
            self.see(SCORE,"Tope del taller: 4.5")
            self.see(SCORE,"Se exige logro independiente")
        with self.case(68,"Contrastar nota de asignatura con detalle del cierre","En la sección A aparece 4.2 y se distinguen dos brechas cerradas en la publicación del taller."):
            self.focus("[data-course-grade-status=READY]")
            self.see("[data-section-id=secA]","4.2/5.0")
            self.see(SCORE,"Brechas cerradas · 2 de 2")
            self.see(SCORE,"Cierre verificado")
        with self.case(70,"Paginar los planes individuales","Se conserva el plan activo con la unidad pendiente y aparece otro en revisión al cargar la segunda página."):
            self.do("profilePlansMore")
            self.see("[data-plan-status=WAITING_REVIEW]","Verifica escalas")
            self.see("[data-plan-status=ACTIVE]","Falta indicar la unidad")
            self.check("Cursor del plan",self.calls("remediation/plans")[-1]["query"]["cursor"]=="p2")
        with self.case(71,"Abrir conversación de refuerzo","La consulta del plan trae el historial y presenta el caso de la balanza con su primera pregunta."):
            self.do("profileOpenRemediation","[data-plan-id=p1]")
            self.see("[data-testid=remediation-history]","Partimos de un kilogramo.")
            self.see("[data-remediation-plan=p1]","La balanza marca ocho kilogramos")
            self.see("[data-remediation-plan=p1]","¿Qué representa una división")
            self.focus("[data-testid=remediation-message]")
        with self.case(73,"Responder al refuerzo","Se añade el mensaje con su respuesta, se asocia a q2 y el avance formativo pasa a 75 %."):
            self.fill("[data-testid=remediation-message]","Veo una escala en kg.")
            self.click("[data-testid=remediation-send]")
            self.see("[data-testid=remediation-history]","¿Qué unidad indica la escala?")
            self.see("[data-testid=remediation-history] .me","Veo una escala en kg.")
            self.see("[data-testid=reinforcement-learning-progress]","75%")
            self.check("Ítem origen",self.calls("p1/tutor/turn")[-1]["body"]["sourceItemId"]=="q2")
        with self.case(72,"Entrar al taller del plan","El botón de la conversación abre el taller vinculado, Práctica de masa."):
            self.click("[data-remediation-plan=p1] [data-aid=ref]")
            self.see(".workshop-session-heading","Práctica de masa")
            self.check("Ruta del refuerzo",self.p.url.endswith("/workshop/ref"))
        with self.case(65,"Seguir la recomendación de práctica","La recomendación de repetir la medición lleva al taller activo de la edición."):
            self.open("profile")
            self.see("body","Repite la medición con unidades")
            self.snap("recomendacion")
            self.do("estOpenWs","[data-aid=main]")
            self.see(".workshop-session-heading","Magnitudes y unidades")
            self.check("Ruta activa",self.p.url.endswith("/workshop/main"))
        with self.case(69,"Comprobar origen del dominio y la devolución de una evidencia","Se distinguen logro independiente, propuesta y evidencia insuficiente. Una evidencia local sintética confirma respuesta y comentario docente."):
            self.seed_evidence()
            self.open_profile_from_workshop()
            self.focus(".split")
            for comp,label in [("Medir masa","Logro independiente"),("Comparar unidades","Propuesta IA pendiente"),
                               ("Tiempo y energía","Evidencia insuficiente")]:
                self.see(f'.split .li:has-text("{comp}")',label)
            self.see(".timeline","Dos kilogramos exactos")
            self.see(".timeline","Buena comprobación")
            self.focus(".timeline")

    def open_profile_from_workshop(self):
        self.do("estBack")
        self.click('#side [data-go="estudiante/profile"]:visible')
        self.see("[data-testid=student-profile-context]","2026-II")

    def seed_evidence(self):
        # The two evidence views query only the in-memory collection via Q.evOf.
        self.events.append(["datos simulados locales","App.S().evidences para sesión s-main"])
        self.p.evaluate("""() => App.mutate(s => {
          s.evidences=[{id:'local',sessionId:'s-main',studentId:s.session.userId,assignmentId:'main',
             activity:'Comparar',response:'Dos kilogramos exactos',help:'Sin ayudas',at:Date.now(),
             ai:{independenceMode:'INDEPENDENT',level:2,suggestedScore:4},review:{status:'ok',note:'Buena comprobación'}}];
        })""")

    def workshop(self):
        with self.case(42,"Abrir el taller en curso","La sesión recupera la fase Medir y la pregunta 2 de 3 junto al turno de la primera fase."):
            self.open("subjects",True)
            self.do("estOpenWs","[data-aid=main]")
            self.see(".workshop-session-heading","Medir")
            self.see(".workshop-question-position","Pregunta 2 de 3")
            self.see(CHAT,"Son dos kilogramos.")
            self.see(CHAT,"¿Qué masa tiene cada caja?")
        with self.case(43,"Alternar menú, paneles y enfoque","El chat amplio, solo chat, panel, pantalla dividida y enfoque se pueden activar y revertir."):
            def tool(name,extra=""):
                if not self.find(".workshop-options[open]").count():
                    self.click(".workshop-options summary")
                self.click(".workshop-options "+act(name)+extra)
            tool("menu")
            self.see("#side")
            self.p.keyboard.press("Escape")
            tool("sesSetLayout","[data-m=wide]")
            self.see(".ses-grid.mode-wide")
            tool("sesSetLayout","[data-m=chat]")
            self.see(".ses-grid.mode-chat")
            self.snap("solo-chat")
            tool("sesToggleRight")
            self.see("#ses-right-col")
            tool("sesSetLayout","[data-m=split]")
            self.see(".ses-grid.mode-split")
            tool("toggleFocusMode")
            if not self.find(".workshop-options[open]").count():
                self.click(".workshop-options summary")
            self.see(".workshop-options "+act("estBack"),"Salir del taller")
            self.snap("enfoque")
            tool("toggleFocusMode")
            self.see(".ses-grid.mode-split")
        with self.case(44,"Desplegar el caso y abrirlo en el lienzo","La pregunta y el lienzo muestran el mismo caso de las dos cajas."):
            self.open("workshop/main")
            case=".workshop-text-case:has-text('Dos cajas iguales')"
            self.see(case)
            if self.find(case+"[open]").count():
                self.click(case+" summary")
            self.click(case+" summary")
            self.see(case+" div","ocho kilogramos")
            self.do("sesOpenCases","[data-case-id='item:q2']")
            self.see(CURRENT,"Dos cajas iguales")
        with self.case(45,"Revisar caso anterior y volver","El contexto anterior muestra la pesa roja. Al regresar queda activo el caso de las cajas."):
            self.click(".workshop-context-card summary")
            self.do("sesSelectCase")
            self.see(".workshop-context-card.is-selected","pesa roja")
            self.see(".workshop-case-return","contexto anterior")
            self.snap("anterior")
            self.do("sesReturnCurrentCase")
            self.see(CURRENT,"Dos cajas iguales")
            self.check("Retiró el aviso",self.find(".workshop-case-return").count()==0)
        with self.case(48,"Revisar guía y avance","El panel muestra objetivo, modalidad y avance 2 de 3. Explicita que la rúbrica no está disponible en esta vista."):
            self.tab("Guía")
            for label in ["Interpretar magnitudes","Híbrida","Competencias","Actividad 2 de 3","No disponibles en esta vista.","Consulta con tu docente los criterios de evaluación."]:
                self.see("[role=tabpanel]",label)
            self.check("Sin criterios vacíos",self.find(".cfgrow .v:empty").count()==0)
        with self.case(49,"Examinar evidencia de la sesión","Sin desglose se ven mensajes propios. Con una evidencia local sintética se muestran respuesta, logro independiente y nota sugerida."):
            self.tab("Evidencias")
            self.see("[data-testid=workshop-own-messages]","Son dos kilogramos.")
            self.check("Sin insignia de cero",not self.find("[data-tab=ev] .tag").count())
            self.see("[role=tabpanel]","El desglose de evidencias no está disponible")
            self.snap("sin-evidencias")
            self.seed_evidence()
            self.tab("Guía")
            self.tab("Evidencias")
            self.see("[data-tab=ev] .tag","1")
            for label in ["Dos kilogramos exactos","Logro independiente","4/5.0"]:
                self.see("[role=tabpanel]",label)
        with self.case(50,"Mostrar la pregunta activa y regresar","El diálogo identifica la fase actual y el enunciado de las cajas. Al cerrarlo se recupera el chat."):
            self.events.append(["ancho móvil",390,844])
            self.p.set_viewport_size({"width":390,"height":844})
            self.do("sesShowQuestion")
            self.see(MODAL,"Pregunta activa · Medir")
            self.see(MODAL,"¿Cómo la compruebas?")
            self.snap("pregunta")
            self.click(CLOSE)
            self.see(CHAT)
        w,h=USERS[self.who]
        self.p.set_viewport_size({"width":w,"height":h})
        with self.case(51,"Completar dos puntos y observar el contador","El contador sube con una cifra, baja al borrar y llega a 2/2 al completar ambos apartados. Ambos se conservan al alternar de modo."):
            self.fill("[data-pi='0']","4")
            self.see(act("sesSetAnsMode")+"[data-m=parts]","1/2")
            expect(self.find("[data-pi='0']")).to_be_focused()
            self.fill("[data-pi='0']"," ")
            self.see(act("sesSetAnsMode")+"[data-m=parts]","0/2")
            self.fill("[data-pi='0']","Cuatro kg")
            self.fill("[data-pi='1']","Cuatro por dos da ocho.")
            self.check("Indicadores de las dos partes",self.find(".ans-part-row.filled").count()==2 and self.find(".ans-part-lbl").all_inner_texts()[1].endswith("Listo ✓"))
            label=act("sesSetAnsMode")+"[data-m=parts]"
            count=self.find(label).inner_text()
            self.events.append(["contador al escribir",count])
            self.snap("inmediato")
            self.do("sesSetAnsMode","[data-m=free]")
            self.see("#ses-in")
            self.click(label)
            self.see(label,"2/2")
            self.check("Conserva ambas respuestas",self.find("[data-pi='0']").input_value()=="Cuatro kg" and "por dos" in self.find("[data-pi='1']").input_value())
            self.check("Actualiza sin cambiar el modo","2/2" in count)
        with self.case(52,"Ampliar y reducir borrador","La respuesta permanece idéntica en ambos tamaños del editor."):
            self.do("sesSetAnsMode","[data-m=free]")
            self.fill("#ses-in","Borrador con unidades.")
            self.do("sesToggleEditor")
            self.see("#ses-in.is-expanded")
            self.snap("ampliado")
            self.do("sesToggleEditor")
            self.check("Texto en tamaño compacto",self.find("#ses-in").input_value()=="Borrador con unidades." and not self.find("#ses-in.is-expanded").count())
        with self.case(53,"Componer una respuesta con el organizador","El organizador incorpora datos y procedimiento sin consumir pistas ni enviar la respuesta."):
            self.do("organizerOpen")
            self.fill("[name=organized-part-0]","8 kg entre dos cajas")
            self.fill("[name=organized-part-1]","Divido entre dos")
            self.snap("estructura")
            self.click(SUBMIT)
            self.see("#ses-in")
            draft=self.find("#ses-in").input_value()
            self.check("Suma al texto previo",all(t in draft for t in ["Borrador","8 kg","Divido"]))
            self.check("No envía turno",not self.calls("s-main/turn"))
            self.see(HELP,"0 de 1")
        with self.case(46,"Solicitar gráfica y reintentar","Después de un fallo simulado, la segunda solicitud recupera la curva de la pregunta y sesión correctas."):
            self.do("sesRevealGraph")
            self.see("body","No se cargó la gráfica de apoyo")
            self.snap("error")
            self.do("sesRevealGraph")
            self.see(".function-panel svg")
            self.check("Mismo ítem y sesión", [r["query"] for r in self.calls("assignments/main")][-2:]==[dict(graphItem="q2",graphSession="s-main")]*2)
            self.focus(".function-panel svg")
        with self.case(47,"Examinar y ampliar la gráfica","Se puede desplegar la descripción, ver el trazo y cerrar el visor sin perder el chat."):
            self.click(".function-panel summary")
            self.see(".function-panel details","crece cuatro kilogramos")
            self.do("sesZoomVisual")
            self.see(MODAL,"Gráfica de la pregunta")
            self.see(MODAL+" svg polyline")
            self.snap("ampliada")
            self.click(CLOSE)
            self.see(CHAT)
        with self.case(56,"Pedir aclaración sin consumir pistas","La solicitud CLARIFY_STATEMENT mantiene el ítem actual y cero ayudas."):
            self.do("sesClarify")
            self.see(CHAT,"Se pide la masa individual")
            self.check("Intento de aclaración",self.calls("s-main/turn")[-1]["body"]["intent"]=="CLARIFY_STATEMENT")
            self.see(HELP,"0 de 1")
        with self.case(55,"Pedir una pista y verificar consumo","La ayuda de unidades se incorpora al chat. Al llegar a 1 de 1 se desactiva el botón."):
            self.do("sesHint")
            self.see(CHAT,"Pista de unidades")
            self.see(HELP,"1 de 1")
            self.check("Ayuda agotada",self.find(act("sesHint")).is_disabled() and self.calls("s-main/turn")[-1]["body"]["intent"]=="REQUEST_HELP")
        with self.case(58,"Cancelar y confirmar avance con revisión","Cancelar preserva el texto. Confirmar deja el ítem en revisión y muestra la tercera pregunta."):
            if not self.find("#ses-in").count():
                self.do("sesSetAnsMode","[data-m=free]")
            self.fill("#ses-in","Falta comprobar la masa.")
            self.do("sesContinueAfterHelps")
            self.see(MODAL,"Continuar con revisión pendiente")
            self.snap("confirmacion")
            self.click(CLOSE)
            self.check("Conserva al cancelar",self.find("#ses-in").input_value()=="Falta comprobar la masa." and not self.api.review)
            self.do("sesContinueAfterHelps")
            self.click(SUBMIT)
            self.see(".workshop-question-position","Pregunta 3 de 3")
            self.click(".session-progress-history summary")
            self.see(".session-progress-history","Pendiente de revisión docente")
        with self.case(54,"Enviar razonamiento y comprobar avance","Tras enviar el razonamiento de la pregunta 2, la devolución acompaña a la pregunta 3."):
            self.open("subjects",True)
            self.do("estOpenWs","[data-aid=main]")
            self.do("sesSetAnsMode","[data-m=free]")
            self.fill("#ses-in","Son 4 kg porque 4 por 2 es 8.")
            self.do("sesSend")
            self.see(CHAT,"Bien justificado")
            self.see(".workshop-question-position","Pregunta 3 de 3")
            self.check("Texto e ítem",self.calls("s-main/turn")[-1]["body"]["itemId"]=="q2" and self.calls("s-main/turn")[-1]["body"]["studentMessage"].startswith("Son 4 kg"))
        with self.case(59,"Recuperar una confirmación perdida","La recuperación conserva el texto y reutiliza la clave y el cuerpo originales. El servicio simulado registra una sola operación."):
            self.open("workshop/main",True)
            self.do("sesSetAnsMode","[data-m=free]")
            self.fill("#ses-in","Cuatro kg por caja.")
            self.api.fail_turn=True
            self.do("sesSend")
            self.see("[data-testid=session-turn-error]","pendiente")
            self.check("Texto conservado",self.find("#ses-in").input_value()=="Cuatro kg por caja.")
            self.snap("incierto")
            self.do("sesRecoverTurn")
            self.see(".workshop-question-position","Pregunta 3 de 3")
            first,retry=self.calls("s-main/turn")
            self.check("Misma clave y cuerpo",first["key"] and first==retry and len(self.api.operations)==1)
        with self.case(60,"Pausar con texto sin enviar","La pausa vuelve a materias y la ficha muestra Pausado."):
            self.fill("#ses-in","Borrador para libros.")
            self.do("sesPause")
            self.see("[data-assignment-id=main]","Pausado")
            self.check("Pausa confirmada",len(self.calls("s-main/pause"))==1)
        with self.case(61,"Reanudar y recuperar borrador","Al reanudar se conserva el borrador de la tercera pregunta y vuelve a estar habilitado el envío."):
            self.do("estOpenWs","[data-aid=main]")
            self.see(act("sesResume"))
            self.snap("pausado")
            self.do("sesResume")
            self.see(act("sesPause"))
            self.check("Borrador y envío",self.find("#ses-in").input_value()=="Borrador para libros." and self.find(act("sesSend")).is_enabled())
            self.check("Reanuda la asignación",self.calls("sessions/start")[-1]["body"]["assignmentId"]=="main")
        with self.case(57,"Usar la opción de bloqueo en modo clásico","No sé cómo seguir envía una petición de orientación y muestra la primera pista."):
            self.open("workshop/legacy",True)
            self.do("sesQuick","[data-k=idk]")
            self.see(CHAT,"Intenta identificar primero")
            self.check("Solicitud de ayuda",self.calls("s-legacy/turn")[-1]["body"]["studentMessage"]=="No sé cómo resolverlo, ¿me ayudas?")
        with self.case(62,"Actualizar una entrega y abrir perfil","El estado pendiente cambia a nota oficial de 4.1 al actualizar. Se abre el perfil de la edición."):
            self.open("subjects",True)
            self.do("estOpenWs","[data-aid=done]")
            self.see(STATUS,"pendiente de revisión docente")
            self.snap("en-revision")
            self.api.grade_ready=True
            self.do("sesRefreshEvaluation")
            self.see(STATUS,"4.1 / 5")
            self.snap("publicado")
            self.do("estGoProfile")
            self.see("[data-testid=student-profile-context]","2026-II")
        with self.case(63,"Cancelar y confirmar el reinicio de práctica","Cancelar conserva la entrega. Confirmar invoca un único reinicio y vuelve a la primera fase. La conservación de evidencias en servidor queda fuera de la simulación."):
            self.open("workshop/done")
            self.do("sesRestart")
            self.see(MODAL,"Tus evidencias anteriores se conservan")
            self.snap("confirmacion")
            self.click(CLOSE)
            self.see(STATUS,"4.1 / 5")
            self.do("sesRestart")
            self.click(SUBMIT)
            self.see(".workshop-question-position","Pregunta 1 de 3")
            self.see(CHAT,"Nuevo intento")
            self.check("Reinicio único",len(self.calls("s-done/restart"))==1)

def receipt(folder, rows):
    with (folder/"casos.csv").open("w",encoding="utf-8-sig",newline="") as file:
        writer=csv.writer(file,delimiter=";")
        writer.writerow(HEAD)
        writer.writerows(sorted(rows))


def run(user,url,only):
    folder=OUT/user
    folder.mkdir(parents=True,exist_ok=True)
    w,h=USERS[user]
    with sync_playwright() as engine:
        browser=engine.chromium.launch(headless=True)
        try:
            context=browser.new_context(locale="es-CO",viewport={"width":w,"height":h},service_workers="block")
            client=Journey(context.new_page(),user,url,folder)
            for scenario in only:
                getattr(client,scenario)()
                receipt(folder,client.results)
                print(user,scenario,len(client.results),"desconocidas:", client.api.unknown, flush=True)
            return client.results
        finally:
            browser.close()


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--users",nargs="+",choices=USERS,default=["E1"])
    parser.add_argument("--only",nargs="+",default=["subjects","tutor","profile","workshop"])
    args=parser.parse_args()
    assert len(args.users)==len(set(args.users))
    with ThreadingHTTPServer(("127.0.0.1",0),partial(Local,directory=str(ROOT/"mockup"))) as server:
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        try:
            url=f"http://127.0.0.1:{server.server_port}"
            with ThreadPoolExecutor(len(args.users)) as pool:
                rows=[row for batch in pool.map(partial(run,url=url,only=args.only),args.users) for row in batch]
        finally:
            server.shutdown()
    if set(args.only)=={"subjects","tutor","profile","workshop"}:
        assert {(r[0],r[1]) for r in rows}=={(f"E{i:03}",u) for u in args.users for i in range(27,74)}
        assert len(rows)==47*len(args.users)
        receipt(OUT,rows)
        source=[Path(__file__),Path(__file__).with_name("estudiante_datos.py"),*sorted((ROOT/"mockup/js/views/estudiante").glob("*.js"))]
        meta=dict(command=["python","-B","scripts/ux/continuidad/estudiante.py","--users",*args.users],
                  revisions=[subprocess.check_output(["git","rev-parse","HEAD"],cwd=d,text=True).strip() for d in (ROOT,ROOT/"mockup")],
                  sha256={p.relative_to(ROOT).as_posix():hashlib.sha256(p.read_bytes()).hexdigest() for p in source})
        (OUT/"entorno.json").write_text(json.dumps(meta,indent=2),"utf8")
    raise SystemExit(int(any(row[3]!="OK" for row in rows)))
