import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read=path=>fs.readFileSync(new URL(path,import.meta.url),'utf8');

test('both preview and student turn consumers use the shared interactive timeout and preserve retry identity',()=>{
 const creator=read('../../../mockup/js/views/docente/creator.js');
 const student=read('../../../mockup/js/views/estudiante/session.js');
 assert.match(creator,/\/authoring\/previews\/\$\{encodeURIComponent\(prv\.previewId\)\}\/turn`,payload,\{timeoutProfile:'aiInteractive'\}\)/);
 assert.match(creator,/requestId:U\.uid\(intent==='REQUEST_HELP'\?'help':'turn'\)/);
 assert.match(creator,/crSbRecover/);
 assert.match(creator,/saveSbPendingOperation\(operation,c\)/);
 assert.match(student,/timeoutProfile:'aiInteractive'/);
 assert.match(student,/operation\.payload\s*=\s*payload/);
 assert.match(student,/sesRecoverTurn/);
 assert.match(student,/sessionStorage\.setItem\(operationKey,JSON\.stringify\(operation\)\)/);
 const turnStart=student.indexOf('async function sendQuestionIntent(');
 const recoveryStart=student.indexOf("App.act('sesRecoverTurn'");
 const structuredTurn=student.slice(turnStart,recoveryStart);
 const requestStart=structuredTurn.indexOf('const result=await App.api.post(');
 const failureStart=structuredTurn.indexOf('}catch(error)',requestStart);
 const successPath=structuredTurn.slice(requestStart,failureStart);
 assert.ok(successPath.indexOf('await refreshWorkshop(aid)')>=0&&successPath.indexOf('sessionStorage.removeItem(operationKey)')>successPath.indexOf('await refreshWorkshop(aid)'),
  'the receipt key remains available until the refreshed learner state is loaded');
});

