/** Execute the persisted review → exact approval → publication contract in the authenticated UI session. */
export async function publishApprovedDraft(page, { title, subjectId, config, targetSectionIds, evalMode = 'Híbrida', dueDate = Date.now() + 7 * 86400000, weight = 100, isGraded = true }) {
  return page.evaluate(async input => {
    const post = (url, body) => window.App.api.post(url, body);
    const created = await post('/api/v1/authoring/drafts', {
      title: input.title,
      subjectId: input.subjectId,
      config: input.config,
      publication: {
        targetSectionIds: input.targetSectionIds,
        evalMode: input.evalMode,
        dueDate: input.dueDate,
        weight: input.weight,
        isGraded: input.isGraded
      }
    });
    const draftId = created.draftId || created.draft?.id;
    if (!created.success || !draftId || !created.draft?.revision) throw new Error('No se pudo guardar el borrador de autoría.');

    const review = await post(`/api/v1/authoring/drafts/${draftId}/review`, {
      expectedRevision: created.draft.revision
    });
    if (!review.success || review.draft?.status !== 'IN_REVIEW' || !review.draft.contentHash) {
      throw new Error('La revisión no congeló una versión con hash verificable.');
    }

    const approval = await post(`/api/v1/authoring/drafts/${draftId}/approve`, {
      expectedRevision: review.draft.revision,
      contentHash: review.draft.contentHash
    });
    if (!approval.success || approval.draft?.status !== 'APPROVED' || approval.draft.approval?.contentHash !== review.draft.contentHash) {
      throw new Error('La aprobación no corresponde exactamente al contenido revisado.');
    }

    const published = await post(`/api/v1/authoring/drafts/${draftId}/publish`, {
      expectedRevision: approval.draft.revision
    });
    return { ...published, approvalVerified: true, reviewedContentHash: review.draft.contentHash };
  }, { title, subjectId, config, targetSectionIds, evalMode, dueDate, weight, isGraded });
}
