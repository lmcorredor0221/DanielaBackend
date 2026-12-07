import assert from 'node:assert/strict';

/** Runs only inside tutor-math-http-source's guarded disposable HTTP fixture. */
export async function runGradePublicationHttpTests({t,pool,fixture:f,request,createQuestionHelpWorkshop,createWorkshop,helpTurn,mockRequests}) {
  const evaluate=async w=>{
    const response=await request('teacher','POST','/evaluator/evaluate',{sessionId:w.sessionId,assignmentId:w.assignmentId});
    assert.equal(response.status,200,JSON.stringify(response.data));return response.data;
  };
  const finish=async(w,answers)=>{
    for(const answer of answers) {
      let response=await helpTurn(w,'SUBMIT_ANSWER',answer?'4':'5');assert.equal(response.status,200,JSON.stringify(response.data));
      if(!answer) for(let cycle=1;cycle<=3;cycle++) {
        response=await helpTurn(w,'REQUEST_HELP');assert.equal(response.status,200,JSON.stringify(response.data));
        response=await helpTurn(w,'SUBMIT_ANSWER','5');assert.equal(response.status,200,JSON.stringify(response.data));
      }
    }
  };
  const row=async id=>(await pool.query('SELECT * FROM final_evaluations WHERE id=$1',[id])).rows[0];
  const grade=async w=>(await pool.query('SELECT * FROM grades WHERE assignment_id=$1 AND student_id=$2',[w.assignmentId,f.student])).rows[0];
  const approve=async id=>{const response=await request('teacher','POST',`/evaluator/reviews/${id}/approve`,{note:'Revisión docente del cálculo persistido en el fixture.'});assert.equal(response.status,200,JSON.stringify(response.data));return response;};
  const publish=id=>request('teacher','POST',`/evaluator/reviews/${id}/publish`,{});

  await t.test('TT06 HTTP: pendiente conserva null y no se puede aprobar ni publicar',async()=>{
    const w=await createQuestionHelpWorkshop([{question:'Explica sqrt(2)',expectedSolution:'sqrt(2)',mathVerification:{kind:'EXPRESSION',expectedExpression:'sqrt(2)'}}]);
    assert.equal((await helpTurn(w,'SUBMIT_ANSWER','sqrt(2)')).status,200);
    const result=await evaluate(w),id=result.evaluationId;assert.equal(result.score,null);assert.equal(result.proposal,undefined);
    const publicState=await request('student','GET',`/evaluator/sessions/${w.sessionId}/status`);assert.equal(publicState.status,200,JSON.stringify(publicState.data));assert.equal(publicState.data.status,'PENDING_REVIEW');assert.equal(publicState.data.finalScore,null);assert.doesNotMatch(JSON.stringify(publicState.data),/aiSuggestedScore|proposal|expectedSolution|forensicAudit/);
    assert.notEqual((await request('peer','GET',`/evaluator/sessions/${w.sessionId}/status`)).status,200);
    const detail=await request('teacher','GET',`/evaluator/evaluations/${id}`);assert.equal(detail.status,200,JSON.stringify(detail.data));
    assert.equal(detail.data.evaluation.aiSuggestedScore,null);assert.equal(detail.data.evaluation.finalScore,null);
    for(const action of ['approve','publish']) {
      const denied=await request('teacher','POST',`/evaluator/reviews/${id}/${action}`,{note:'Intento de publicar sin resolver evidencia.'});
      assert.ok(denied.status>=400&&denied.status<500,JSON.stringify(denied));
    }
    assert.equal((await row(id)).final_score,null);assert.equal(await grade(w),undefined);
    assert.notEqual((await request('student','GET',`/evaluator/evaluations/${id}`)).status,200,'El detalle privado no aparece antes de publicación');
  });

  await t.test('TT06 HTTP: cero real, autorización y publicación concurrente generan una revisión lógica',async()=>{
    const w=await createQuestionHelpWorkshop([{}]);const calls=mockRequests.length;await finish(w,[false]);
    const result=await evaluate(w),id=result.evaluationId;assert.equal(Number(result.proposal.suggestedScore),0);
    assert.notEqual((await request('stranger','POST',`/evaluator/reviews/${id}/approve`,{})).status,200);
    assert.equal((await request('student','POST',`/evaluator/reviews/${id}/publish`,{})).status,403);
    await approve(id);assert.equal(Number((await row(id)).final_score),0);
    const results=await Promise.all([publish(id),publish(id)]);for(const response of results)assert.equal(response.status,200,JSON.stringify(response.data));
    const published=await grade(w);assert.ok(published);assert.equal(Number(published.score),0);assert.equal(published.is_published,true);
    const before=(await pool.query('SELECT * FROM grade_revisions WHERE session_id=$1 ORDER BY revision',[w.sessionId])).rows;assert.equal(before.length,1);assert.equal(Number(before[0].published_score),0);
    const eventCount=async()=>Number((await pool.query("SELECT count(*) FROM outbox_events WHERE payload->>'evaluationId'=$1 AND event_type IN ('notify','lti_sync')",[id])).rows[0].count);
    const events=await eventCount();assert.equal(events,2);assert.equal((await publish(id)).status,200);
    assert.equal(await eventCount(),events);assert.deepEqual((await pool.query('SELECT * FROM grade_revisions WHERE session_id=$1 ORDER BY revision',[w.sessionId])).rows,before);
    const visible=await request('student','GET',`/evaluator/evaluations/${id}`);assert.equal(visible.status,200,JSON.stringify(visible.data));assert.equal(visible.data.evaluation.finalScore,0);
    assert.doesNotMatch(JSON.stringify(visible.data),/expectedSolution|expectedExpression|forensicAudit|assessmentPolicySnapshot/);
    assert.notEqual((await request('peer','GET',`/evaluator/evaluations/${id}`)).status,200);
    assert.equal(mockRequests.length,calls,'Matemática, cierre, revisión y publicación no requieren otra llamada LLM');
    const detail=await request('teacher','GET',`/evaluator/evaluations/${id}`),session=await request('student','GET',`/tutor/sessions/${w.sessionId}`);assert.equal(detail.status,200);assert.equal(session.status,200);
    const item=session.data.session.itemResults[0];const correction={expectedRevision:detail.data.evaluation.revision,note:'Nueva revisión del ítem agotado conservando el historial de ayudas.',itemCorrections:[{itemId:item.itemId,expectedRevision:item.revision,outcome:'CORRECT',note:'El procedimiento aportado por el estudiante satisface el criterio.'}]};
    const revised=await request('teacher','POST',`/evaluator/reviews/${id}/revise`,correction);assert.equal(revised.status,200,JSON.stringify(revised.data));assert.equal(Number((await grade(w)).score),0);
    const next=await evaluate(w);assert.equal(Number(next.proposal.suggestedScore),2,'La revisión mantiene el factor de la tercera ayuda (4/10 ×5)');
    await approve(id);assert.equal((await publish(id)).status,200);const correctedGrade=await grade(w);assert.equal(Number(correctedGrade.score),2);assert.equal(Number(correctedGrade.base_score),0);
    const history=(await pool.query('SELECT published_score FROM grade_revisions WHERE session_id=$1 ORDER BY revision',[w.sessionId])).rows;assert.deepEqual(history.map(x=>Number(x.published_score)),[0,2]);assert.equal(mockRequests.length,calls);
  });

  await t.test('TT06 HTTP: precisión institucional de cuatro decimales sobrevive revisión, publicación y recarga',async()=>{
    const prior=await request('admin','GET','/settings/assessment-policy');assert.equal(prior.status,200);
    const changed=await request('admin','PUT','/settings/assessment-policy',{expectedRevision:prior.data.snapshot.revision,policy:{...prior.data.snapshot.policy,decimals:4}});assert.equal(changed.status,200,JSON.stringify(changed.data));
    try {
      const w=await createQuestionHelpWorkshop([{id:'precision_1'},{id:'precision_2'},{id:'precision_3'}]);await finish(w,[true,true,false]);
      const result=await evaluate(w),id=result.evaluationId;assert.equal(Number(result.proposal.suggestedScore),3.3333);
      await approve(id);assert.equal((await publish(id)).status,200);assert.equal(String((await grade(w)).score),'3.3333');assert.equal(String((await row(id)).final_score),'3.3333');
      const revision=(await pool.query('SELECT published_score,snapshot FROM grade_revisions WHERE session_id=$1',[w.sessionId])).rows[0];assert.equal(String(revision.published_score),'3.3333');
      const visible=await request('student','GET',`/evaluator/evaluations/${id}`);assert.equal(visible.status,200);assert.equal(visible.data.evaluation.finalScore,3.3333);
      const weightsPath=`/academic/sections/${f.section}/workshop-weights`,coursePath=`/evaluator/sections/${f.section}/students/${f.student}/course-grade`;
      const initialCourse=await request('teacher','GET',coursePath);assert.equal(initialCourse.status,200,JSON.stringify(initialCourse.data));assert.equal(initialCourse.data.status,'INVALID_WEIGHTS');
      const weights=await request('teacher','GET',weightsPath);assert.equal(weights.status,200,JSON.stringify(weights.data));
      const assignments=weights.data.assignments.map(x=>({assignmentId:x.assignmentId,weight:x.assignmentId===w.assignmentId?100:0,isGraded:x.assignmentId===w.assignmentId}));assert.ok(assignments.some(x=>x.isGraded));
      const saved=await request('teacher','PUT',weightsPath,{assignments});assert.equal(saved.status,200,JSON.stringify(saved.data));
      const course=await request('student','GET',coursePath);assert.equal(course.status,200,JSON.stringify(course.data));assert.equal(course.data.status,'READY');assert.equal(Number(course.data.score),3.3333);
      const invalid=await request('teacher','PUT',weightsPath,{assignments:assignments.map(x=>x.isGraded?{...x,weight:99}:x)});assert.equal(invalid.status,422,JSON.stringify(invalid.data));
      assert.equal((await request('teacher','GET',weightsPath)).data.assignments.find(x=>x.assignmentId===w.assignmentId).weight,100);
      assert.notEqual((await request('stranger','PUT',weightsPath,{assignments})).status,200);
    } finally {
      const current=await request('admin','GET','/settings/assessment-policy');const restored=await request('admin','PUT','/settings/assessment-policy',{expectedRevision:current.data.snapshot.revision,policy:prior.data.snapshot.policy});assert.equal(restored.status,200);
    }
  });

  await t.test('TT06 HTTP: Manual legacy acepta una nota docente explícita sin inventar propuesta',async()=>{
    const w=await createWorkshop('TEACHER',{evalMode:'Manual'});
    for(const studentMessage of ['5/6','4']){const response=await request('student','POST',`/tutor/sessions/${w.sessionId}/turn`,{studentMessage});assert.equal(response.status,200,JSON.stringify(response.data));}
    const calls=mockRequests.length,result=await evaluate(w),id=result.evaluationId;assert.equal(result.proposal,undefined);
    const invalid=await request('teacher','POST',`/evaluator/reviews/${id}/modify`,{level:3,score:null,note:'Este valor ausente no representa una nota cero.'});assert.ok(invalid.status>=400&&invalid.status<500,JSON.stringify(invalid));
    const modified=await request('teacher','POST',`/evaluator/reviews/${id}/modify`,{level:3,score:4.8,note:'Decisión docente explícita sobre la evidencia completa del taller.'});assert.equal(modified.status,200,JSON.stringify(modified.data));
    assert.equal((await publish(id)).status,200);assert.equal(Number((await grade(w)).score),4.8);assert.equal(mockRequests.length,calls);
    const detail=await request('teacher','GET',`/evaluator/evaluations/${id}`);assert.equal(detail.status,200);const revision=detail.data.evaluation.revision;assert.ok(Number.isInteger(revision));
    const correction={expectedRevision:revision,level:3,score:4.6,note:'Corrección posterior justificada sin reemplazar la nota base histórica.'};
    const corrected=await request('teacher','POST',`/evaluator/reviews/${id}/revise`,correction);assert.equal(corrected.status,200,JSON.stringify(corrected.data));assert.equal(Number((await grade(w)).score),4.8,'La revisión aún no publicada conserva la nota oficial anterior');
    const pending=await request('student','GET',`/evaluator/sessions/${w.sessionId}/status`);assert.equal(pending.status,200);assert.equal(pending.data.finalScore,4.8);assert.equal(pending.data.revisionPending,true);
    const stale=await request('teacher','POST',`/evaluator/reviews/${id}/revise`,correction);assert.ok([200,409].includes(stale.status),JSON.stringify(stale.data));
    assert.equal((await publish(id)).status,200);assert.equal(Number((await grade(w)).score),4.6);
    const revisions=(await pool.query('SELECT * FROM grade_revisions WHERE session_id=$1 ORDER BY revision',[w.sessionId])).rows;assert.equal(revisions.length,2);assert.deepEqual(revisions.map(x=>Number(x.published_score)),[4.8,4.6]);
  });

  await t.test('TT06 E03: automatización respeta modo, permisos institucionales y evidencia completa',async()=>{
    const prior=await request('admin','GET','/settings/assessment-policy');assert.equal(prior.status,200);const calls=mockRequests.length;
    const setPolicy=async patch=>{const current=await request('admin','GET','/settings/assessment-policy');const saved=await request('admin','PUT','/settings/assessment-policy',{expectedRevision:current.data.snapshot.revision,policy:{...prior.data.snapshot.policy,...patch}});assert.equal(saved.status,200,JSON.stringify(saved.data));};
    try {
      for(const [evalMode,allowAutomaticEvaluation,allowAutomaticPublication,eligible,published] of [
        ['Manual',true,true,false,false],['Híbrida',true,true,false,false],['Automática',false,false,false,false],
        ['Automática',true,false,true,false],['Automática',true,true,true,true]
      ]) {
        await setPolicy({allowAutomaticEvaluation,allowAutomaticPublication});
        const w=await createQuestionHelpWorkshop([{}],{evalMode});await finish(w,[true]);const result=await evaluate(w);
        assert.equal(result.automaticDecision.eligible,eligible,JSON.stringify({evalMode,result}));assert.equal(result.automaticDecision.publish,published);
        assert.equal(result.status,published?'PUBLISHED':'PENDING_REVIEW');assert.equal(result.automaticDecision.executionSource,'HTTP');assert.equal(result.automaticDecision.initiatedById,f.teacher);
        const stored=await grade(w);if(!published){assert.equal(stored,undefined);continue;}
        assert.equal(Number(stored.score),5);assert.equal((await row(result.evaluationId)).reviewed_by_id,null,'La decisión automática no suplanta una revisión docente');
        const replay=await evaluate(w);assert.equal(replay.evaluationId,result.evaluationId);assert.equal(replay.status,'PUBLISHED');
        assert.equal(Number((await pool.query('SELECT count(*) FROM grade_revisions WHERE session_id=$1',[w.sessionId])).rows[0].count),1);
      }
      const pending=await createQuestionHelpWorkshop([{question:'Dominio no soportado sqrt(2)',expectedSolution:'sqrt(2)',mathVerification:{kind:'EXPRESSION',expectedExpression:'sqrt(2)'}}],{evalMode:'Automática'});
      assert.equal((await helpTurn(pending,'SUBMIT_ANSWER','sqrt(2)')).status,200);const uncertain=await evaluate(pending);assert.equal(uncertain.status,'PENDING_REVIEW');assert.equal(uncertain.score,null);assert.equal(uncertain.automaticDecision.publish,false);assert.equal(await grade(pending),undefined);
      const worker=await createQuestionHelpWorkshop([{}],{evalMode:'Automática'});await finish(worker,[true]);const {executeJob}=await import('../src/jobs/handlers.ts');
      const result=await executeJob('evaluate_evidence',{tenantId:f.tenant,sessionId:worker.sessionId,assignmentId:worker.assignmentId,studentId:f.student});assert.equal(result.success,true);assert.equal(result.status,'PUBLISHED');assert.equal(Number((await grade(worker)).score),5);
      const audit=(await pool.query('SELECT audit_trail FROM evaluation_runs WHERE session_id=$1 ORDER BY created_at DESC LIMIT 1',[worker.sessionId])).rows[0].audit_trail;assert.equal(audit.result.automaticDecision.executionSource,'WORKER');assert.equal(audit.result.automaticDecision.initiatedById,f.student);
      assert.equal(mockRequests.length,calls,'La automatización no añade evaluaciones LLM a resultados matemáticos concluyentes');
    } finally {await setPolicy({});}
  });
}
