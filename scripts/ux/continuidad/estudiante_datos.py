"""Datos efímeros del recorrido E027–E073. Un servicio independiente por navegador."""
from urllib.parse import parse_qsl, urlsplit
import time


def page(next_key=None):
    return {"hasMore": bool(next_key), "nextCursor": next_key, "limit": 20}


def msg(role, text, **fields):
    return dict(role=role, content=text, created_at=1797619200000, **fields)


def result(i, hints=0, state="AWAITING_INITIAL_RESPONSE"):
    return dict(itemId=f"q{i}", status=state, attemptsCount=0, maxAttemptsPerItem=4,
                maxPoints=5, cycleIndex=hints, maxHelpDeliveries=1, revision=1,
                diagnosis={"requirements": [{"status": "MISSING", "label": "Unidades"}]},
                responseFormat="Datos: identifica las masas\nProcedimiento: justifica la división")


class Student:
    def __init__(self, user):
        self.user, self.calls, self.unknown = user, [], []
        self.name = {"E1":"Vera", "E2":"Luis", "E3":"Ana"}[user]
        self.rows = [
            dict(subject_id="masa", subject_name="Física", period_name=year, period_id=year,
                 group_name=group, enrollment_id="mat"+group, offering_id="of"+group,
                 section_id="sec"+group, is_current=group=="A")
            for year, group in [("2026-II", "A"), ("2025-II", "B")]]
        self.scope = [dict(id="masa", name="Física", code="F101", periodName=r["period_name"],
                           periodId=r["period_id"], groupName=r["group_name"], canInteract=r["is_current"],
                           enrollmentId=r["enrollment_id"], offeringId=r["offering_id"],
                           sectionId=r["section_id"], hasHistory=True, tutorId="t1",
                           conversationId="ca" if r["is_current"] else "ant") for r in self.rows]
        self.tutors = [dict(id="t1", name="Física general", isDefault=True),
                       dict(id="t2", name="Laboratorio"),
                       dict(id="t3", name="Práctica de magnitudes", assignedPractice=True)]
        self.conversations = {"t1":"ca", "t2":"cb", "t3":"cc"}
        self.history = {k:[msg("assistant",v)] for k,v in {
            "ca":"¿Cómo comparas dos masas?", "cb":"Calibra la balanza del laboratorio.",
            "cc":"Revisa las unidades.", "ant":"Experimento archivado en 2025."}.items()}
        self.pending = None
        self.practice = dict(id="p1", language="es", status="ACTIVE", sourceItemId="q2",
                             concept="magnitudes", scenario="La balanza marca ocho kilogramos.",
                             opening="¿Qué representa una división de la escala?", workshopAssignmentId="ref")
        self.plan = dict(id="p1", status="ACTIVE", sourceRevision=2, subjectId="masa", practice=self.practice,
                         gaps=[dict(reason="Falta indicar la unidad de masa.")],
                         remediationWorkshop=dict(publishedAssignmentId="ref"))
        self.plan_history = [dict(role="ai", text="Partimos de un kilogramo.")]
        self.names = {"new":"Medición inicial", "main":"Magnitudes y unidades", "ref":"Práctica de masa",
                      "done":"Medición completada", "legacy":"Práctica libre", "locked":"Desafío",
                      "next":"Nueva experiencia"}
        self.states = {"main":"ACTIVE","done":"COMPLETED","legacy":"ACTIVE","ref":"ACTIVE"}
        self.index, self.hints, self.log, self.operations = 2, 0, [], {}
        self.review, self.fail_turn, self.grade_ready = False, False, False
        self.grade_error = False
        self.page_error, self.graph_error, self.profile_attempts = True, True, 3

    def assignment(self, aid):
        return dict(self.rows[0], assignment_id=aid, session_status=self.states.get(aid),
                    session_id="s-"+aid if aid in self.states else None,
                    title=self.names[aid], is_graded=aid=="main", weight=30 if aid=="main" else 0,
                    due_date=1798156800000 if aid=="main" else None)

    def workshop(self, aid, graph):
        phases = []
        for n,(phase,case,question) in enumerate([
                ("Comparar","Una pesa roja marca dos kilogramos.","¿Cuánto pesa la pesa roja?"),
                ("Medir","Dos cajas iguales pesan ocho kilogramos.","¿Qué masa tiene cada caja? ¿Cómo la compruebas?"),
                ("Transferir","Tres libros pesan seis kilogramos.","¿Cuánto pesa cada libro?")],1):
            it = dict(id=f"q{n}", question=question, scenario=case)
            if n==2:
                it.update(hasGraph=True, graphAvailable=not graph)
                if graph:
                    axis=dict(min=0,max=8,step=1)
                    panel=dict(id="A",x=axis,y=axis,points=[[0,0],[1,4],[2,8]],variable="x",
                               altText="La masa crece cuatro kilogramos por caja.", ends=["closed","closed"])
                    it["supportPlan"]=dict(type="FUNCTION_GRAPH",title="Masa según cantidad",
                                            trigger="ON_REQUEST",usage="OPTIONAL",scene=dict(version=1,panels=[panel]))
            phases.append(dict(name=phase,items=[it]))
        return dict(workshopId="w-"+aid, title=self.names[aid], subjectId="masa",
                    versionNumber=1, currentPhaseIndex=self.index-1, currentItemIndex=0,
                    objective="Interpretar magnitudes y comprobar unidades.", language="es",
                    isGraded=aid=="main", evalMode="Híbrida", phases=phases)

    def session(self, aid):
        i = self.index if aid=="main" else 1
        status=self.states.get(aid,"ACTIVE")
        legacy=aid in ("legacy","done")
        intents=["SUBMIT_ANSWER","CLARIFY_STATEMENT"]
        intents.append("REQUEST_REVIEW_AND_CONTINUE" if self.hints else "REQUEST_HELP")
        cur=result(i,self.hints,"AWAITING_ASSISTED_RESPONSE" if self.hints else "AWAITING_INITIAL_RESPONSE")
        old=[result(j,0,"REVIEW_REQUIRED" if self.review and j==2 else "CORRECT") for j in range(1,i)]
        log=[msg("assistant", "Compara las pesas y explica cada paso.",messageType="WELCOME")]
        if aid=="main":
            log += [msg("assistant","¿Cuánto pesa la pesa roja?",messageType="QUESTION",itemId="q1",
                        phaseIndex=0,itemIndex=0),msg("student","Son dos kilogramos.")] + self.log
        return dict(id="s-"+aid,studentId=self.user,assignmentId=aid,workshopVersionNumber=1,status=status,
                    currentPhaseIndex=i-1,currentItemIndex=0,log=log,version=1,totalAttempts=i-1,
                    totalHints=self.hints,hintsCount=self.hints,attemptsCount=0,startedAt=1797619200000,
                    lastActivityAt=1797619200000,scoringPolicy=None if legacy else "QUESTION_HELP_V1",
                    currentItemResult=None if legacy else cur,itemResults=old+[cur],permittedIntents=intents)

    def handle(self, route):
        req=route.request
        parsed=urlsplit(req.url)
        if not parsed.path.startswith("/api/"):
            if parsed.hostname=="127.0.0.1":
                return route.continue_()
            return route.abort()
        path=parsed.path.removeprefix("/api/v1/")
        qs=dict(parse_qsl(parsed.query))
        body=req.post_data_json if req.post_data else {}
        key=req.headers.get("x-idempotency-key")
        self.calls.append(dict(path=path,method=req.method,query=qs,body=body,key=key))
        try:
            value=self.respond(path,qs,body,key)
        except Exception as exc:
            self.unknown.append(str(exc))
            value=(500, str(exc))
        if isinstance(value,tuple):
            code,error=value
            route.fulfill(status=code,json={"error":error,"code":"FIXTURE"})
        else:
            route.fulfill(json=dict(success=True, **value))

    def respond(self,p,q,b,key):
        old=q.get("sectionId")=="secB"
        if p=="auth/me":
            return dict(id=self.user,tenantId="lab-"+self.user,role="estudiante",name=self.name)
        if p=="settings/branding":
            return dict(institution={"name":"Laboratorio "+self.user,"branding":{}})
        if "notifications" in p:
            return dict(notifications=[], unreadCount=0, items=[],page=page())
        if p=="student/enrollments":
            return dict(enrollments=self.rows)
        if p=="student/assignments":
            if q.get("assignmentId"):
                ids=[q["assignmentId"]]
            elif "sectionId" in q:
                ids=[] if old else ["main"]
            elif q.get("cursor"):
                if self.page_error:
                    self.page_error=False
                    return 422,"Página temporalmente inaccesible"
                ids=["next"]
            else:
                ids=["main","new","ref","done","legacy"]
            return dict(assignments=[self.assignment(a) for a in ids],page=page("t2" if len(ids)>1 else None))
        if p.startswith("student/assignments/"):
            if q.get("graphItem") and self.graph_error:
                self.graph_error=False
                return 422,"No se cargó la gráfica de apoyo"
            return dict(workshop=self.workshop(p.split("/")[-1],bool(q.get("graphItem"))))
        if p=="insight/pathway/"+self.user:
            nodes=[dict(assignmentId=a,title=self.names[a],type="REMEDIAL" if a=="ref" else "CORE",
                        asgType="Formativo",status=s,unlockReason=r)
                   for a,s,r in [("done","COMPLETED","Aprendizaje demostrado"),("ref","RECOMMENDED","Revisar unidades"),
                                 ("main","AVAILABLE","Comienza el ejercicio"),("locked","LOCKED","Requiere medición")]]
            return dict(nodes=[] if old else nodes)
        if p.startswith("tutor/sessions/"):
            return self.work(p,q,b,key)
        if p.startswith("tutor/subject"):
            return self.tutor(p,q,b)
        if p.startswith("evaluator/sessions/"):
            return dict(status="PUBLISHED",finalScore=4.1) if self.grade_ready else dict(status="PENDING_REVIEW")
        if p.startswith(("evaluator/","insight/student/","remediation/")):
            return self.profile(p,q,b,old)
        self.unknown.append(p)
        return 404,"Ruta sin datos"

    def work(self,p,q,b,key):
        if p=="tutor/sessions/start":
            aid=b["assignmentId"]
            self.states[aid]="ACTIVE"
            return dict(sessionId="s-"+aid)
        aid=p.split("/")[2][2:]
        if p.endswith("/pause"):
            self.states[aid]="PAUSED"
            return {}
        if p.endswith("/restart"):
            self.states[aid]="ACTIVE"
            return dict(sessionId="retry-"+aid,log=[msg("assistant","Nuevo intento desde la primera fase.")])
        if not p.endswith("/turn"):
            return dict(session=self.session(aid))
        if "intent" not in b:
            return dict(reply="Intenta identificar primero el dato conocido.")
        if key in self.operations:
            return self.operations[key]
        intent=b["intent"]
        text={"CLARIFY_STATEMENT":"Se pide la masa individual y una comprobación.",
              "REQUEST_HELP":"Pista de unidades: divide la masa total entre la cantidad de cajas.",
              "SUBMIT_ANSWER":"Bien justificado. Aplica la misma regla a los libros.",
              "REQUEST_REVIEW_AND_CONTINUE":"Tu procedimiento quedó para revisión docente."}[intent]
        if intent=="REQUEST_HELP":
            self.hints+=1
        if intent in ("SUBMIT_ANSWER","REQUEST_REVIEW_AND_CONTINUE"):
            self.index+=1
            self.review=intent=="REQUEST_REVIEW_AND_CONTINUE"
            self.hints=0
        if b.get("studentMessage"):
            self.log.append(msg("student",b["studentMessage"]))
        self.log.append(msg("assistant",text,messageType="FEEDBACK"))
        self.operations[key]=dict(currentItemResult=self.session(aid)["currentItemResult"],reply=text)
        if self.fail_turn:
            self.fail_turn=False
            return 503,"Confirmación perdida"
        return self.operations[key]

    def tutor(self,p,q,b):
        if p=="tutor/subjects":
            return dict(subjects=self.scope)
        if p.endswith("/tutors"):
            return dict(tutors=self.tutors)
        if p.endswith("/messages"):
            cid=q.get("conversationId") or self.conversations[q["tutorId"]]
            tid=next((t for t,c in self.conversations.items() if c==cid),"t1")
            return dict(subject=self.scope[0],offeringId=q["offeringId"],conversationId=cid,
                        tutor=next(t for t in self.tutors if t["id"]==tid),knowledgeMode="HYBRID",
                        sources=[dict(id="k1",title="Guía de masa"),dict(id="k2",title="Libro auxiliar")],
                        messages=self.history[cid],practice=self.practice if tid=="t3" else None)
        if p.endswith("/conversations"):
            self.conversations[b["tutorId"]]="new"
            self.history["new"]=[]
            return dict(conversationId="new")
        if p.endswith("/turns"):
            return dict(turns=[])
        if "/turns/" in p:
            return dict(status="COMPLETED",result=self.pending)
        if p=="tutor/subject/chat":
            cid=b["conversationId"]
            self.history[cid].append(msg("student",b["studentMessage"]))
            pending="incierta" in b["studentMessage"]
            reply="Turno recuperado sin repetir." if pending else "Compara cada caja con la unidad de masa."
            self.history[cid].append(msg("assistant",reply,referencedSources=["Guía de masa"]))
            self.pending=dict(conversationId=cid,tutorId=b["tutorId"],knowledgeMode="HYBRID",reply=reply,
                              referencedSources=["Guía de masa"])
            if pending:
                return 503,"Respuesta por confirmar"
            time.sleep(.16)
            return self.pending
        raise ValueError(p)

    def profile(self,p,q,b,old):
        if p.startswith("insight/student/"):
            return dict(recommendation=dict(text="Repite la medición con unidades."),
                        profile=dict(summary=dict(totalAttempts=1 if old else self.profile_attempts,totalHints=0 if old else 2),
                            competencies=[dict(competencyName="Medir masa",currentLevel=2,status="CONFIRMED_TEACHER",independentEvidenceCount=1),
                                          dict(competencyName="Comparar unidades",currentLevel=1,status="AI_PROPOSAL_PENDING"),
                                          dict(competencyName="Tiempo y energía",status="NO_EVIDENCE")]))
        if p=="evaluator/my-grades":
            if self.grade_error:
                return 422,"Consulta de notas interrumpida"
            if old:
                return dict(grades=[dict(id="prior",workshopTitle="Medición de 2025",subjectName="Física",finalScore=3.5)],page=page())
            if q.get("cursor"):
                return dict(grades=[dict(id="g2",workshopTitle="Segunda medición",subjectName="Física",finalScore=4.5)],page=page())
            credits=[dict(id=i,sourceItemId="q2",exactPoints=n,publishedDelta=n,compensatesId="c1" if i=="c2" else None)
                     for i,n in [("c1",0.2),("c2",-0.2),("c3",0.5)]]
            grade=dict(id="g1",workshopTitle="Medición inicial",subjectName="Física",finalScore=4,baseScore=3.5,
                       teacherNote="Explica las conversiones",recoveryCredits=credits,
                       recoveryPolicy=dict(workshopGradeCeiling=4.5,requireIndependentAchievement=True),
                       closure=dict(state="applied",closed=2,total=2,message="Cierre verificado",mode="teacher",target=3))
            return dict(grades=[grade],page=page("g2"))
        if p.endswith("/course-grade"):
            return dict(status="READY",exactScore=3.5 if "secB" in p else 4.2)
        if p=="remediation/plans":
            if old:
                return dict(plans=[],page=page())
            if q.get("cursor"):
                return dict(plans=[dict(id="p2",sourceRevision=1,status="WAITING_REVIEW",gaps=[dict(reason="Verifica escalas")])],page=page())
            return dict(plans=[self.plan],page=page("p2"))
        if p=="remediation/plans/p1":
            return dict(plan=dict(self.plan,tutorHistory=self.plan_history))
        if p.endswith("/tutor/turn"):
            self.plan_history.extend([dict(role="me",text=b["studentMessage"]),dict(role="ai",text="¿Qué unidad indica la escala?")])
            return dict(history=self.plan_history,learningState=dict(objectiveId="masa",stage="PRACTICE",comprehensionBps=7500))
        raise ValueError(p)
