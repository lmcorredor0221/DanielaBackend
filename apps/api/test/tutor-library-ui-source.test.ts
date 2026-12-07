import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync('mockup/js/views/docente/pedagogy.js', 'utf8');
const studentProfile = readFileSync('mockup/js/views/estudiante/profile.js', 'utf8');
const insightRoutes = readFileSync('apps/api/src/routes/insight.routes.ts', 'utf8');

test('La ruta de biblioteca no fuerza una recarga en cada render', () => {
  const route = source.match(/App\.reg\('docente','tutors',[\s\S]*?render:renderTutorWorkspace\}\);/);
  assert.ok(route, 'la ruta docente/tutors debe estar registrada');
  assert.match(route[0], /mount\(param\)\{loadTutorLibrary\(\);if\(param\)\{loadTutorConfig\(false,param\)/);
  assert.doesNotMatch(route[0], /loadTutorLibrary\(true\)/);
});

test('La biblioteca reutiliza estados loading/success/error y solo refresca con una carga explícita', () => {
  assert.match(source, /if\(!force&&tutorLibrarySubjectId===subjectId&&\['loading','success','error'\]\.includes\(cache\.status\)\)return;/);
  assert.match(source, /App\.act\('pedTutorLibraryReload',\(\)=>loadTutorLibrary\(true\)\)/);
});

test('La política expone preparación y prevalencia con unidades legibles, separadas de las notas',()=>{
  assert.match(source,/Comprensión mínima para preparar el taller \(%\)/);
  assert.match(source,/Comprobaciones independientes requeridas/);
  assert.match(source,/Estudiantes mínimos con esta brecha/);
  assert.match(source,/Prevalencia mínima en estudiantes evaluables \(%\)/);
  assert.match(source,/readinessThresholdBps:Math\.round\(Number\(d\.readinessThresholdPercent\)\*100\)/);
});

test('El perfil del estudiante muestra el avance formativo y permite acompañar brechas confirmadas con revisión pendiente',()=>{
  assert.match(insightRoutes,/subject_tutor_learning_states[\s\S]*?a\.student_id=\$2/);
  assert.match(studentProfile,/data-testid="reinforcement-learning-progress"/);
  assert.match(studentProfile,/plan\.status==='WAITING_REVIEW'&&Array\.isArray\(plan\.gaps\)&&plan\.gaps\.length>0/);
  assert.match(studentProfile,/result\.learningState/);
});
