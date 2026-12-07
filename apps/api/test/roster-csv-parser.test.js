import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRosterCsv, RosterCsvParseError } from '../src/application/roster-csv-parser.ts';

test('IM01a-T01 CSV elimina BOM, normaliza encabezados conocidos y soporta CRLF', () => {
  const [row] = parseRosterCsv('\uFEFFemail,name,subjectCode,sectionId\r\na@ejemplo.test,Ana,ALG,sec-1\r\n');
  assert.deepEqual(row, { email: 'a@ejemplo.test', name: 'Ana', subjectCode: 'ALG', sectionId: 'sec-1' });
});

test('IM01a-T01 CSV acepta sólo delimitadores seleccionados explícitamente', () => {
  const [semicolon] = parseRosterCsv('email;name;subjectCode\na@ejemplo.test;José;CAL', { delimiter: ';' });
  const [tab] = parseRosterCsv('email\tname\tsectionId\na@ejemplo.test\tZoë\tsec-2', { delimiter: '\t' });
  assert.equal(semicolon.name, 'José');
  assert.equal(semicolon.subjectCode, 'CAL');
  assert.equal(tab.name, 'Zoë');
  assert.equal(tab.sectionId, 'sec-2');
  assert.throws(() => parseRosterCsv('email;name\na@ejemplo.test;Ana'), RosterCsvParseError);
});

test('IM01a-T01 CSV soporta comillas escapadas, multiline y no evalúa valores tipo fórmula', () => {
  const [row] = parseRosterCsv('email,name,role\na@ejemplo.test,"Ana ""Luz""\nGómez",estudiante\n=1+1,Sin evaluar,estudiante');
  assert.equal(row.name, 'Ana "Luz"\nGómez');
  const formulaRow = parseRosterCsv('email,name\n=1+1,Texto')[0];
  assert.equal(formulaRow.email, '=1+1');
});

test('IM01a-T01 CSV valida encabezados duplicados, no permitidos y anchos de fila', () => {
  assert.throws(() => parseRosterCsv('email,Email\na@ejemplo.test,b@ejemplo.test'), error =>
    error instanceof RosterCsvParseError && error.row === 1 && error.column === 2);
  assert.throws(() => parseRosterCsv('email,oid\na@ejemplo.test,abc'), error =>
    error instanceof RosterCsvParseError && error.row === 1 && error.column === 2);
  assert.throws(() => parseRosterCsv('email,name\na@ejemplo.test,Ana,extra'), error =>
    error instanceof RosterCsvParseError && error.row === 2);
  assert.throws(() => parseRosterCsv('email,ssoGroups\na@ejemplo.test,teachers'), RosterCsvParseError);
  const [legacy] = parseRosterCsv('email,sectionCode,ssoGroups\na@ejemplo.test,SEC-1,faculty', { allowLegacyHeaders: true });
  assert.equal(legacy.sectionCode, 'SEC-1');
  assert.equal(legacy.ssoGroups, 'faculty');
});

test('IM01a-T01 CSV informa fila/columna para comillas malformadas y delimitador inválido', () => {
  assert.throws(() => parseRosterCsv('email,name\na@ejemplo.test,"Ana'), error =>
    error instanceof RosterCsvParseError && error.row === 2 && error.column > 1);
  assert.throws(() => parseRosterCsv('email,name', { delimiter: '|' }), RosterCsvParseError);
});

test('IM01a-T01 CSV impone límites duros de bytes, filas, columnas y celdas', () => {
  assert.throws(() => parseRosterCsv('x'.repeat(5 * 1024 * 1024 + 1)), /5 MiB/);
  const rows = ['email,name', ...Array.from({ length: 5_001 }, (_, index) => `u${index}@ejemplo.test,Ana`) ].join('\n');
  assert.throws(() => parseRosterCsv(rows), /5\.000 filas/);
  assert.throws(() => parseRosterCsv(`${Array.from({ length: 33 }, () => 'x').join(',')}\n`), /32 columnas/);
  assert.throws(() => parseRosterCsv(`email,name\na@ejemplo.test,${'x'.repeat(65 * 1024)}`), /64 KiB/);
});
