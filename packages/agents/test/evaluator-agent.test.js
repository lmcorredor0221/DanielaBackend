import assert from 'node:assert';
import { EvaluatorAgent } from '../dist/index.js';

console.log('[agents:test] Ejecutando pruebas rigurosas de EvaluatorAgent...');

const rubricFracciones = {
  objective: 'Operar fracciones con común denominador',
  competencyIds: ['c1'],
  evalMode: 'Automática',
  rubricCriteria: [
    { id: 'crit1', name: 'Planteamiento de fracciones equivalentes', weight: 50, description: 'Determina equivalentes' },
    { id: 'crit2', name: 'Justificación procedimental del denominador', weight: 50, description: 'Explica el denominador' }
  ]
};

// 1. "caramelos" frente a rúbrica de fracciones => nivel 1, confianza 0, reviewRequired = true
{
  const res = EvaluatorAgent.evaluate({
    competencyId: 'c1',
    activityPhase: 'Situación',
    studentResponse: 'A mí me gustan los caramelos de menta y fresa',
    helpReceived: 'Ninguna',
    attemptsCount: 1,
    hintsUsed: 0,
    isIndependent: true,
    config: rubricFracciones
  });

  assert.strictEqual(res.level, 1, 'Sin conceptos clave de la rúbrica debe asignar nivel 1');
  assert.strictEqual(res.confidence, 0, 'Sin conceptos de rúbrica la confianza debe ser 0');
  assert.strictEqual(res.reviewRequired, true, 'El heurístico offline siempre debe exigir reviewRequired');
}

// 2. Texto con "la prueba de hipótesis..." NO es FAILED por coincidencia de subcadena
{
  const res = EvaluatorAgent.evaluate({
    competencyId: 'c1',
    activityPhase: 'Situación',
    studentResponse: 'Realizamos la prueba de equivalentes para el denominador común',
    helpReceived: 'Ninguna',
    attemptsCount: 1,
    hintsUsed: 0,
    isIndependent: true,
    config: rubricFracciones
  });

  assert.notStrictEqual(res.independenceMode, 'FAILED', '"prueba de..." legítimo no debe marcarse como FAILED');
  assert.strictEqual(res.reviewRequired, true);
}

// 3. Respuesta vacía o de evasión pura ("no sé", "asdf", <3 chars) => nivel 1, FAILED
{
  const resVacia = EvaluatorAgent.evaluate({
    competencyId: 'c1',
    activityPhase: 'Situación',
    studentResponse: '',
    helpReceived: 'Ninguna',
    attemptsCount: 1,
    hintsUsed: 0,
    isIndependent: true,
    config: rubricFracciones
  });
  assert.strictEqual(resVacia.level, 1);
  assert.strictEqual(resVacia.independenceMode, 'FAILED');

  const resEvasiva = EvaluatorAgent.evaluate({
    competencyId: 'c1',
    activityPhase: 'Situación',
    studentResponse: 'no sé',
    helpReceived: 'Ninguna',
    attemptsCount: 1,
    hintsUsed: 0,
    isIndependent: true,
    config: rubricFracciones
  });
  assert.strictEqual(resEvasiva.independenceMode, 'FAILED');
}

console.log('[agents:test] EvaluatorAgent pasó todas las pruebas con éxito.');
