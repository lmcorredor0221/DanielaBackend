import assert from 'node:assert';
import { MathEvaluatorEngine, RubricEngine, ValidationError } from '../dist/index.js';

console.log('[domain:test] Ejecutando pruebas rigurosas de MathEvaluatorEngine y RubricEngine...');

// ----------------------------------------------------
// 1. MathEvaluatorEngine sin eval/new Function
// ----------------------------------------------------
{
  // Aritmética básica y fracciones
  assert.strictEqual(MathEvaluatorEngine.areNumericallyEquivalent('1/2', '0.5'), true);
  assert.strictEqual(MathEvaluatorEngine.areNumericallyEquivalent('50%', '0.5'), true);
  assert.strictEqual(MathEvaluatorEngine.areNumericallyEquivalent('2/4', '1/2'), true);
  assert.strictEqual(MathEvaluatorEngine.areNumericallyEquivalent('1/3', '2/6'), true);
  assert.strictEqual(MathEvaluatorEngine.areNumericallyEquivalent('2 + 3 * 4', '14'), true);
  assert.strictEqual(MathEvaluatorEngine.areNumericallyEquivalent('(2 + 3) * 4', '20'), true);

  // Equivalencias algebraicas
  assert.strictEqual(MathEvaluatorEngine.areAlgebraicallyEquivalent('2*(x + 3)', '2*x + 6'), true);
  assert.strictEqual(MathEvaluatorEngine.areAlgebraicallyEquivalent('sin(x)^2 + cos(x)^2', '1'), true);

  // x + 2 = 5 vs x - 2 = 5 no son equivalentes
  assert.strictEqual(MathEvaluatorEngine.areAlgebraicallyEquivalent('x + 2', 'x - 2'), false);

  // Auditoría de procedimiento algebraico paso a paso
  const procPass = MathEvaluatorEngine.auditProcedure(
    `2*(x + 2)\n2*x + 4`,
    '2*x + 4'
  );
  assert.strictEqual(procPass.isPureMath, true);
  assert.strictEqual(procPass.finalAnswerMatches, true);
  assert.strictEqual(procPass.procedureValidUntilStep, 2);

  // Procedimiento con error: x + 2 vs x - 2
  const procFail = MathEvaluatorEngine.auditProcedure(
    `x + 2\nx - 2`,
    'x + 2'
  );
  assert.strictEqual(procFail.steps[1].isEquivalentToPrevious, false, 'x - 2 no debe ser equivalente a x + 2');
}

// ----------------------------------------------------
// 2. RubricEngine: Validación de pesos
// ----------------------------------------------------
{
  assert.throws(() => {
    RubricEngine.compute({
      criteriaConfigs: [
        { id: 'c1', name: 'A', weight: 40, description: '' },
        { id: 'c2', name: 'B', weight: 50, description: '' }
      ],
      rawCriterionResults: []
    });
  }, (err) => err instanceof ValidationError && err.message.includes('100 %'));
}

// ----------------------------------------------------
// 3. RubricEngine: Pruebas de propiedades con PRNG (>=200 iteraciones)
// Monotonía, rango [0, 5], tope por independencia
// ----------------------------------------------------
{
  let seed = 987654321;
  function rnd() {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  }

  const sampleCriteria = [
    { id: 'c1', name: 'Crit 1', weight: 30, description: '' },
    { id: 'c2', name: 'Crit 2', weight: 30, description: '' },
    { id: 'c3', name: 'Crit 3', weight: 40, description: '' }
  ];

  for (let i = 0; i < 250; i++) {
    // Generar niveles aleatorios en [1, 2, 3]
    const l1 = Math.floor(rnd() * 3) + 1;
    const l2 = Math.floor(rnd() * 3) + 1;
    const l3 = Math.floor(rnd() * 3) + 1;
    const indepMode = rnd() > 0.5 ? 'INDEPENDENT' : 'ASSISTED';

    const inputA = {
      criteriaConfigs: sampleCriteria,
      rawCriterionResults: [
        { criterionId: 'c1', level: l1, independenceMode: indepMode, rationale: '', evidenceQuotes: [] },
        { criterionId: 'c2', level: l2, independenceMode: indepMode, rationale: '', evidenceQuotes: [] },
        { criterionId: 'c3', level: l3, independenceMode: indepMode, rationale: '', evidenceQuotes: [] }
      ]
    };

    const resA = RubricEngine.compute(inputA);
    assert.ok(resA.suggestedScore >= 0.0 && resA.suggestedScore <= 5.0, `Puntaje ${resA.suggestedScore} fuera de rango [0, 5]`);

    // Monotonía: si aumentamos un nivel en cualquier criterio, el puntaje NO puede disminuir
    const inputB = {
      criteriaConfigs: sampleCriteria,
      rawCriterionResults: [
        { criterionId: 'c1', level: Math.min(3, l1 + 1), independenceMode: indepMode, rationale: '', evidenceQuotes: [] },
        { criterionId: 'c2', level: l2, independenceMode: indepMode, rationale: '', evidenceQuotes: [] },
        { criterionId: 'c3', level: l3, independenceMode: indepMode, rationale: '', evidenceQuotes: [] }
      ]
    };
    const resB = RubricEngine.compute(inputB);
    assert.ok(resB.suggestedScore >= resA.suggestedScore, `Violación de monotonía: ${resB.suggestedScore} < ${resA.suggestedScore}`);

    // Tope por independencia: a iguales niveles, ASSISTED nunca supera a INDEPENDENT
    const inputIndep = {
      criteriaConfigs: sampleCriteria,
      rawCriterionResults: [
        { criterionId: 'c1', level: l1, independenceMode: 'INDEPENDENT', rationale: '', evidenceQuotes: [] },
        { criterionId: 'c2', level: l2, independenceMode: 'INDEPENDENT', rationale: '', evidenceQuotes: [] },
        { criterionId: 'c3', level: l3, independenceMode: 'INDEPENDENT', rationale: '', evidenceQuotes: [] }
      ]
    };
    const inputAssisted = {
      criteriaConfigs: sampleCriteria,
      rawCriterionResults: [
        { criterionId: 'c1', level: l1, independenceMode: 'ASSISTED', rationale: '', evidenceQuotes: [] },
        { criterionId: 'c2', level: l2, independenceMode: 'ASSISTED', rationale: '', evidenceQuotes: [] },
        { criterionId: 'c3', level: l3, independenceMode: 'ASSISTED', rationale: '', evidenceQuotes: [] }
      ]
    };
    const resIndep = RubricEngine.compute(inputIndep);
    const resAssisted = RubricEngine.compute(inputAssisted);
    assert.ok(resIndep.suggestedScore >= resAssisted.suggestedScore, `ASSISTED superó a INDEPENDENT: ${resAssisted.suggestedScore} > ${resIndep.suggestedScore}`);
  }
}

// 4. RubricEngine: Ramas adicionales y proportional scoring
// ----------------------------------------------------
{
  const r1 = RubricEngine.compute({
    criteriaConfigs: [{ id: 'c1', name: 'Crit', weight: 100, description: '' }],
    rawCriterionResults: [{ criterionId: 'c1', alignmentStatus: 'MISCONCEPTION', independenceMode: 'FAILED', rationale: '', evidenceQuotes: [] }]
  });
  assert.strictEqual(r1.suggestedScore, 2.1);

  const rMet = RubricEngine.compute({
    criteriaConfigs: [{ id: 'c1', name: 'Crit', weight: 100, description: '' }],
    rawCriterionResults: [{ criterionId: 'c1', alignmentStatus: 'MET', independenceMode: 'INDEPENDENT', rationale: '', evidenceQuotes: [] }]
  });
  assert.strictEqual(rMet.suggestedScore, 4.8);

  const rMetAssisted = RubricEngine.compute({
    criteriaConfigs: [{ id: 'c1', name: 'Crit', weight: 100, description: '' }],
    rawCriterionResults: [{ criterionId: 'c1', alignmentStatus: 'MET', independenceMode: 'ASSISTED', rationale: '', evidenceQuotes: [] }],
    rigorLevel: 'FORMATIVE'
  });
  assert.strictEqual(rMetAssisted.suggestedScore, 4.2);

  const rMetAssistedStd = RubricEngine.compute({
    criteriaConfigs: [{ id: 'c1', name: 'Crit', weight: 100, description: '' }],
    rawCriterionResults: [{ criterionId: 'c1', alignmentStatus: 'MET', independenceMode: 'ASSISTED', rationale: '', evidenceQuotes: [] }],
    rigorLevel: 'STANDARD'
  });
  assert.strictEqual(rMetAssistedStd.suggestedScore, 3.9);

  const rPartial = RubricEngine.compute({
    criteriaConfigs: [{ id: 'c1', name: 'Crit', weight: 100, description: '' }],
    rawCriterionResults: [{ criterionId: 'c1', alignmentStatus: 'PARTIAL', independenceMode: 'INDEPENDENT', rationale: '', evidenceQuotes: [] }]
  });
  assert.strictEqual(rPartial.suggestedScore, 3.7);

  const rPartialAssisted = RubricEngine.compute({
    criteriaConfigs: [{ id: 'c1', name: 'Crit', weight: 100, description: '' }],
    rawCriterionResults: [{ criterionId: 'c1', alignmentStatus: 'PARTIAL', independenceMode: 'ASSISTED', rationale: '', evidenceQuotes: [] }],
    rigorLevel: 'FORMATIVE'
  });
  assert.strictEqual(rPartialAssisted.suggestedScore, 3.6);

  const rPartialAssistedStd = RubricEngine.compute({
    criteriaConfigs: [{ id: 'c1', name: 'Crit', weight: 100, description: '' }],
    rawCriterionResults: [{ criterionId: 'c1', alignmentStatus: 'PARTIAL', independenceMode: 'ASSISTED', rationale: '', evidenceQuotes: [] }],
    rigorLevel: 'STANDARD'
  });
  assert.strictEqual(rPartialAssistedStd.suggestedScore, 3.2);

  const rMissing = RubricEngine.compute({
    criteriaConfigs: [{ id: 'c1', name: 'Crit', weight: 100, description: '' }],
    rawCriterionResults: [{ criterionId: 'c1', alignmentStatus: 'MISSING', rationale: '', evidenceQuotes: [] }]
  });
  assert.strictEqual(rMissing.suggestedScore, 2.0);

  const rDirectScore = RubricEngine.compute({
    criteriaConfigs: [{ id: 'c1', name: 'Crit', weight: 100, description: '' }],
    rawCriterionResults: [{ criterionId: 'c1', score: 4.5, rationale: '', evidenceQuotes: [] }]
  });
  assert.strictEqual(rDirectScore.suggestedScore, 4.5);

  const p1 = RubricEngine.computeWorkshopProportionalScore([], 0);
  assert.strictEqual(p1.finalScore, 3.0);

  const p2 = RubricEngine.computeWorkshopProportionalScore([4.0, 5.0], 1);
  assert.strictEqual(p2.finalScore, 4.5);

  const p3 = RubricEngine.computeWorkshopProportionalScore([2.0, 2.0], 2, 80);
  assert.ok(p3.effortBonusApplied > 0);
}

console.log('[domain:test] Todas las pruebas de MathEvaluatorEngine y RubricEngine pasaron exitosamente.');
