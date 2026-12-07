import { refreshPedagogicalReview } from '../../dist/application/authoring/review-quality.service.js';
import { withTenant } from '../../dist/db/tenant-context.js';

/**
 * Save a real, server-sealed review manifest while substituting only the model
 * response. Parity tests can exercise review persistence/publication without
 * pretending a simulated adapter is a live provider or relaxing preflight.
 */
export async function saveControlledPedagogicalReview(service, actor, draft) {
  const requests = [];
  const config = await refreshPedagogicalReview(actor, draft, async request => {
    requests.push({ taskType: request.taskType, stage: request.usageContext?.stage });
    return {
      status: 'COMPLETED',
      output: { reply: JSON.stringify({ status: 'PASS', issues: [] }) }
    };
  });
  if (!requests.length) throw new Error('La prueba debe ejercitar el revisor controlado.');
  // The review is sealed for the current content. Persist only that artifact
  // in the isolated test schema; a normal content update correctly invalidates
  // review receipts. No draft content or revision is mutated by this fixture.
  await withTenant(service.pool, actor.tenantId, async client => {
    const saved = await client.query(
      `UPDATE workshop_drafts SET config=$3::jsonb,updated_at=$4
       WHERE tenant_id=$1 AND id=$2 AND version=$5`,
      [actor.tenantId, draft.id, JSON.stringify(config), Date.now(), draft.revision]
    );
    if (saved.rowCount !== 1) throw new Error('El borrador cambió antes de guardar la revisión controlada.');
  });
  const saved = await service.get(actor, draft.id);
  const reviewed = await service.review(actor, draft.id, saved.revision);
  return { saved, reviewed, requests };
}
