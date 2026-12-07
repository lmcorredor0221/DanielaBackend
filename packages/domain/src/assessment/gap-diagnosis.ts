import type {
  AchievementDiagnosis,
  CurriculumMapping,
  ItemProgressStatus,
  RemediationGap
} from '@plataforma/contracts';

export interface DiagnosableWorkshopItem {
  itemId: string;
  status: ItemProgressStatus;
  highestDeliveredLevel: 0 | 1 | 2 | 3;
  cycleIndex: 0 | 1 | 2 | 3;
  evidenceId?: string | null;
  maxPoints?: number;
  points?: number | null;
  componentScoring?:{components:Array<{componentId?:string;label?:string;criterionId?:string;requirementIds?:string[];weightBps:number;achievementBps:number;helpFactorBps:number}>}|null;
  curriculum: CurriculumMapping;
  reason?: string;
}

export interface RemediationDiagnosisResult {
  planStatus: 'WAITING_REVIEW' | 'ACTIVE' | 'COMPLETED';
  confirmedGaps: RemediationGap[];
  pendingItems: RemediationGap[];
  achievedItems: RemediationGap[];
}

export function diagnoseItemOutcome(item: {
  status: ItemProgressStatus;
  highestDeliveredLevel: number;
  points?:number|null;
  componentScoring?:DiagnosableWorkshopItem['componentScoring'];
}): AchievementDiagnosis {
  if (item.status === 'CORRECT') {
    return item.highestDeliveredLevel === 0 ? 'ACHIEVED_INDEPENDENT' : 'ACHIEVED_ASSISTED';
  }
  if (item.status === 'INCORRECT_EXHAUSTED') {
    return 'NOT_ACHIEVED';
  }
  if(item.status==='CLOSED_ASSESSED'){
    const achievement=item.componentScoring?.components?.length
      ?item.componentScoring.components.reduce((sum,c)=>sum+c.weightBps*c.achievementBps,0)/10000
      :Number(item.points||0)>0?10000:0;
    if(achievement<=0)return 'NOT_ACHIEVED';
    return item.highestDeliveredLevel===0?'ACHIEVED_INDEPENDENT':'ACHIEVED_ASSISTED';
  }
  return 'UNRESOLVED';
}

/**
 * Deriva brechas confirmadas por ítem/competencia/objetivo/concepto.
 * - El aprendizaje asistido (ACHIEVED_ASSISTED) NUNCA se clasifica como error conceptual (NOT_ACHIEVED).
 * - Solo entra como brecha de autonomía si su factor cae por debajo de targetAutonomyFactorBps.
 * - Los ítems pendientes (UNRESOLVED / REVIEW_REQUIRED) se separan en pendingItems y mantienen el plan en WAITING_REVIEW.
 */
export function deriveRemediationDiagnosis(params: {
  items: DiagnosableWorkshopItem[];
  helpFactorsBps?: [number, number, number, number];
  helpPenaltyBasis?: 'HIGHEST_LEVEL' | 'DELIVERED_COUNT';
  targetAutonomyFactorBps?: number;
}): RemediationDiagnosisResult {
  const factors = params.helpFactorsBps || [10000, 8000, 6000, 4000];
  const thresholdBps = params.targetAutonomyFactorBps ?? 0;

  const confirmedGaps: RemediationGap[] = [];
  const pendingItems: RemediationGap[] = [];
  const achievedItems: RemediationGap[] = [];

  for (const item of params.items) {
    if(item.status==='CLOSED_ASSESSED'&&item.componentScoring?.components?.length){
      for(const component of item.componentScoring.components){
        const base={sourceItemId:item.itemId,competencyIds:[...(item.curriculum?.competencyIds||[])],
          learningObjectiveIds:[...(item.curriculum?.learningObjectiveIds||[])],conceptIds:[...(item.curriculum?.conceptIds||[])],
          criterionIds:component.criterionId?[component.criterionId]:[...(item.curriculum?.criterionIds||[])],
          ...(component.componentId?{componentId:component.componentId}:{}),
          ...(component.requirementIds?{requirementIds:[...component.requirementIds]}:{}),
          achievementBps:component.achievementBps,weightBps:component.weightBps,evidenceId:item.evidenceId??null};
        if(component.achievementBps<10000){
          confirmedGaps.push({...base,diagnosis:'NOT_ACHIEVED',
            gapType:component.achievementBps>0?'PARTIAL':'NOT_DEMONSTRATED',
            reason:'COMPONENT_'+(component.achievementBps>0?'PARTIAL':'NOT_DEMONSTRATED')+' ('+component.achievementBps+'/10000 bps)'});
          continue;
        }
        const factorBps=component.helpFactorBps;
        const componentDiagnosis:AchievementDiagnosis=factorBps<10000?'ACHIEVED_ASSISTED':'ACHIEVED_INDEPENDENT';
        if(componentDiagnosis==='ACHIEVED_ASSISTED'&&thresholdBps>0&&factorBps<thresholdBps){
          confirmedGaps.push({...base,diagnosis:componentDiagnosis,gapType:'AUTONOMY',
            reason:'AUTONOMY_BELOW_THRESHOLD ('+factorBps+' < '+thresholdBps+' bps)'});
        }else{
          achievedItems.push({...base,diagnosis:componentDiagnosis,reason:componentDiagnosis==='ACHIEVED_ASSISTED'
            ?'Logro del componente alcanzado con ayuda; sin brecha conceptual al cierre.'
            :'Logro del componente alcanzado sin ayuda.'});
        }
      }
      continue;
    }
    const diagnosis = diagnoseItemOutcome(item);
    const entry: RemediationGap = {
      sourceItemId: item.itemId,
      competencyIds: [...(item.curriculum?.competencyIds || [])],
      learningObjectiveIds: [...(item.curriculum?.learningObjectiveIds || [])],
      conceptIds: [...(item.curriculum?.conceptIds || [])],
      criterionIds: [...(item.curriculum?.criterionIds || [])],
      diagnosis,
      evidenceId: item.evidenceId ?? null,
      reason: item.reason || defaultDiagnosisReason(diagnosis, item.highestDeliveredLevel)
    };

    if (diagnosis === 'UNRESOLVED') {
      pendingItems.push(entry);
    } else if (diagnosis === 'NOT_ACHIEVED') {
      confirmedGaps.push(entry);
    } else if (diagnosis === 'ACHIEVED_ASSISTED') {
      const factorBps = factors[params.helpPenaltyBasis === 'DELIVERED_COUNT' ? item.cycleIndex : item.highestDeliveredLevel] ?? 0;
      if (thresholdBps > 0 && factorBps < thresholdBps) {
        confirmedGaps.push({
          ...entry,
          reason: item.reason || `AUTONOMY_BELOW_THRESHOLD (${factorBps} < ${thresholdBps} bps)`
        });
      } else {
        achievedItems.push(entry);
      }
    } else {
      achievedItems.push(entry);
    }
  }

  const planStatus: 'WAITING_REVIEW' | 'ACTIVE' | 'COMPLETED' =
    pendingItems.length > 0
      ? 'WAITING_REVIEW'
      : confirmedGaps.length > 0
        ? 'ACTIVE'
        : 'COMPLETED';

  return {
    planStatus,
    confirmedGaps,
    pendingItems,
    achievedItems
  };
}

function defaultDiagnosisReason(diagnosis: AchievementDiagnosis, highestLevel: number): string {
  switch (diagnosis) {
    case 'ACHIEVED_INDEPENDENT':
      return 'Logro autónomo sin ayudas entregadas.';
    case 'ACHIEVED_ASSISTED':
      return `Logro asistido con nivel de ayuda ${highestLevel}; sin error conceptual al cierre.`;
    case 'NOT_ACHIEVED':
      return 'Brecha conceptual confirmada tras agotar los tres ciclos de ayuda.';
    case 'UNRESOLVED':
      return 'Pendiente de confirmación o revisión docente.';
  }
}

export interface CompetencyMasteryUpdate {
  competencyId: string;
  level: 0 | 1 | 2 | 3;
  score: number;
  independenceMode: 'INDEPENDENT' | 'ASSISTED';
  status: 'CONFIRMED_TEACHER';
}

export interface DerivedMasteryResult {
  updates: CompetencyMasteryUpdate[];
  pendingUnmappedCompetencyIds: string[];
}

/**
 * Deriva actualizaciones de maestría por competencia a partir de resultados publicados confirmados.
 * Prohibido fabricar niveles individuales a partir de una nota manual global sin mapeo confirmado cuando hay múltiples competencias.
 */
export function deriveCompetencyMasteryFromPublished(params: {
  scoringPolicy: 'QUESTION_HELP_V1' | 'RUBRIC_LEGACY' | string;
  items?: DiagnosableWorkshopItem[];
  workshopCompetencyIds?: string[];
  manualGlobalLevel?: number | null;
  manualGlobalScore?: number | null;
  confirmedCompetencyMapping?: Record<
    string,
    { level: 0 | 1 | 2 | 3; score: number; independenceMode?: 'INDEPENDENT' | 'ASSISTED' }
  >;
}): DerivedMasteryResult {
  const updates: CompetencyMasteryUpdate[] = [];
  const pendingSet = new Set<string>();

  if (params.confirmedCompetencyMapping && Object.keys(params.confirmedCompetencyMapping).length > 0) {
    for (const [competencyId, mapped] of Object.entries(params.confirmedCompetencyMapping)) {
      updates.push({
        competencyId,
        level: mapped.level,
        score: mapped.score,
        independenceMode: mapped.independenceMode || 'INDEPENDENT',
        status: 'CONFIRMED_TEACHER'
      });
    }
    for (const cid of params.workshopCompetencyIds || []) {
      if (!params.confirmedCompetencyMapping[cid]) {
        pendingSet.add(cid);
      }
    }
    return { updates, pendingUnmappedCompetencyIds: [...pendingSet] };
  }

  if (params.scoringPolicy === 'QUESTION_HELP_V1' && Array.isArray(params.items) && params.items.length > 0) {
    const byComp = new Map<string, DiagnosableWorkshopItem[]>();
    for (const item of params.items) {
      for (const cid of item.curriculum?.competencyIds || []) {
        const list = byComp.get(cid) || [];
        list.push(item);
        byComp.set(cid, list);
      }
    }

    for (const [competencyId, compItems] of byComp.entries()) {
      if (compItems.some((it) => diagnoseItemOutcome(it) === 'UNRESOLVED')) {
        pendingSet.add(competencyId);
        continue;
      }

      let levelSum = 0;
      let scoreSum = 0;
      let allIndependent = true;

      for (const it of compItems) {
        if (it.status === 'INCORRECT_EXHAUSTED') {
          levelSum += 0;
          scoreSum += 0;
          allIndependent = false;
        } else if (it.status === 'CORRECT') {
          if (it.highestDeliveredLevel === 0) {
            levelSum += 3;
            scoreSum += 5;
          } else if (it.highestDeliveredLevel === 1) {
            levelSum += 2;
            scoreSum += 4;
            allIndependent = false;
          } else {
            levelSum += 1;
            scoreSum += 3;
            allIndependent = false;
          }
        } else if(it.status==='CLOSED_ASSESSED'){
          const achievement=it.componentScoring?.components?.length
            ?it.componentScoring.components.reduce((sum,c)=>sum+c.weightBps*c.achievementBps,0)/10000
            :it.maxPoints?Math.max(0,Math.min(10000,Math.round(Number(it.points||0)/it.maxPoints*10000))):0;
          levelSum+=Math.round(achievement/10000*3);scoreSum+=achievement/10000*5;
          if((it.componentScoring?.components||[]).some(component=>component.achievementBps>0&&component.helpFactorBps<10000))allIndependent=false;
        }
      }

      const avgLevel = Math.max(0, Math.min(3, Math.round(levelSum / compItems.length))) as 0 | 1 | 2 | 3;
      const avgScore = Number((scoreSum / compItems.length).toFixed(2));
      updates.push({
        competencyId,
        level: avgLevel,
        score: avgScore,
        independenceMode: allIndependent && avgLevel > 0 ? 'INDEPENDENT' : 'ASSISTED',
        status: 'CONFIRMED_TEACHER'
      });
    }

    return { updates, pendingUnmappedCompetencyIds: [...pendingSet] };
  }

  // Modo legado o nota manual global sin desglose por ítem
  const compIds = params.workshopCompetencyIds || [];
  if (compIds.length === 1 && params.manualGlobalLevel != null && params.manualGlobalScore != null) {
    const lvl = Math.max(0, Math.min(3, Math.round(params.manualGlobalLevel))) as 0 | 1 | 2 | 3;
    updates.push({
      competencyId: compIds[0],
      level: lvl,
      score: Number(params.manualGlobalScore),
      independenceMode: 'INDEPENDENT',
      status: 'CONFIRMED_TEACHER'
    });
    return { updates, pendingUnmappedCompetencyIds: [] };
  }

  // Si hay múltiples competencias y solo existe una nota global sin mapeo confirmado, no fabricar niveles
  for (const cid of compIds) {
    pendingSet.add(cid);
  }
  return { updates: [], pendingUnmappedCompetencyIds: [...pendingSet] };
}
