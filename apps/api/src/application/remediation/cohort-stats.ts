import type pg from 'pg';

export function meetsReinforcementThreshold(learners:number, denominator:number,
  policy:{cohortMinLearners?:number;cohortMinPrevalenceBps?:number}={}) {
  const prevalenceBps=denominator?Math.round(learners*10000/denominator):0;
  return learners>=Math.max(2,Number(policy.cohortMinLearners)||2)
    && prevalenceBps>=Math.max(500,Number(policy.cohortMinPrevalenceBps)||2000);
}

/** Recompute derived cohort counters after publication; never derives them from enrollment alone. */
export async function refreshReinforcementCohortsInTransaction(client: pg.PoolClient, tenantId: string, sectionId: string | null) {
  if (!sectionId) return;
  const cohorts = (await client.query(`SELECT rc.id,rc.subject_id,rc.section_id,rc.config_snapshot,cs.offering_id,cs.scope_resolution
    FROM subject_tutor_reinforcement_cohorts rc
    JOIN class_sections cs ON cs.tenant_id=rc.tenant_id AND cs.id=rc.section_id AND cs.subject_id=rc.subject_id
    WHERE rc.tenant_id=$1 AND rc.section_id=$2 FOR UPDATE OF rc`, [tenantId, sectionId])).rows;
  for (const cohort of cohorts) {
    if (cohort.scope_resolution === 'UNRESOLVED') continue;
    const scopeKey = cohort.offering_id ? `OFFER:${cohort.offering_id}` : 'NULL:LEGACY_TEMPLATE';
    const config = typeof cohort.config_snapshot === 'string' ? JSON.parse(cohort.config_snapshot) : cohort.config_snapshot || {};
    const objectiveId = String(config.objectiveId || '');
    if (!objectiveId) continue;
    const denominator = Number((await client.query(`SELECT count(DISTINCT s.student_id)::int AS n
      FROM learning_sessions s
      JOIN final_evaluations fe ON fe.tenant_id=s.tenant_id AND fe.session_id=s.id AND fe.status='PUBLISHED'
      JOIN workshop_assignments wa ON wa.tenant_id=s.tenant_id AND wa.id=s.assignment_id AND wa.section_id=$2
      JOIN workshops w ON w.tenant_id=wa.tenant_id AND w.id=wa.workshop_id AND w.offering_scope_key=$4
      JOIN workshop_item_results wr ON wr.tenant_id=s.tenant_id AND wr.session_id=s.id
        AND wr.status IN ('CORRECT','INCORRECT_EXHAUSTED','CLOSED_ASSESSED','REVIEW_REQUIRED')
      JOIN workshop_version_items wi ON wi.tenant_id=wr.tenant_id AND wi.workshop_id=wr.workshop_id
        AND wi.version_number=wr.version_number AND wi.item_id=wr.item_id
      WHERE s.tenant_id=$1 AND (
        wi.config->'curriculum'->'learningObjectiveIds' ? $3
        OR wi.config->'curriculum'->'competencyIds' ? $3
      )`, [tenantId, sectionId, objectiveId, scopeKey])).rows[0]?.n || 0);
    const policyRow = (await client.query(`SELECT config FROM subject_tutor_reinforcement_policies
      WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3`, [tenantId, cohort.subject_id, scopeKey])).rows[0];
    const policy = typeof policyRow?.config === 'string' ? JSON.parse(policyRow.config) : policyRow?.config || {};
    const learners = Number((await client.query(`SELECT count(DISTINCT a.student_id)::int AS n
      FROM subject_tutor_assignment_gap_links g
      JOIN subject_tutor_assignments a ON a.tenant_id=g.tenant_id AND a.id=g.assignment_id
      JOIN remediation_plans rp ON rp.tenant_id=g.tenant_id AND rp.id=g.source_plan_id AND rp.student_id=a.student_id
      JOIN learning_sessions s ON s.tenant_id=rp.tenant_id AND s.id=rp.source_session_id AND s.student_id=rp.student_id
      JOIN workshop_assignments wa ON wa.tenant_id=s.tenant_id AND wa.id=s.assignment_id AND wa.section_id=$3
      JOIN class_sections cs ON cs.tenant_id=wa.tenant_id AND cs.id=wa.section_id AND cs.subject_id=$5
      JOIN final_evaluations fe ON fe.tenant_id=rp.tenant_id AND fe.session_id=rp.source_session_id AND fe.status='PUBLISHED'
      WHERE g.tenant_id=$1 AND g.cohort_id=$2 AND g.active=TRUE
        AND a.section_id=$3 AND a.offering_scope_key=$4 AND cs.offering_id IS NOT DISTINCT FROM $6
        AND a.status IN ('PENDING_REVIEW','ASSIGNED','IN_PROGRESS','PAUSED')
        AND rp.status IN ('ACTIVE','WAITING_REVIEW','AWAITING_APPROVAL')`,
      [tenantId, cohort.id, cohort.section_id, scopeKey, cohort.subject_id, cohort.offering_id || null])).rows[0]?.n || 0);
    const status = meetsReinforcementThreshold(learners,denominator,policy) ? 'ACTIVE' : 'OBSERVING';
    await client.query(`UPDATE subject_tutor_reinforcement_cohorts SET denominator_count=$3,learner_count=$4,status=$5,updated_at=$6
      WHERE tenant_id=$1 AND id=$2`, [tenantId, cohort.id, denominator, learners, status, Date.now()]);
  }
}
