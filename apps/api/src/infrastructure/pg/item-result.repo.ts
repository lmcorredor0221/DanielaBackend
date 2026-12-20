import type pg from 'pg';
import { permittedHelpCycleIntents } from '@plataforma/domain';
import { resolveResponsePolicy, type PublicWorkshopItemResultDto } from '@plataforma/contracts';
import { itemResponseFormat } from '../../application/workshop-item-assessment.js';

export type PublicItemResult=PublicWorkshopItemResultDto;
export function publicItemResult(row:any):PublicItemResult {
  const format=itemResponseFormat(row.config?.assessmentSpec,row.workshop_language);
  const rawComponentScore=row.verification?.componentScoring;
  const configuredComponents=row.config?.assessmentSpec?.version===4?row.config.assessmentSpec.componentScoring?.components||[]:[];
  const componentScoring=rawComponentScore?{provisional:Boolean(rawComponentScore.provisional),score:rawComponentScore.exactScore??rawComponentScore.score??null,
    components:(rawComponentScore.components||[]).map((component:any)=>({componentId:component.componentId,label:component.label,weightBps:component.weightBps,
      achievementBps:component.achievementBps,earnedPoints:component.earnedPoints,maxPoints:component.maxPoints,helpFactorBps:component.helpFactorBps,status:component.status,
      ...(configuredComponents.find((entry:any)=>entry.id===component.componentId)?{levels:configuredComponents.find((entry:any)=>entry.id===component.componentId).levels.map((level:any)=>({levelId:level.id,label:level.label,achievementBps:level.achievementBps}))}:{})}))}:undefined;
  const effectiveResponsePolicy=resolveResponsePolicy({responsePolicy:row.response_policy?.version===2?row.response_policy:undefined},row.config);
  return {itemId:row.item_id,status:row.status,...(effectiveResponsePolicy?{maxHelpDeliveries:effectiveResponsePolicy.maxHelpDeliveries??3,maxAttemptsPerItem:effectiveResponsePolicy.maxAttemptsPerItem??8}:{}),
    ...(Number.isFinite(Number(row.attempts_count))?{attemptsCount:Number(row.attempts_count)}:{}),...(row.closure_reason?{closureReason:String(row.closure_reason)}:{}),
    ...(format?{responseFormat:format}:{}),...(row.verification?.diagnosis?{diagnosis:row.verification.diagnosis}:{}),...(componentScoring?{componentScoring}:{}),cycleIndex:Number(row.cycle_index) as 0|1|2|3,
    highestDeliveredLevel:Number(row.highest_delivered_level) as 0|1|2|3,revision:Number(row.revision),
    maxPoints:Number(row.max_points),points:row.points===null?null:String(row.points).replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,'')};
}

export class PgItemResultRepository {
  static async initialize(client:pg.PoolClient,tenantId:string,sessionId:string,workshopId:string,versionNumber:number,now:number) {
    const inserted=await client.query(`INSERT INTO workshop_item_results(tenant_id,session_id,workshop_id,version_number,item_id,status,
      cycle_index,highest_delivered_level,revision,max_points,points,updated_at)
      SELECT tenant_id,$2,workshop_id,version_number,item_id,'AWAITING_INITIAL_RESPONSE',0,0,1,max_points,NULL,$5
      FROM workshop_version_items WHERE tenant_id=$1 AND workshop_id=$3 AND version_number=$4
      ON CONFLICT(tenant_id,session_id,item_id) DO NOTHING RETURNING item_id`,[tenantId,sessionId,workshopId,versionNumber,now]);
    if(!inserted.rowCount) throw Object.assign(new Error('La versión del taller no tiene ítems canónicos.'),{status:409,code:'ITEMS_NOT_INITIALIZED'});
  }
  static async list(client:pg.PoolClient,tenantId:string,sessionId:string) {
    const {rows}=await client.query(`SELECT r.*,i.phase_index,i.item_index,i.config,v.config->'responsePolicy' AS response_policy,
      COALESCE(v.config->>'language',v.config->>'lang') AS workshop_language,
      (SELECT COUNT(*)::int FROM workshop_item_responses wr WHERE wr.tenant_id=r.tenant_id AND wr.session_id=r.session_id AND wr.item_id=r.item_id) AS attempts_count,
      (SELECT wi.reason FROM workshop_interventions wi WHERE wi.tenant_id=r.tenant_id AND wi.session_id=r.session_id AND wi.item_id=r.item_id
        AND wi.source_revision=r.revision AND wi.status='OPEN' LIMIT 1) AS closure_reason
      FROM workshop_item_results r
      JOIN workshop_version_items i ON i.tenant_id=r.tenant_id AND i.workshop_id=r.workshop_id
        AND i.version_number=r.version_number AND i.item_id=r.item_id
      JOIN workshop_versions v ON v.tenant_id=r.tenant_id AND v.workshop_id=r.workshop_id AND v.version_number=r.version_number
      WHERE r.tenant_id=$1 AND r.session_id=$2 ORDER BY i.phase_index,i.item_index`,[tenantId,sessionId]);
    return rows;
  }
  static async publicState(client:pg.PoolClient,tenantId:string,session:any) {
    if(session.scoring_policy!=='QUESTION_HELP_V1') return {};
    const rows=await PgItemResultRepository.list(client,tenantId,session.id);
    const current=rows.find(row=>Number(row.phase_index)===Number(session.current_phase_index)&&Number(row.item_index)===Number(session.current_item_index));
    const currentItemResult=current?publicItemResult(current):null;
    const continuation=currentItemResult&&currentItemResult.maxAttemptsPerItem?{
      attempts:currentItemResult.attemptsCount??0,maxAttempts:currentItemResult.maxAttemptsPerItem,maxHelpDeliveries:currentItemResult.maxHelpDeliveries??3}:undefined;
    return {scoringPolicy:'QUESTION_HELP_V1',currentItemResult,itemResults:rows.map(publicItemResult),
      permittedIntents:session.status==='ACTIVE'&&currentItemResult?permittedHelpCycleIntents(currentItemResult,continuation)
        .filter(intent=>intent!=='REQUEST_HELP'||currentItemResult.cycleIndex<(currentItemResult.maxHelpDeliveries??3)):[],completed:session.status==='COMPLETED'};
  }
}
