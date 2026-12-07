import assert from 'node:assert';
import { PiiRedactor } from '../dist/index.js';

console.log('[ai-gateway:test] Ejecutando pruebas exhaustivas de PiiRedactor v2...');

// 1. Expresión matemática con números grandes no debe ser redactada
{
  const mathInput = 'Calculamos 1234567 + 1 = 1234568 en la expresión';
  const res = PiiRedactor.redact(mathInput);
  assert.strictEqual(res.hasRedactions, false, 'No debe redactar números en expresiones matemáticas sin etiqueta');
  assert.strictEqual(res.redactedText, mathInput);
  assert.strictEqual(res.redactionCount, 0);
}

// 2. Documento explícitamente etiquetado debe ser redactado
{
  const labeledInput = 'Mi cédula es CC 1023456789 y mi número TI: 987654321';
  const res = PiiRedactor.redact(labeledInput);
  assert.strictEqual(res.hasRedactions, true);
  assert.strictEqual(res.redactionCount, 2);
  assert.ok(!res.redactedText.includes('1023456789'));
  assert.ok(!res.redactedText.includes('987654321'));
  assert.ok(res.redactedText.includes('[ID_PROTEGIDO_'));
}

// 3. Nombres con caracteres especiales / paréntesis en RegExp no deben romper
{
  const weirdNameInput = 'El estudiante Juan (Pérez) [Junior] resolvió el ejercicio';
  const res = PiiRedactor.redact(weirdNameInput, { studentName: 'Juan (Pérez) [Junior]' });
  assert.strictEqual(res.hasRedactions, true);
  assert.ok(!res.redactedText.includes('Juan (Pérez) [Junior]'));
  assert.ok(res.redactedText.includes('[EST_ALIAS_1]'));

  // Restauración
  const restored = PiiRedactor.restore(res.redactedText, res.replacements);
  assert.strictEqual(restored, weirdNameInput);
}

// 4. Correo electrónico y teléfono móvil CO redactados
{
  const contactInput = 'Escríbeme a estudiante.prueba@andina.edu o llama al 3105551234';
  const res = PiiRedactor.redact(contactInput);
  assert.strictEqual(res.hasRedactions, true);
  assert.strictEqual(res.redactionCount, 2);
  assert.ok(!res.redactedText.includes('estudiante.prueba@andina.edu'));
  assert.ok(!res.redactedText.includes('3105551234'));
  assert.ok(res.redactedText.includes('[EMAIL_PROTEGIDO_'));
  assert.ok(res.redactedText.includes('[TEL_PROTEGIDO_'));

  const restored = PiiRedactor.restore(res.redactedText, res.replacements);
  assert.strictEqual(restored, contactInput);
}

console.log('[ai-gateway:test] PiiRedactor v2 pasó todas las pruebas con éxito.');
