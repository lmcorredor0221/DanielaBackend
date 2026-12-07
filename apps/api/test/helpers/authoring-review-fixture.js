import { PublishWorkshopUseCase } from '../../dist/application/publish-workshop.js';
import { withTenant } from '../../dist/db/tenant-context.js';
import { pedagogicalWelcomeSourceHash, pedagogicalWelcomeFacts, pedagogicalWelcomeText } from '@plataforma/domain';

// A teacher-authored fixture welcome: use the same validated public rules and
// persist through the draft API. No production validation or LLM is bypassed.
export async function welcomeFixtureContent(pool, actor, draft) {
  const id=draft.id,revision=draft.revision;
  const validated = await withTenant(pool, actor.tenantId, client => new PublishWorkshopUseCase(pool).validateForReview(client, {
    tenantId: actor.tenantId, teacherId: actor.userId, userRole: actor.role,
    draftId: id, expectedRevision: revision, workshopId: id, title: draft.title,
    subjectId: draft.subjectId, config: draft.config, ...draft.publication
  }));
  const config = validated.config;
  const policy = config.assessmentPolicySnapshot?.policy || null;
  const opening = 'Vamos a explorar las ideas de este taller paso a paso.';
  const facts = pedagogicalWelcomeFacts(draft.title, config, policy);
  config.pedagogicalWelcome = {schemaVersion: 1, sourceHash: pedagogicalWelcomeSourceHash(draft.title, config, policy),
    opening, text: pedagogicalWelcomeText(opening, facts), publicRules: facts.publicRules,
    generatedAt: Date.now(), provider: 'teacher', model: 'manual', editedByTeacher: true};
  return {subjectId:draft.subjectId,title:draft.title,config,publication:draft.publication,expectedRevision:revision};
}
export async function reviewFixture(service,pool,actor,id,revision,withReviewProvider) {
  const draft=await service.get(actor,id);
  if(draft.revision!==revision)throw new Error('Stale fixture revision');
  const saved=await service.update(actor,id,await welcomeFixtureContent(pool,actor,draft));
  const runReview=()=>service.review(actor,id,saved.revision);
  return withReviewProvider?withReviewProvider(runReview):runReview();
}
