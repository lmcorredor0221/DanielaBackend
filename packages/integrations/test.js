import assert from 'node:assert';
import {
  LtiAdvantageService,
  ColombianSisAdapter
} from './dist/index.js';

console.log('[integrations:test] Verificando Slice 10: Integraciones (LTI 1.3 y SIS Colombia)...');

// 1. LTI 1.3 AGS Tests
const sampleGrade = {
  id: 'gr1',
  tenantId: 'inst1',
  assignmentId: 'asg1',
  studentId: 's1',
  sectionId: 'sec1',
  score: 4.5,
  scale: '0.0 - 5.0',
  isPublished: true,
  publishedAt: Date.now()
};

const agsPayload = LtiAdvantageService.buildAgsPayload(sampleGrade, 'moodle_user_9921');
assert.strictEqual(agsPayload.userId, 'moodle_user_9921');
assert.strictEqual(agsPayload.scoreGiven, 4.5);
assert.strictEqual(agsPayload.scoreMaximum, 5.0);
assert.strictEqual(agsPayload.gradingProgress, 'FullyGraded');

// 2. Colombian SIS Adapter Tests (Decreto 1290 de 2009)
assert.strictEqual(ColombianSisAdapter.getPerformanceLevel(4.8), 'SUPERIOR');
assert.strictEqual(ColombianSisAdapter.getPerformanceLevel(4.2), 'ALTO');
assert.strictEqual(ColombianSisAdapter.getPerformanceLevel(3.4), 'BÁSICO');
assert.strictEqual(ColombianSisAdapter.getPerformanceLevel(2.2), 'BAJO');

const rows = ColombianSisAdapter.mapGradesToSisRows([
  {
    ...sampleGrade,
    studentName: 'Laura Gómez',
    studentDoc: '1023456789',
    subjectCode: 'MAT101',
    groupName: 'A',
    period: '2026-1'
  }
]);

assert.strictEqual(rows.length, 1);
assert.strictEqual(rows[0].performanceLevel, 'ALTO');

const csv = ColombianSisAdapter.exportToCsv(rows);
assert.ok(csv.includes('Documento;Estudiante;Materia;Grupo;Nota;Desempeño;Periodo'));
assert.ok(csv.includes('1023456789;"Laura Gómez";MAT101;A;4,5;ALTO;2026-1'));

console.log('[integrations:test] Todas las validaciones de Slice 10 pasaron al 100%.');
