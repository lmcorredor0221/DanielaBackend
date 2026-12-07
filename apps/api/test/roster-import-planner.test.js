import test from 'node:test';
import assert from 'node:assert/strict';
import { planRosterImport, RosterImportPlannerError } from '../dist/application/roster-import-planner.js';

const tenantId = 'tenant-a';
const offeringId = 'offering-a';
const subjectId = 'subject-a';
const periodId = 'period-a';

function section(id, groupName = 'Grupo A', overrides = {}) {
  return {
    id, tenantId, subjectId, groupName, periodId, schedule: { days: 'Lun', startTime: '08:00', endTime: '09:00', classroom: 'A1' },
    teacherId: null, capacity: 3, enrolledCount: 0, offeringId, scopeResolution: 'RESOLVED', ...overrides
  };
}

function user(id, email, role = 'estudiante', overrides = {}) {
  return { id, tenantId, email, name: 'Ana Pérez', role, provider: 'local', status: 'ACTIVE', createdAt: 1, ...overrides };
}

function enrollment(studentId, sectionId, overrides = {}) {
  return { id: `enr-${studentId}`, tenantId, studentId, subjectId, sectionId, status: 'ACTIVE', enrolledAt: 1,
    offeringId, scopeResolution: 'RESOLVED', ...overrides };
}

function row(rowNumber, overrides = {}) {
  return { rowNumber, email: `student-${rowNumber}@example.test`, name: 'Ana Pérez', role: 'estudiante', ...overrides };
}

function fixture(overrides = {}) {
  const offering = { id: offeringId, tenantId, subjectId, periodId, sourceOfferingId: null, status: 'PREPARING', revision: 7, createdBy: 'admin-a', createdAt: 1, updatedAt: 1 };
  const subject = { id: subjectId, tenantId, facultyId: 'faculty-a', code: 'CALC1', name: 'Cálculo I', credits: 4 };
  return {
    options: { tenantId, offeringId, expectedOfferingRevision: 7, defaultRole: 'estudiante', groupRoleMappings: {} },
    snapshot: { tenantId, offering, subject, sections: [section('section-a')], users: [], enrollments: [] },
    rows: [row(2)],
    ...overrides
  };
}

test('IM01b-T01-01: valida tenant, edición y revisión del snapshot', () => {
  const crossTenant = fixture({ snapshot: { ...fixture().snapshot, tenantId: 'tenant-b' } });
  assert.throws(() => planRosterImport(crossTenant), error => error instanceof RosterImportPlannerError && error.code === 'INVALID_SNAPSHOT');
  const stale = fixture();
  stale.snapshot.offering.revision++;
  assert.throws(() => planRosterImport(stale), error => error instanceof RosterImportPlannerError && error.code === 'OFFERING_REVISION_MISMATCH');
});

test('IM01b-T01-02: sectionId resuelve exactamente y sectionCode ambiguo queda en conflicto', () => {
  const input = fixture({ snapshot: { ...fixture().snapshot, sections: [section('section-a'), section('section-b')] }, rows: [
    row(2, { sectionId: 'section-b' }), row(3, { email: 'other@example.test', sectionCode: 'Grupo A' })
  ] });
  const [byId, ambiguous] = planRosterImport(input);
  assert.equal(byId.actions[1].sectionId, 'section-b');
  assert.equal(ambiguous.outcome, 'CONFLICT');
  assert.equal(ambiguous.conflicts[0].code, 'SECTION_AMBIGUOUS');
});

test('IM01b-T01-03: estudiante nuevo genera CREATE_USER y luego ENROLL_STUDENT', () => {
  const [plan] = planRosterImport(fixture({ rows: [row(2, { sectionId: 'section-a' })] }));
  assert.equal(plan.outcome, 'READY');
  assert.deepEqual(plan.actions.map(action => action.type), ['CREATE_USER', 'ENROLL_STUDENT']);
  assert.equal(plan.actions[1].expectedOfferingRevision, 7);
  const [pendingGroup] = planRosterImport(fixture({ rows: [row(2)] }));
  assert.deepEqual(pendingGroup.actions.map(action => action.type), ['CREATE_USER', 'ENROLL_STUDENT']);
  assert.equal(pendingGroup.actions[1].sectionId, null);
});

test('IM01b-T01-04: conserva rol existente y rechaza discrepancia, admin e inactividad', () => {
  const input = fixture({ snapshot: { ...fixture().snapshot, users: [
    user('teacher-a', 'teacher@example.test', 'docente'), user('inactive', 'inactive@example.test', 'estudiante', { status: 'INACTIVE' })
  ] }, rows: [
    row(2, { email: 'teacher@example.test', role: 'docente' }),
    row(3, { email: 'teacher@example.test', role: 'estudiante' }),
    row(4, { email: 'admin@example.test', role: 'admin' }),
    row(5, { email: 'inactive@example.test' })
  ] });
  const plans = planRosterImport(input);
  assert.equal(plans[0].outcome, 'NOOP');
  assert.equal(plans[1].conflicts[0].code, 'ROLE_CONFLICT');
  assert.equal(plans[2].conflicts[0].code, 'ADMIN_ROLE_FORBIDDEN');
  assert.equal(plans[3].conflicts[0].code, 'USER_INACTIVE');
});

test('IM01b-T01-05: asigna docente sólo cuando la sección no tiene responsable', () => {
  const input = fixture({ snapshot: { ...fixture().snapshot, sections: [section('section-a', 'Grupo A', { teacherId: 'teacher-current' })], users: [user('teacher-current', 'current@example.test', 'docente')] }, rows: [
    row(2, { email: 'replacement@example.test', role: 'docente', sectionId: 'section-a' })
  ] });
  const [plan] = planRosterImport(input);
  assert.equal(plan.outcome, 'CONFLICT');
  assert.equal(plan.conflicts[0].code, 'TEACHER_ALREADY_ASSIGNED');

  const assignable = fixture({ rows: [row(2, { email: 'new-teacher@example.test', role: 'docente', sectionId: 'section-a' })] });
  assert.deepEqual(planRosterImport(assignable)[0].actions.map(action => action.type), ['CREATE_USER', 'ASSIGN_TEACHER']);
});

test('IM01b-T01-06: duplicado exacto normalizado refiere a la primera fila como NOOP', () => {
  const input = fixture({ rows: [row(2, { email: 'same@example.test', sectionId: 'section-a' }), row(3, { email: ' SAME@example.test ', sectionId: 'section-a' })] });
  const plans = planRosterImport(input);
  assert.equal(plans[0].outcome, 'READY');
  assert.equal(plans[1].outcome, 'NOOP');
  assert.equal(plans[1].duplicateOfRow, 2);
});

test('IM01b-T01-07: matrícula existente queda NOOP estable y segunda sección del mismo offering entra en conflicto', () => {
  const snapshot = { ...fixture().snapshot, sections: [section('section-a'), section('section-b')], users: [user('existing', 'existing@example.test')], enrollments: [enrollment('existing', 'section-a')] };
  const same = fixture({ snapshot, rows: [row(2, { email: 'existing@example.test', sectionId: 'section-a' })] });
  const first = planRosterImport(same);
  const second = planRosterImport(same);
  assert.deepEqual(first, second);
  assert.equal(first[0].outcome, 'NOOP');
  const pendingSnapshot = { ...snapshot, enrollments: [enrollment('existing', null, { status: 'PENDING_GROUP' })] };
  assert.equal(planRosterImport(fixture({ snapshot: pendingSnapshot, rows: [row(2, { email: 'existing@example.test' })] }))[0].outcome, 'NOOP');
  const otherSection = planRosterImport(fixture({ snapshot, rows: [row(2, { email: 'existing@example.test', sectionId: 'section-b' })] }))[0];
  assert.equal(otherSection.conflicts[0].code, 'MULTIPLE_SECTIONS_PER_OFFERING');
});

test('IM01b-T01-08: proyecta cupos en orden sin mutar snapshot ni reservar asientos', () => {
  const snapshot = { ...fixture().snapshot, sections: [section('section-a', 'Grupo A', { capacity: 1 })] };
  const before = structuredClone(snapshot);
  const plans = planRosterImport(fixture({ snapshot, rows: [row(2, { email: 'first@example.test', sectionId: 'section-a' }), row(3, { email: 'second@example.test', sectionId: 'section-a' })] }));
  assert.equal(plans[0].outcome, 'READY');
  assert.equal(plans[1].conflicts[0].code, 'CAPACITY_EXCEEDED');
  assert.deepEqual(snapshot, before);
  const enrollmentOccupiesSeat = fixture({
    snapshot: { ...fixture().snapshot, sections: [section('section-a', 'Grupo A', { capacity: 1, enrolledCount: 0 })],
      users: [user('already', 'already@example.test')], enrollments: [enrollment('already', 'section-a')] },
    rows: [row(2, { email: 'next@example.test', sectionId: 'section-a' })]
  });
  assert.equal(planRosterImport(enrollmentOccupiesSeat)[0].conflicts[0].code, 'CAPACITY_EXCEEDED');
});

test('IM01b-T01-09: plan puro determinista, no altera entradas y detecta sección fuera del offering', () => {
  const input = fixture({ rows: [row(2, { sectionId: 'section-from-other-offering' })] });
  const frozen = Object.freeze({ ...input, options: Object.freeze({ ...input.options, groupRoleMappings: Object.freeze({ ...input.options.groupRoleMappings }) }), rows: Object.freeze(input.rows.map(item => Object.freeze({ ...item }))), snapshot: Object.freeze({
    ...input.snapshot, sections: Object.freeze(input.snapshot.sections.map(item => Object.freeze({ ...item }))), users: Object.freeze([]), enrollments: Object.freeze([])
  }) });
  const before = JSON.stringify(frozen);
  const first = planRosterImport(frozen);
  const second = planRosterImport(frozen);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(JSON.stringify(frozen), before);
  assert.equal(first[0].conflicts[0].code, 'SECTION_NOT_FOUND');
  const partialRows = planRosterImport(fixture({ rows: [row(2, { name: '' }), row(3, { email: 'valid@example.test', name: 'Valid Name' })] }));
  assert.equal(partialRows[0].conflicts[0].code, 'INVALID_ROW');
  assert.equal(partialRows[1].outcome, 'READY');
});
