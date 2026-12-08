export async function seedAuthoringPageContext(page, { sectionId, subjectId, competencyId, subjectName = 'Asignatura de autoría E2E', objective = 'Analizar un reto del curso con sus evidencias.' }) {
  await page.waitForFunction(() => typeof window.App?.loadTeacherTutorContext === 'function');
  await page.evaluate(() => window.App.loadTeacherTutorContext());
  await page.evaluate(({ sectionId, subjectId, competencyId, subjectName, objective }) => {
    const state = window.App.S();
    const teacherId = state.session?.userId || state.me?.docente;
    if (!teacherId) throw new Error('La sesión docente debe estar lista antes de preparar el contexto E2E.');
    state.me = state.me || {};
    state.me.docente = teacherId;
    state.ctx = state.ctx || {};
    const upsert = (key, row) => {
      state[key] = Array.isArray(state[key]) ? state[key] : [];
      state[key] = state[key].filter(existing => existing.id !== row.id);
      state[key].push(row);
    };
    upsert('subjects', { id: subjectId, name: subjectName, gradeLevel: 'Semestre 2' });
    upsert('sections', { id: sectionId, subjectId, teacherId, group: 'G1', days: 'Lun', start: '08:00', end: '10:00', room: 'E2E' });
    upsert('competencies', { id: competencyId, subjectId, name: 'Competencia de prueba', description: objective });
    state.learningObjectives = Array.isArray(state.learningObjectives) ? state.learningObjectives : [];
    state.concepts = Array.isArray(state.concepts) ? state.concepts : [];
    state.achievementCriteria = Array.isArray(state.achievementCriteria) ? state.achievementCriteria : [];
    if (typeof window.App.creatorContext?.switchSection !== 'function') throw new Error('El creador debe inicializar el workspace usando su ciclo de contexto.');
    window.App.creatorContext.switchSection(sectionId);
    const creator = window.App.S().creator;
    creator.cfg = creator.cfg || {};
    creator.cfg.objective = objective;
    window.App.refresh();
  }, { sectionId, subjectId, competencyId, subjectName, objective });
}
