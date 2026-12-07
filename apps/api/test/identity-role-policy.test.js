import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveImportedRole, resolveJitRole } from '../dist/security/identity-role-policy.js';

test('ID04-T01: JIT e importación sólo asignan roles seguros y conservan el rol local', async t => {
  await t.test('roles explícitos, mapping y defaults permiten estudiante/docente', () => {
    assert.deepEqual(resolveImportedRole({ explicitRole: 'teacher' }), { valid: true, role: 'docente', source: 'explicit' });
    assert.deepEqual(resolveImportedRole({ ssoGroups: 'faculty', groupRoleMappings: { Faculty: 'docente' } }), { valid: true, role: 'docente', source: 'group' });
    assert.deepEqual(resolveImportedRole({}), { valid: true, role: 'estudiante', source: 'default' });
  });

  await t.test('CSV role, group mapping, default and JIT reject admin without downgrade', () => {
    for (const input of [
      { explicitRole: 'admin' },
      { explicitRole: 'administrator', ssoGroups: 'faculty', groupRoleMappings: { faculty: 'docente' } },
      { groupRoleMappings: { adminGroup: 'admin' } },
      { defaultRole: 'admin' }
    ]) assert.deepEqual(resolveImportedRole(input), { valid: false, code: 'ROLE_ADMIN_ASSIGNMENT_FORBIDDEN' });
    assert.deepEqual(resolveJitRole('admin'), { valid: false, code: 'ROLE_ADMIN_ASSIGNMENT_FORBIDDEN' });
    assert.deepEqual(resolveJitRole('docente'), { valid: true, role: 'docente', source: 'default' });
  });

  await t.test('existing role prevails unless an explicit conflicting assignment is reported', () => {
    assert.deepEqual(resolveImportedRole({ defaultRole: 'estudiante', existingRole: 'admin' }), { valid: true, role: 'admin', source: 'existing' });
    assert.deepEqual(resolveImportedRole({ explicitRole: 'docente', existingRole: 'estudiante' }), { valid: false, code: 'ROLE_CONFLICT' });
    assert.deepEqual(resolveImportedRole({ ssoGroups: 'faculty', groupRoleMappings: { faculty: 'docente' }, existingRole: 'estudiante' }), { valid: false, code: 'ROLE_CONFLICT' });
    assert.deepEqual(resolveImportedRole({ explicitRole: 'docente', existingRole: 'docente' }), { valid: true, role: 'docente', source: 'existing' });
  });

  await t.test('contradictory and unknown role sources fail closed', () => {
    assert.deepEqual(resolveImportedRole({ explicitRole: 'docente', ssoGroups: 'students', groupRoleMappings: { students: 'estudiante' } }), { valid: false, code: 'ROLE_CONFLICT' });
    assert.deepEqual(resolveImportedRole({ defaultRole: 'superuser' }), { valid: false, code: 'ROLE_POLICY_INVALID' });
  });
});
