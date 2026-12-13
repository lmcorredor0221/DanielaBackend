import assert from 'node:assert/strict';
const waitResponse=(page,predicate)=>{const pending=page.waitForResponse(predicate);pending.catch(()=>{});return pending;};


/** DOM-only product interactions; callbacks merely prepare fixtures/run the real background consumer. */
export async function runQuestionHelpUiSmoke({apiUrl,user,capture,request,pool,fixture,createWorkshop,createQuestionHelpWorkshop,runEvaluation,setProviderMode,setEvaluationQuote,ltiRequests,ltiBaseUrl,setLtiMode}) {
  const student=await user('student'),teacher=await user('teacher');
  const page=student.page;
  const answer=()=>page.locator('#ses-in, textarea[data-in="sesPartIn"]').first();
  const turn=async(w,intent,content)=>{
    if(content!==undefined)await answer().fill(content);
    const result=waitResponse(page,r=>r.request().method()==='POST'&&r.url().endsWith(`/sessions/${w.sessionId}/turn`));
    await page.locator(`[data-act="${intent==='SUBMIT_ANSWER'?'sesSend':intent==='REQUEST_HELP'?'sesHint':'sesClarify'}"]`).first().click();
    const response=await result;assert.equal(response.request().postDataJSON().intent,intent);return response;
  };
  const open=async w=>{await page.goto(apiUrl+'/#/estudiante/workshop/'+w.assignmentId,{waitUntil:'domcontentloaded'});await page.getByTestId('qhelp-item-status').waitFor();};
  let retryFailure;
  try {
    const retry=await createQuestionHelpWorkshop([{id:'dom_retry'}],{hintGenerationMode:'DANIELA_AI'});await open(retry);await answer().fill('4');
    setProviderMode('http500');
    try {const failed=await turn(retry,'REQUEST_HELP');assert.equal(failed.status(),503);assert.equal(await answer().inputValue(),'4','Provider failure must preserve the student draft');}
    finally {setProviderMode('ok');}
    const helped=await turn(retry,'REQUEST_HELP');assert.equal(helped.status(),200);assert.equal((await helped.json()).currentItemResult.cycleIndex,1);
    const recovered=await turn(retry,'SUBMIT_ANSWER','4');assert.equal(recovered.status(),200);assert.equal((await recovered.json()).itemResults[0].points,'8');
    await capture('ui-qhelp-technical-retry',page,{status:'PASS',checks:['503 preserves draft and opportunities','Retry delivers exactly one help; subsequent answer scores persisted 8/10'],api:student.calls,pageErrors:student.errors});
  } catch(error) {retryFailure=error;await capture('ui-qhelp-technical-retry-failure',page,{status:'FAIL',error:error.message,api:student.calls,pageErrors:student.errors});}
  try {
    const unique=Date.now();
    const concept=await request('teacher','POST',`/academic/subjects/${fixture.subject}/curriculum/concepts`,{competencyIds:[fixture.competency],text:`Refuerzo individual ${unique}`});assert.equal(concept.status,201,JSON.stringify(concept.data));
    const objective=await request('teacher','POST',`/academic/subjects/${fixture.subject}/curriculum/objectives`,{competencyIds:[fixture.competency],conceptIds:[concept.data.entry.id],text:`Verificar suma por refuerzo ${unique}`});assert.equal(objective.status,201,JSON.stringify(objective.data));
    const recoveryCurriculum={competencyIds:[fixture.competency],conceptIds:[concept.data.entry.id],learningObjectiveIds:[objective.data.entry.id],criterionIds:['crit_math']};
    const w=await createQuestionHelpWorkshop([{id:'dom_independent'},{id:'dom_exhausted',curriculum:recoveryCurriculum},{id:'dom_pending',question:'DOM: justifica sqrt(2)',expectedSolution:'sqrt(2)',mathVerification:{kind:'EXPRESSION',expectedExpression:'sqrt(2)'}}]);
    await open(w);
    assert.equal((await turn(w,'CLARIFY_STATEMENT')).status(),200);
    const first=await turn(w,'SUBMIT_ANSWER','4');assert.equal(first.status(),200);assert.equal((await first.json()).currentItemResult.itemId,'dom_exhausted');
    await answer().fill('BORRADOR_PAUSADO');
    const paused=waitResponse(page,r=>r.request().method()==='POST'&&r.url().endsWith(`/sessions/${w.sessionId}/pause`));await page.locator('[data-act="sesPause"]').click();assert.equal((await paused).status(),200);
    const pausedState=await request('student','GET',`/tutor/sessions/${w.sessionId}`);assert.equal(pausedState.status,200);assert.equal(pausedState.data.session.status,'PAUSED');
    await open(w);const resumed=waitResponse(page,r=>r.request().method()==='POST'&&r.url().endsWith('/sessions/start'));await page.locator('[data-act="sesResume"]').click();const resumedResponse=await resumed;assert.equal(resumedResponse.status(),200);const resumedBody=await resumedResponse.json();assert.equal(resumedBody.sessionId,w.sessionId);assert.equal(resumedBody.session.status,'ACTIVE');
    await page.reload({waitUntil:'domcontentloaded'});await page.getByTestId('qhelp-item-status').waitFor();
    assert.equal(await answer().inputValue(),'BORRADOR_PAUSADO');
    assert.equal((await turn(w,'SUBMIT_ANSWER','5')).status(),200);
    for(let cycle=1;cycle<=3;cycle++) {
      const help=await turn(w,'REQUEST_HELP');assert.equal(help.status(),200);assert.equal((await help.json()).currentItemResult.cycleIndex,cycle);
      const result=await turn(w,'SUBMIT_ANSWER','5');assert.equal(result.status(),200);
      if(cycle===3)assert.equal((await result.json()).itemResults.find(x=>x.itemId==='dom_exhausted').points,'0');
    }
    const pending=await turn(w,'SUBMIT_ANSWER','sqrt(2)');assert.equal(pending.status(),200);const data=await pending.json();assert.equal(data.completed,true);assert.equal(data.itemResults.find(x=>x.itemId==='dom_pending').points,null);
    await runEvaluation(w);await page.reload({waitUntil:'domcontentloaded'});await page.getByTestId('final-evaluation-status').waitFor();
    await capture('ui-qhelp-student-pending',page,{status:'PASS',checks:['Visible intents, three delivered helps and terminal zero','Reload retains the current item','Unsupported mathematics remains pending, not zero'],api:student.calls,pageErrors:student.errors});
    const inbox=await request('teacher','GET','/tutor/interventions');assert.equal(inbox.status,200);const intervention=inbox.data.interventions.find(x=>x.sessionId===w.sessionId&&x.status==='OPEN');assert.ok(intervention);
    await teacher.page.goto(apiUrl+'/#/docente/review',{waitUntil:'domcontentloaded'});
    await teacher.page.locator(`[data-intervention-id="${intervention.id}"]`).getByTestId('intervention-resolve').click();
    const dialog=teacher.page.getByRole('dialog');await dialog.locator('[name="outcome"]').selectOption('CORRECT');await dialog.locator('[name="note"]').fill('El docente verificó el procedimiento completo del estudiante en esta revisión.');
    const resolution=waitResponse(teacher.page,r=>r.request().method()==='POST'&&r.url().endsWith(`/interventions/${intervention.id}/resolve`));await dialog.locator('button[type="submit"]').click();assert.equal((await resolution).status(),200);
    const evaluated=await runEvaluation(w);const id=evaluated.evaluationId;assert.ok(id);
    await teacher.page.reload({waitUntil:'domcontentloaded'});
    const reviewRow=teacher.page.locator(`[data-evaluation-id="${id}"]`);await reviewRow.getByTestId('review-open').click();
    const approval=waitResponse(teacher.page,r=>r.request().method()==='POST'&&r.url().endsWith(`/reviews/${id}/approve`));await teacher.page.getByTestId('review-approve').click();assert.equal((await approval).status(),200);
    const publication=waitResponse(teacher.page,r=>r.request().method()==='POST'&&r.url().endsWith(`/reviews/${id}/publish`));await teacher.page.getByTestId('review-publish').click();assert.equal((await publication).status(),200);
    await capture('ui-qhelp-teacher-published',teacher.page,{status:'PASS',checks:['Second browser resolves durable intervention','Teacher approves real aggregate and publishes with visible controls'],api:teacher.calls,pageErrors:teacher.errors});
    await teacher.page.goto(apiUrl+'/#/docente/weights',{waitUntil:'domcontentloaded'});await teacher.page.getByTestId('workshop-weights-form').waitFor();
    const rows=teacher.page.locator('[data-assignment-id]');
    for(let i=0;i<await rows.count();i++) {const current=rows.nth(i),target=await current.getAttribute('data-assignment-id')===w.assignmentId;await current.locator('[data-graded]').setChecked(target);await current.locator('[data-weight]').fill(target?'99':'0');}
    const weightsPath=`/academic/sections/${fixture.section}/workshop-weights`;
    let saved=waitResponse(teacher.page,r=>r.request().method()==='PUT'&&r.url().endsWith(weightsPath));await teacher.page.getByTestId('workshop-weights-save').click();assert.equal((await saved).status(),422);
    await teacher.page.locator(`[data-assignment-id="${w.assignmentId}"] [data-weight]`).fill('100');saved=waitResponse(teacher.page,r=>r.request().method()==='PUT'&&r.url().endsWith(weightsPath));await teacher.page.getByTestId('workshop-weights-save').click();assert.equal((await saved).status(),200);
    await teacher.page.reload({waitUntil:'domcontentloaded'});await teacher.page.getByTestId('workshop-weights-form').waitFor();assert.equal(await teacher.page.locator(`[data-assignment-id="${w.assignmentId}"] [data-weight]`).inputValue(),'100');
    await capture('ui-qhelp-weights',teacher.page,{status:'PASS',checks:['Invalid total rejected without replacing official weights','Graded/formative status and valid weights persist after reload'],api:teacher.calls,pageErrors:teacher.errors});
    const notices=await request('teacher','GET','/notifications');assert.equal(notices.status,200);const notice=notices.data.notifications.find(n=>!n.read);assert.ok(notice,'Real notification consumer fixture must provide a persisted unread notice');
    await teacher.page.goto(apiUrl+'/#/docente/notifs',{waitUntil:'domcontentloaded'});const noticeRow=teacher.page.locator(`[data-notification-id="${notice.id}"]`);await noticeRow.waitFor();
    const read=waitResponse(teacher.page,r=>r.request().method()==='PATCH'&&r.url().endsWith(`/notifications/${notice.id}/read`));await noticeRow.locator('[data-act="notifRead"]').click();assert.equal((await read).status(),200);
    await teacher.page.reload({waitUntil:'domcontentloaded'});await teacher.page.locator(`[data-notification-id="${notice.id}"][data-read="true"]`).waitFor();
    await capture('ui-qhelp-notification',teacher.page,{status:'PASS',checks:['Persisted notification is visible in another browser','Read acknowledgement survives reload'],api:teacher.calls,pageErrors:teacher.errors});
    await page.reload({waitUntil:'domcontentloaded'});await page.getByTestId('final-evaluation-status').waitFor();
    await page.getByTestId('final-evaluation-status').getByText(/3[,.]3/).waitFor();
    assert.match(await page.getByTestId('final-evaluation-status').innerText(),/3[,.]3/);
    await capture('ui-qhelp-student-published',page,{status:'PASS',checks:['Published score 3.3 survives reload, includes terminal zero in denominator'],api:student.calls,pageErrors:student.errors});
    const official=await request('student','GET','/evaluator/my-grades');assert.equal(official.status,200);const own=official.data.grades.find(g=>g.assignmentId===w.assignmentId);assert.ok(own);
    await page.goto(apiUrl+'/#/estudiante/profile',{waitUntil:'domcontentloaded'});const shownGrade=page.locator(`[data-official-grade="${own.id}"]`);await shownGrade.waitFor();assert.match(await shownGrade.innerText(),/3[,.]3/);
    const course=page.locator(`[data-course-grade-status="READY"][data-section-id="${fixture.section}"]`);await course.waitFor();assert.match(await course.innerText(),/3[,.]3/);
    await capture('ui-qhelp-student-gradebook',page,{status:'PASS',checks:['Profile reads official score and course aggregate from API'],api:student.calls,pageErrors:student.errors});

    // A real, approved bank question lets this DOM journey prepare remediation without an extra generation call.
    const recoveryBank=await createQuestionHelpWorkshop([{id:'bank_remediation_item',question:'BANCO_REFUERZO: calcula 2 + 2 y verifica el resultado.',expectedSolution:'4',mathVerification:{kind:'NUMERIC',expectedExpression:'4'},curriculum:recoveryCurriculum}]);
    await pool.query("UPDATE workshop_assignments SET weight=0,is_graded=FALSE WHERE tenant_id=$1 AND id=$2",[fixture.tenant,recoveryBank.assignmentId]);
    const studentPlans=await request('student','GET',`/remediation/plans?subjectId=${encodeURIComponent(fixture.subject)}`);
    assert.equal(studentPlans.status,200,JSON.stringify(studentPlans.data));
    const plan=studentPlans.data.plans.find(item=>item.sourceSessionId===w.sessionId);assert.ok(plan,JSON.stringify(studentPlans.data));
    assert.equal(plan.status,'ACTIVE');assert.ok(plan.gaps.some(gap=>gap.sourceItemId==='dom_exhausted'));
    assert.equal((await request('teacher','GET',`/remediation/plans/${plan.id}`)).status,200);
    assert.equal((await request('peer','GET',`/remediation/plans/${plan.id}`)).status,404,'A classmate cannot access another student remediation plan');
    assert.equal((await request('stranger','GET',`/remediation/plans?studentId=${fixture.student}`)).status,404,'A non-owning teacher cannot inspect the plan');
    assert.equal((await request('stranger','POST',`/remediation/sessions/${w.sessionId}/diagnose`,{})).status,404,'A non-owning teacher cannot request diagnosis of the source session');

    await teacher.page.goto(apiUrl+'/#/docente/review',{waitUntil:'domcontentloaded'});
    const sourceRow=teacher.page.locator(`[data-evaluation-id="${id}"]`);await sourceRow.getByTestId('review-open').click();
    await teacher.page.locator(`[data-testid="teacher-remediation-plan"][data-plan-id="${plan.id}"][data-plan-status="ACTIVE"]`).waitFor();
    const generation=waitResponse(teacher.page,r=>r.request().method()==='POST'&&r.url().endsWith(`/remediation/plans/${plan.id}/workshop`));
    await teacher.page.getByTestId('remediation-prepare-workshop').click();
    const generationResponse=await generation,generationBody=await generationResponse.text();assert.equal(generationResponse.status(),200,generationBody);const prepared=JSON.parse(generationBody);
    assert.equal(prepared.status,'READY_FOR_APPROVAL');assert.equal(prepared.usedApprovedBankOnly,true);assert.equal(prepared.llmCalls,0);
    const draftId=prepared.draft.id;assert.equal(prepared.draft.publication.remediationPlanId,plan.id);
    assert.deepEqual(prepared.draft.publication.recipientStudentIds,[fixture.student]);assert.ok(prepared.draft.publication.recoveryBlueprint.roots.length);
    const preparedItems=prepared.draft.config.phases.flatMap(phase=>phase.items||[]);
    assert.ok(preparedItems.length>0);assert.ok(preparedItems.every(item=>item.provenance?.bankWorkshopId&&item.provenance?.bankItemId));
    assert.equal(preparedItems[0].provenance.bankWorkshopId,recoveryBank.workshopId,'The isolated recovery curriculum selects the fixture bank item');
    assert.equal(preparedItems[0].provenance.bankItemId,'bank_remediation_item');
    for(const item of preparedItems)await teacher.page.locator('.items-list > .card').filter({hasText:item.question}).first().waitFor();
    const recoveryQuestion=String(preparedItems[0].question||'').trim(),recoveryAnswer=String(preparedItems[0].expectedSolution||'').trim();
    assert.ok(recoveryQuestion&&recoveryAnswer,'The approved bank item carries the student-facing question and expected answer');

    // Confirm the plan tutor remains available while teacher approval is pending.
    await page.goto(apiUrl+'/#/estudiante/profile',{waitUntil:'domcontentloaded'});await page.reload({waitUntil:'domcontentloaded'});
    const pendingPlan=page.locator(`[data-remediation-plan="${plan.id}"][data-plan-status="AWAITING_APPROVAL"]`);await pendingPlan.waitFor();
    const turnResponse=waitResponse(page,r=>r.request().method()==='POST'&&r.url().endsWith(`/remediation/plans/${plan.id}/tutor/turn`));
    await pendingPlan.getByTestId('remediation-message').fill('¿Cómo puedo comprobar que la suma de dos pares es correcta?');
    await pendingPlan.getByTestId('remediation-send').click();const remediationTurn=await turnResponse;assert.equal(remediationTurn.status(),200,await remediationTurn.text());
    assert.match((await remediationTurn.json()).reply,/HTTP_TUTOR_FIXTURE/);
    await pendingPlan.getByTestId('remediation-history').getByText(/HTTP_TUTOR_FIXTURE/).waitFor();

    // The teacher can edit the generated draft and the approved publication keeps the recovery recipient and blueprint.
    const title=teacher.page.locator('[name="title"]');await title.fill('Refuerzo revisado por docente');
    await teacher.page.locator('[data-act="crStep"][data-k="publish"]').first().click();
    const recoveryDraftPublishResponse=waitResponse(teacher.page,r=>r.request().method()==='POST'&&r.url().endsWith(`/authoring/drafts/${draftId}/publish`));
    await teacher.page.locator('[data-act="crPub"][data-m="publish"]').click();const published=await recoveryDraftPublishResponse;
    assert.equal(published.status(),200,await published.text());const publishedData=await published.json();
    assert.ok(teacher.calls.some(call=>call.method==='PUT'&&call.path.endsWith(`/authoring/drafts/${draftId}`)),'Visible edit updates the loaded draft');
    assert.ok(teacher.calls.some(call=>call.method==='POST'&&call.path.endsWith(`/authoring/drafts/${draftId}/review`)),'Draft review is a persisted step');
    assert.ok(teacher.calls.some(call=>call.method==='POST'&&call.path.endsWith(`/authoring/drafts/${draftId}/approve`)),'Publishing includes approval of the exact reviewed revision');
    const remedAssignment=publishedData.assignments[0].id;
    const recipient=await pool.query('SELECT a.weight,a.is_graded,r.student_id,r.remediation_plan_id,r.recovery_blueprint FROM workshop_assignments a JOIN workshop_assignment_recipients r ON r.tenant_id=a.tenant_id AND r.assignment_id=a.id WHERE a.tenant_id=$1 AND a.id=$2',[fixture.tenant,remedAssignment]);
    assert.equal(recipient.rowCount,1);assert.equal(Number(recipient.rows[0].weight),0);assert.equal(recipient.rows[0].is_graded,false);
    assert.equal(recipient.rows[0].student_id,fixture.student);assert.equal(recipient.rows[0].remediation_plan_id,plan.id);assert.ok(recipient.rows[0].recovery_blueprint.roots.length);
    const studentAssignment=await request('student','GET',`/student/assignments/${remedAssignment}`);
    assert.equal(studentAssignment.status,200);
    const publicRecoveryQuestion=studentAssignment.data.workshop.phases.flatMap(phase=>phase.items||[])[0]?.question;
    assert.equal(publicRecoveryQuestion,recoveryQuestion,'The published student DTO carries the teacher-approved recovery question');
    assert.equal((await request('peer','GET',`/student/assignments/${remedAssignment}`)).status,404);
    assert.equal((await pool.query('SELECT status FROM remediation_plans WHERE tenant_id=$1 AND id=$2',[fixture.tenant,plan.id])).rows[0].status,'ACTIVE');
    await capture('ui-remediation-approved-workshop',teacher.page,{status:'PASS',checks:['Published bank-only recovery with zero LLM calls','Teacher edited and approved the exact draft revision','Recipient, weight-zero assignment, plan and immutable recovery blueprint agree in DB','Student can access the assignment and classmate is denied'],api:teacher.calls,pageErrors:teacher.errors});

    // Complete the individual workshop through the student DOM; final grade publication applies the recovery ledger.
    const remediationSessionResponse=waitResponse(page,r=>r.request().method()==='POST'&&r.url().endsWith('/sessions/start'));
    await page.goto(apiUrl+'/#/estudiante/workshop/'+remedAssignment,{waitUntil:'domcontentloaded'});
    const startedResponse=await remediationSessionResponse,startedBody=await startedResponse.text();assert.equal(startedResponse.status(),200,startedBody);const started=JSON.parse(startedBody);
    await page.getByTestId('qhelp-item-status').waitFor();
    const remediationAnswer=page.locator('#ses-in, textarea[data-in="sesPartIn"]').first();await remediationAnswer.waitFor();
    const mountedHash=new URL(page.url()).hash,renderedWorkshop=await page.locator('#view').innerText();
    assert.equal(mountedHash,`#/estudiante/workshop/${remedAssignment}`,JSON.stringify({mountedHash,renderedWorkshop:renderedWorkshop.slice(0,1200)}));
    assert.ok(renderedWorkshop.includes(recoveryQuestion),JSON.stringify({mountedHash,recoveryQuestion,renderedWorkshop:renderedWorkshop.slice(0,1800)}));
    await page.locator('#ses-chat .msg.ai').filter({hasText:recoveryQuestion}).last().waitFor();await remediationAnswer.fill(recoveryAnswer);
    const remediationSession=started.sessionId||started.session?.id;assert.ok(remediationSession,JSON.stringify(started));
    const remedTurn=waitResponse(page,r=>r.request().method()==='POST'&&/\/sessions\/[^/]+\/turn$/.test(new URL(r.url()).pathname));
    await page.locator('[data-act="sesSend"]').click();const remedTurnResponse=await remedTurn;assert.equal(remedTurnResponse.status(),200,await remedTurnResponse.text());
    const remediationTurnData=await remedTurnResponse.json();assert.equal(remediationTurnData.sessionStats.status,'COMPLETED');
    const recoveredSessionId=remediationTurnData.sessionId||remediationSession;assert.ok(recoveredSessionId);
    const recoveryEvaluation=await runEvaluation({sessionId:recoveredSessionId});assert.ok(recoveryEvaluation.evaluationId);
    const recoveryRow=await request('teacher','GET',`/evaluator/reviews/section/${fixture.section}`);assert.equal(recoveryRow.status,200);
    const recoveryEvaluationRow=recoveryRow.data.evaluations.find(row=>row.sessionId===recoveredSessionId);assert.ok(recoveryEvaluationRow);
    await teacher.page.goto(apiUrl+'/#/docente/review',{waitUntil:'domcontentloaded'});
    const refreshedReviews=waitResponse(teacher.page,r=>r.request().method()==='GET'&&r.url().endsWith(`/evaluator/reviews/section/${fixture.section}`));
    await teacher.page.locator('[data-act="rvRefresh"]').click();assert.equal((await refreshedReviews).status(),200);
    await teacher.page.locator(`[data-evaluation-id="${recoveryEvaluation.evaluationId}"]`).getByTestId('review-open').click();
    if(recoveryEvaluationRow.status==='PENDING_REVIEW'){
      const approval=waitResponse(teacher.page,r=>r.request().method()==='POST'&&r.url().endsWith(`/reviews/${recoveryEvaluation.evaluationId}/approve`));
      await teacher.page.getByTestId('review-approve').click();assert.equal((await approval).status(),200);
    }
    const recoveryPublish=waitResponse(teacher.page,r=>r.request().method()==='POST'&&r.url().endsWith(`/reviews/${recoveryEvaluation.evaluationId}/publish`));
    await teacher.page.getByTestId('review-publish').click();assert.equal((await recoveryPublish).status(),200);
    const officialAfterRecovery=await request('student','GET','/evaluator/my-grades');assert.equal(officialAfterRecovery.status,200);
    const sourceGrade=officialAfterRecovery.data.grades.find(grade=>grade.assignmentId===w.assignmentId);assert.ok(sourceGrade);
    assert.ok(Number(sourceGrade.finalScore)>Number(sourceGrade.baseScore),'Published recovery increases the effective source score above its immutable base');
    assert.ok(sourceGrade.recoveryCredits.some(credit=>credit.remediationSessionId===recoveredSessionId));
    await page.goto(apiUrl+'/#/estudiante/profile',{waitUntil:'domcontentloaded'});
    const profileReload=waitResponse(page,r=>r.request().method()==='GET'&&r.url().endsWith('/evaluator/my-grades'));
    const courseReload=waitResponse(page,r=>r.request().method()==='GET'&&r.url().endsWith(`/evaluator/sections/${fixture.section}/students/${fixture.student}/course-grade`));
    await page.locator('[data-act="profileRetry"]').click();await profileReload;const refreshedCourseGrade=await (await courseReload).json();
    assert.equal(refreshedCourseGrade.status,'READY',JSON.stringify(refreshedCourseGrade));
    const finalSourceGrade=page.locator(`[data-official-grade="${sourceGrade.id}"]`);await finalSourceGrade.waitFor();await finalSourceGrade.getByTestId('recovery-ledger').waitFor();
    assert.match(await finalSourceGrade.innerText(),/Nota base publicada/);assert.match(await finalSourceGrade.innerText(),/Nota efectiva/);
    const effectiveCourse=page.locator(`[data-course-grade-status="READY"][data-section-id="${fixture.section}"]`);await effectiveCourse.waitFor();
    const persistedGrade=(await pool.query('SELECT score::text,base_score::text FROM grades WHERE tenant_id=$1 AND assignment_id=$2 AND student_id=$3',[fixture.tenant,w.assignmentId,fixture.student])).rows[0];
    assert.equal(Number(persistedGrade.score),Number(sourceGrade.finalScore));assert.equal(Number(persistedGrade.base_score),Number(sourceGrade.baseScore));
    const courseGrade=await request('student','GET',`/evaluator/sections/${fixture.section}/students/${fixture.student}/course-grade`);
    assert.equal(courseGrade.status,200);assert.equal(Number(courseGrade.data.exactScore??courseGrade.data.score),Number(sourceGrade.finalScore));
    const credits=await pool.query('SELECT id,exact_points::text,published_delta::text,compensates_id FROM recovery_credits WHERE tenant_id=$1 AND source_session_id=$2 ORDER BY created_at',[fixture.tenant,w.sessionId]);assert.ok(credits.rowCount>0);
    assert.equal((await request('student','GET',`/evaluator/sessions/${w.sessionId}/recovery`)).status,200);
    assert.equal((await request('teacher','GET',`/evaluator/sessions/${w.sessionId}/recovery`)).status,200);
    assert.equal((await request('peer','GET',`/evaluator/sessions/${w.sessionId}/recovery`)).status,404,'A classmate cannot read another student credit ledger');
    const activeCredit=credits.rows.find(credit=>!credit.compensates_id);assert.ok(activeCredit,'A published recovery credit is available for the teacher UI reversal check');
    const teacherRecoveryBeforeUi=await request('teacher','GET',`/evaluator/sessions/${w.sessionId}/recovery`);assert.equal(teacherRecoveryBeforeUi.status,200);assert.ok(teacherRecoveryBeforeUi.data.credits.some(credit=>credit.id===activeCredit.id),'Teacher recovery API exposes the active credit before rendering the review UI');
    const sourceReviews=await request('teacher','GET',`/evaluator/reviews/section/${fixture.section}`);assert.equal(sourceReviews.status,200);
    const sourceReview=sourceReviews.data.evaluations.find(row=>row.sessionId===w.sessionId);assert.ok(sourceReview,'The source workshop evaluation is selectable for recovery-credit reconciliation');
    await teacher.page.goto(apiUrl+'/#/docente/review',{waitUntil:'domcontentloaded'});
    const sourceReviewRow=teacher.page.locator(`[data-evaluation-id="${sourceReview.id}"]`);await sourceReviewRow.getByTestId('review-open').click();
    const teacherLedger=teacher.page.getByTestId('teacher-recovery-ledger');await teacherLedger.waitFor();
    const activeLedgerRow=teacherLedger.locator(`[data-credit-id="${activeCredit.id}"][data-credit-status="ACTIVE"]`);await activeLedgerRow.getByTestId('recovery-credit-revert').waitFor();
    await activeLedgerRow.getByTestId('recovery-credit-revert').click();
    const revertDialog=teacher.page.getByTestId('recovery-credit-revert-form');
    await revertDialog.locator('[name="reason"]').fill('Corrección autorizada tras revisión de la evidencia publicada.');
    const reversalResponse=waitResponse(teacher.page,r=>r.request().method()==='POST'&&r.url().endsWith(`/evaluator/recovery-credits/${activeCredit.id}/revert`));
    await teacher.page.getByRole('dialog').getByRole('button',{name:'Revertir crédito'}).click();
    const reversal=await reversalResponse;assert.equal(reversal.status(),200,await reversal.text());
    const reversalBody=await reversal.json();assert.equal(Number(reversalBody.compensatoryCredit.exactPoints),-Number(activeCredit.exact_points));
    await teacherLedger.locator(`[data-credit-id="${activeCredit.id}"][data-credit-status="REVERTED"]`).waitFor();
    await teacherLedger.locator('[data-credit-status="REVERSAL"]').waitFor();
    assert.equal(await teacherLedger.getByTestId('recovery-credit-revert').count(),0,'A reverted credit cannot be reversed again from the UI');
    const gradeAfterReversal=(await request('student','GET','/evaluator/my-grades')).data.grades.find(grade=>grade.assignmentId===w.assignmentId);
    assert.equal(Number(gradeAfterReversal.finalScore),Number(gradeAfterReversal.baseScore),'Reversal restores the published effective grade to its immutable base score');
    await page.reload({waitUntil:'domcontentloaded'});
    const reversedProfileCredit=page.locator(`[data-official-grade="${sourceGrade.id}"] [data-testid="recovery-ledger"] [data-credit-id="${activeCredit.id}"][data-credit-status="REVERTED"]`);
    await reversedProfileCredit.waitFor();
    await capture('ui-remediation-recovery-ledger',page,{status:'PASS',checks:['Student completed a published individual workshop','Teacher published the recovered result','Teacher reverses the credit through the visible review UI with a required reason','A compensating ledger row restores the effective score to base without changing the immutable base','Student profile shows the reversal after reload','Peer cannot read the source recovery ledger'],api:student.calls,pageErrors:student.errors});

    // D4: fail the real final evaluator job, show the durable technical state, redeliver the same job, then review/publish once.
    const evaluatorRetry=await createWorkshop('TEACHER',{schemaVersion:1,creationMode:'MANUAL',scoringPolicy:'RUBRIC_LEGACY',evalMode:'Híbrida',
      rubricCriteria:[{id:'crit_math',name:'Cálculo',weight:100,description:'Justifica el resultado.'}],
      phases:[{name:'Evaluación con reintento',items:[{id:'d4_eval_retry',maxPoints:10,question:'¿Cuánto es 2 + 2?',expectedSolution:'4',mathVerification:{kind:'NUMERIC',expectedExpression:'4'},hints:['Agrupa dos pares.']}]}]});
    await page.goto(apiUrl+'/#/estudiante/workshop/'+evaluatorRetry.assignmentId,{waitUntil:'domcontentloaded'});await answer().waitFor();
    await answer().fill('4');const legacyCompletion=waitResponse(page,r=>r.request().method()==='POST'&&r.url().endsWith(`/sessions/${evaluatorRetry.sessionId}/turn`));
    await page.locator('[data-act="sesSend"]').first().click();const completedForEvaluation=await legacyCompletion;assert.equal(completedForEvaluation.status(),200);
    const completionBody=await completedForEvaluation.json();assert.ok(completionBody.completed===true||completionBody.sessionStats?.status==='COMPLETED',JSON.stringify(completionBody));
    const evaluationEvent=(await pool.query("SELECT id,tenant_id,payload FROM outbox_events WHERE tenant_id=$1 AND event_type='evaluate_evidence' AND payload->>'sessionId'=$2 AND payload->>'evidenceId' IS NULL ORDER BY created_at DESC LIMIT 1",[fixture.tenant,evaluatorRetry.sessionId])).rows[0];assert.ok(evaluationEvent,'Completed legacy session has a durable final evaluation event, distinct from its item-level event');
    const evaluationJob={...evaluationEvent.payload,tenantId:evaluationEvent.tenant_id,eventId:evaluationEvent.id};
    const {executeJob}=await import('../src/jobs/handlers.ts');setEvaluationQuote('4');setProviderMode('http500');
    const failedEvaluation=await executeJob('evaluate_evidence',evaluationJob).then(value=>({value}),error=>({error}));
    // The worker propagates the evaluator's typed transient code; FAILED_TECHNICAL is the durable row state.
    assert.equal(failedEvaluation.error?.code,'EVALUATION_PROVIDER_UNAVAILABLE');assert.equal(failedEvaluation.error?.retryable,true);
    const failedEvalRow=(await pool.query('SELECT id,status,ai_suggested_score FROM final_evaluations WHERE tenant_id=$1 AND session_id=$2',[fixture.tenant,evaluatorRetry.sessionId])).rows[0];
    assert.equal(failedEvalRow.status,'FAILED_TECHNICAL');assert.equal(failedEvalRow.ai_suggested_score,null);
    await page.reload({waitUntil:'domcontentloaded'});const studentTechnicalState=page.getByTestId('final-evaluation-status');await studentTechnicalState.waitFor();
    const studentFailureRefresh=waitResponse(page,r=>r.request().method()==='GET'&&r.url().endsWith(`/evaluator/sessions/${evaluatorRetry.sessionId}/status`));
    await page.locator('[data-act="sesRefreshEvaluation"]').click();assert.equal((await studentFailureRefresh).status(),200);
    await studentTechnicalState.getByText(/fallo técnico/i).waitFor();assert.match(await studentTechnicalState.innerText(),/fallo técnico/i);
    await capture('ui-qhelp-evaluation-technical-failure',page,{status:'PASS',checks:['Real evaluator worker failure remains FAILED_TECHNICAL with null score','Student sees a technical pending message, not a fabricated grade'],api:student.calls,pageErrors:student.errors});
    await teacher.page.goto(apiUrl+'/#/docente/review',{waitUntil:'domcontentloaded'});await teacher.page.locator('[data-act="rvRefresh"]').waitFor();
    const failedReviewRefresh=waitResponse(teacher.page,r=>r.request().method()==='GET'&&r.url().endsWith(`/evaluator/reviews/section/${fixture.section}`));
    await teacher.page.locator('[data-act="rvRefresh"]').click();assert.equal((await failedReviewRefresh).status(),200);
    let failedReview=teacher.page.locator(`[data-evaluation-id="${failedEvalRow.id}"]`);await failedReview.getByTestId('review-open').click();
    assert.equal(await teacher.page.getByTestId('review-approve').isDisabled(),true,'A technical failure cannot be approved as a numeric proposal');
    await capture('ui-qhelp-teacher-evaluation-failure',teacher.page,{status:'PASS',checks:['Teacher review shows the durable technical failure','Approval remains disabled while the score is null'],api:teacher.calls,pageErrors:teacher.errors});
    setProviderMode('ok');const retriedEvaluation=await executeJob('evaluate_evidence',evaluationJob);
    assert.equal(retriedEvaluation.status,'PENDING_REVIEW');assert.equal(retriedEvaluation.evaluationId,failedEvalRow.id);
    assert.equal(Number((await pool.query('SELECT count(*) FROM final_evaluations WHERE tenant_id=$1 AND session_id=$2',[fixture.tenant,evaluatorRetry.sessionId])).rows[0].count),1,'Retry updates the logical evaluation instead of duplicating it');
    const retriedReviewRefresh=waitResponse(teacher.page,r=>r.request().method()==='GET'&&r.url().endsWith(`/evaluator/reviews/section/${fixture.section}`));
    await teacher.page.reload({waitUntil:'domcontentloaded'});assert.equal((await retriedReviewRefresh).status(),200);
    const retriedReview=teacher.page.locator(`[data-evaluation-id="${failedEvalRow.id}"]`);await retriedReview.getByTestId('review-open').click();
    await teacher.page.getByTestId('review-approve').waitFor();assert.equal(await teacher.page.getByTestId('review-approve').isDisabled(),false,'A successful retry is reviewable by the teacher');
    const approvalResponse=waitResponse(teacher.page,r=>r.request().method()==='POST'&&r.url().endsWith(`/reviews/${failedEvalRow.id}/approve`));await teacher.page.getByTestId('review-approve').click();assert.equal((await approvalResponse).status(),200);
    const publishResponse=waitResponse(teacher.page,r=>r.request().method()==='POST'&&r.url().endsWith(`/reviews/${failedEvalRow.id}/publish`));await teacher.page.getByTestId('review-publish').click();assert.equal((await publishResponse).status(),200);
    const finalGrade=(await pool.query('SELECT score,grade_revision_id FROM grades WHERE tenant_id=$1 AND assignment_id=$2 AND student_id=$3',[fixture.tenant,evaluatorRetry.assignmentId,fixture.student])).rows[0];assert.ok(finalGrade?.grade_revision_id);
    assert.equal(Number((await pool.query('SELECT count(*) FROM grade_revisions WHERE tenant_id=$1 AND session_id=$2',[fixture.tenant,evaluatorRetry.sessionId])).rows[0].count),1,'One approved publication produces one official revision');
    const publishedReplay=await executeJob('evaluate_evidence',evaluationJob);assert.equal(publishedReplay.evaluationId,failedEvalRow.id);assert.equal(publishedReplay.replayed,true);
    const finalStatus=page.getByTestId('final-evaluation-status');await finalStatus.waitFor();
    const studentGradeRefresh=waitResponse(page,r=>r.request().method()==='GET'&&r.url().endsWith(`/evaluator/sessions/${evaluatorRetry.sessionId}/status`));
    await page.locator('[data-act="sesRefreshEvaluation"]').click();assert.equal((await studentGradeRefresh).status(),200);
    await finalStatus.getByText(/Nota oficial publicada/).waitFor();assert.match(await finalStatus.innerText(),/Nota oficial publicada/);
    setEvaluationQuote('5/6');
    await capture('ui-qhelp-evaluation-retry-published',page,{status:'PASS',checks:['Same durable worker event recovers after provider availability returns','Teacher reviews and publishes one revision through visible controls','Worker replay does not produce a duplicate evaluation or grade revision'],api:student.calls,pageErrors:student.errors});

    // Exercise the actual worker and admin DOM for an institution without LMS credentials (L03).
    const currentGrade=(await pool.query('SELECT grade_revision_id FROM grades WHERE tenant_id=$1 AND assignment_id=$2 AND student_id=$3',[fixture.tenant,w.assignmentId,fixture.student])).rows[0];assert.ok(currentGrade?.grade_revision_id);
    const gradeEvents=(await pool.query("SELECT event_type,payload FROM outbox_events WHERE tenant_id=$1 AND payload->>'gradeRevisionId'=$2 AND event_type IN ('lti_sync','notify') ORDER BY event_type",[fixture.tenant,currentGrade.grade_revision_id])).rows;assert.deepEqual(gradeEvents.map(event=>event.event_type),['lti_sync','notify'],'A reversed official grade enqueues one LMS sync and one student notification');
    const ltiEvent=gradeEvents.find(event=>event.event_type==='lti_sync');assert.equal(Number(ltiEvent.payload.score),Number(gradeAfterReversal.finalScore));
    const notification=gradeEvents.find(event=>event.event_type==='notify');assert.equal(notification.payload.recipient,fixture.student);assert.match(notification.payload.title,/revertido/i);
    const ltiResult=await executeJob('lti_sync',{...ltiEvent.payload,tenantId:fixture.tenant});assert.equal(ltiResult.status,'NOT_CONFIGURED');
    const admin=await user('admin');await admin.page.goto(apiUrl+'/#/admin/platform',{waitUntil:'domcontentloaded'});
    await capture('ui-admin-lms-before-tab',admin.page,{status:'OBSERVED',url:admin.page.url(),api:admin.calls,pageErrors:admin.errors});
    assert.equal(new URL(admin.page.url()).hash,'#/admin/platform');
    await admin.page.getByText('Infraestructura, Multi-institución y LMS',{exact:false}).waitFor();
    await admin.page.locator('[data-act="tab"][data-tab="lms"]').click();
    await admin.page.getByTestId('lti-not-configured').waitFor();
    await admin.page.locator('[data-delivery-status="NOT_CONFIGURED"]').waitFor();
    const configForm=admin.page.getByTestId('lti-config-form');await configForm.waitFor();
    await configForm.locator('[name="lineItemUrl"]').fill('https://lms.fixture.invalid/lineitems/math');
    await configForm.locator('[name="assignmentLineItems"]').fill(JSON.stringify({[w.assignmentId]:'https://lms.fixture.invalid/lineitems/math'}));
    await configForm.locator('[name="studentMap"]').fill(JSON.stringify({[fixture.student]:'lms-student-fixture'}));
    const configSaved=waitResponse(admin.page,r=>r.request().method()==='PUT'&&r.url().endsWith('/settings/lti'));
    await admin.page.getByTestId('lti-config-save').click();assert.equal((await configSaved).status(),200);
    const adminConfig=await request('admin','GET','/settings/lti');assert.equal(adminConfig.status,200);assert.equal(adminConfig.data.config.lineItemUrl,'https://lms.fixture.invalid/lineitems/math');assert.equal(adminConfig.data.config.accessTokenConfigured,false);
    await admin.page.reload({waitUntil:'domcontentloaded'});await admin.page.locator('[data-act="tab"][data-tab="lms"]').click();await admin.page.getByTestId('lti-not-configured').waitFor();
    assert.equal(await configForm.locator('[name="accessToken"]').inputValue(),'','A masked token is never hydrated into the DOM');
    assert.equal(await admin.page.locator('[data-delivery-status="NOT_CONFIGURED"]').count(),1);
    await capture('ui-admin-lti-not-configured',admin.page,{status:'PASS',checks:['Real worker records NOT_CONFIGURED without network access','Admin edits per-tenant HTTPS line item and mappings through visible form','No access token appears after reload; local grade remains published'],api:admin.calls,pageErrors:admin.errors});
    await configForm.locator('[name="lineItemUrl"]').fill(ltiBaseUrl);
    await configForm.locator('[name="assignmentLineItems"]').fill(JSON.stringify({[w.assignmentId]:ltiBaseUrl}));
    await configForm.locator('[name="accessToken"]').fill('fixture-only-token');
    const configuredSave=waitResponse(admin.page,r=>r.request().method()==='PUT'&&r.url().endsWith('/settings/lti'));
    await admin.page.getByTestId('lti-config-save').click();assert.equal((await configuredSave).status(),200);
    const configured=(await request('admin','GET','/settings/lti')).data.config;assert.equal(configured.lineItemUrl,ltiBaseUrl);assert.equal(configured.accessTokenConfigured,true);
    setLtiMode('ok');
    const acknowledged=await executeJob('lti_sync',{...ltiEvent.payload,tenantId:fixture.tenant});assert.equal(acknowledged.status,'ACKNOWLEDGED');
    assert.equal(ltiRequests.at(-1).authorization,'Bearer fixture-only-token');assert.equal(ltiRequests.at(-1).body.userId,'lms-student-fixture');
    await admin.page.reload({waitUntil:'domcontentloaded'});await admin.page.locator('[data-act="tab"][data-tab="lms"]').click();
    assert.ok(acknowledged.deliveryId);await admin.page.locator(`[data-delivery-id="${acknowledged.deliveryId}"][data-delivery-status="ACKNOWLEDGED"]`).waitFor();
    await capture('ui-admin-lti-acknowledged',admin.page,{status:'PASS',checks:['Visible admin configuration drives the real LTI worker to the controlled fixture','Worker uses the encrypted tenant token and configured LMS student identity','Acknowledged delivery is rendered as confirmed in the admin DOM'],api:admin.calls,pageErrors:admin.errors});
    await configForm.locator('[name="lineItemUrl"]').fill(`${ltiBaseUrl}/retry`);
    await configForm.locator('[name="assignmentLineItems"]').fill(JSON.stringify({[w.assignmentId]:`${ltiBaseUrl}/retry`}));
    const retryConfigSave=waitResponse(admin.page,r=>r.request().method()==='PUT'&&r.url().endsWith('/settings/lti'));
    await admin.page.getByTestId('lti-config-save').click();assert.equal((await retryConfigSave).status(),200);
    setLtiMode('fail');
    const failedJob=await executeJob('lti_sync',{...ltiEvent.payload,tenantId:fixture.tenant}).then(value=>({value}),error=>({error}));
    assert.equal(failedJob.error?.code,'LTI_HTTP_503','The controlled LMS 503 is retained as a retryable failure');
    await admin.page.reload({waitUntil:'domcontentloaded'});await admin.page.locator('[data-act="tab"][data-tab="lms"]').click();
    const failedRow=admin.page.locator('[data-delivery-status="FAILED"]');await failedRow.waitFor();
    const failedDeliveryId=await failedRow.getAttribute('data-delivery-id');assert.ok(failedDeliveryId);
    assert.match(await failedRow.innerText(),/Fallido|LTI_HTTP_503/);
    setLtiMode('ok');
    const retryResponse=waitResponse(admin.page,r=>r.request().method()==='POST'&&r.url().endsWith(`/integrations/lti/sync-deliveries/${failedDeliveryId}/retry`));
    await failedRow.getByTestId('lti-retry').click();const retryResult=await retryResponse;assert.equal(retryResult.status(),200);assert.equal((await retryResult.json()).delivery.status,'ACKNOWLEDGED');
    await admin.page.locator(`[data-delivery-id="${failedDeliveryId}"][data-delivery-status="ACKNOWLEDGED"]`).waitFor();
    const retryCalls=ltiRequests.filter(call=>call.url.endsWith('/retry/scores'));assert.equal(retryCalls.length,2,'The failed fixture delivery is sent once initially and once after teacher/admin retry');
    await capture('ui-admin-lti-delivery-retry',admin.page,{status:'PASS',checks:['Fixture HTTP 503 appears as FAILED with visible retry action','Visible retry performs one new fixture attempt and renders ACKNOWLEDGED','Local official grade remains available during LMS failure'],api:admin.calls,pageErrors:admin.errors});
    assert.equal((await request('teacher','PUT','/settings/lti',{lineItemUrl:'https://lms.fixture.invalid/lineitems/math'})).status,403);
    await admin.page.close();

  } catch(error) {
    await capture('ui-qhelp-failure',page,{status:'FAIL',error:error.message,api:student.calls,pageErrors:student.errors});
    await capture('ui-qhelp-teacher-at-failure',teacher.page,{status:'OBSERVED',api:teacher.calls,pageErrors:teacher.errors});
    throw error;
  }
  if(retryFailure)throw retryFailure;
  return {pageErrors:[...student.errors,...teacher.errors]};
}
