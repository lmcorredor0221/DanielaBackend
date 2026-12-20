import type {DiagnosableWorkshopItem,RemediationDiagnosisResult} from '@plataforma/domain';
import type {masteryRows,Settings} from './mastery.js';

type Row=ReturnType<typeof masteryRows>[number];

// A criterion can have several questions in this workshop. Anchor one verification
// to its most recent assisted success, never to a different workshop or a rubric component.
export function autonomySource(row:Row){
  const latest=row.evidence.at(-1);
  if(row.state!=='Verificar autonomía'||!latest)return;
  return [...row.evidence].reverse().find(f=>f.assignmentId===latest.assignmentId&&
    f.criterion===row.id&&f.category>0&&f.category<4);
}

export function publicationDiagnosis(diagnosis:RemediationDiagnosisResult,rows:Row[],items:DiagnosableWorkshopItem[],
  assignment:string,settings:Settings,revision:number){
  const criteria=rows.filter(r=>r.axis==='criteria'&&items.some(i=>{
    const keys=i.curriculum?.curriculumCriterionIds;
    return keys?.length===1&&keys[0]===r.id;
  }));
  for(const row of criteria){
    const source=autonomySource(row);
    if(!source||source.assignmentId!==assignment)continue;
    const item=items.find(i=>i.itemId===source.itemId);
    const keys=item?.curriculum?.curriculumCriterionIds;
    if(item?.status!=='CORRECT'||keys?.length!==1||keys[0]!==row.id)continue;
    const index=diagnosis.achievedItems.findIndex(g=>g.sourceItemId===item.itemId&&
      g.diagnosis==='ACHIEVED_ASSISTED'&&!g.componentId&&g.evidenceId);
    if(index<0)continue;
    const [entry]=diagnosis.achievedItems.splice(index,1);
    diagnosis.confirmedGaps.push({...entry,criterionIds:[row.id],gapType:'AUTONOMY',
      reason:`Autonomía por verificar. ${row.counts[0]} de ${row.ok} aciertos sin ayuda, por debajo del ${settings.autonomy} % requerido. Apoyo en ${row.assisted} talleres.`});
    if(diagnosis.planStatus==='COMPLETED')diagnosis.planStatus='ACTIVE';
  }
  // Freeze the decision as published. Future attempts and policy changes affect the live map only.
  return {revision,autonomy:settings.autonomy,criteria:criteria.map(({id,state,reason,action,counts,points,evidence})=>
    ({id,state,reason,action,counts,points,evidence}))};
}
export type PublishedDiagnosis=ReturnType<typeof publicationDiagnosis>;
