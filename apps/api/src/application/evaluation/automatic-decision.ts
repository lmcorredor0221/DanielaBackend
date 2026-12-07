import { requireQuestionHelpPolicy } from '@plataforma/domain';

/** Pure decision over already verified results. It never calls an LLM or changes a grade. */
export function decideAutomaticQuestionPublication(input:{evalMode:string;policySnapshot:any;complete:boolean;
  results:Array<{status:string;verification?:{status?:string;confidence?:number;componentScoring?:unknown}}>;
  minConfidence?:number;initiatedById:string;executionSource:'HTTP'|'WORKER'}) {
  const policy=requireQuestionHelpPolicy(input.policySnapshot);
  const reasons:string[]=[];
  if(input.evalMode!=='Automática') reasons.push('MODE_REQUIRES_TEACHER');
  if(!policy.allowAutomaticEvaluation) reasons.push('AUTOMATIC_EVALUATION_DISABLED');
  if(!input.complete||input.results.length===0) reasons.push('ITEMS_PENDING_REVIEW');
  const minimum=Math.max(policy.minConfidence,input.minConfidence??policy.minConfidence);
  if(!Number.isFinite(minimum)||minimum<0||minimum>100) reasons.push('INVALID_CONFIDENCE_THRESHOLD');
  const verified=input.results.length>0&&input.results.every(item=>{
    const verification=item.verification;
    return Boolean(verification&&(item.status==='CORRECT'&&verification.status==='CORRECT'
      ||item.status==='INCORRECT_EXHAUSTED'&&verification.status==='INCORRECT'
      ||item.status==='CLOSED_ASSESSED'&&Boolean(verification.componentScoring))
      &&typeof verification.confidence==='number'&&Number.isFinite(verification.confidence)
      &&verification.confidence>=0&&verification.confidence<=100);
  });
  if(!verified) reasons.push('RESULT_VERIFICATION_REQUIRED');
  else if(input.results.some(item=>item.verification!.confidence!<minimum)) reasons.push('LOW_CONFIDENCE');
  const eligible=reasons.length===0;
  if(eligible&&!policy.allowAutomaticPublication) reasons.push('AUTOMATIC_PUBLICATION_DISABLED');
  return {eligible,publish:eligible&&policy.allowAutomaticPublication,decisionSource:'INSTITUTIONAL_POLICY' as const,
    policyId:input.policySnapshot.id as string,policyRevision:input.policySnapshot.revision as number,
    minConfidence:minimum,reasons,initiatedById:input.initiatedById,executionSource:input.executionSource};
}
