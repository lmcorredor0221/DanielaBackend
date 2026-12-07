import test from 'node:test';
import assert from 'node:assert/strict';
import { computeApplicableRecoveryCredit } from '../src/assessment/recovery-policy.js';

const emptyBudgets = () => ({
  periodExactUsed: 0,
  periodPublishedUsed: 0,
  courseExactUsed: 0,
  coursePublishedUsed: 0,
  sourceExactUsed: 0,
  sourcePublishedUsed: 0,
  itemExactUsedByRoot: {},
  priorActiveItemPointsByRoot: {}
});

test('TT09.1 - Ejemplo canónico: taller pesa 20%, 40 puntos posibles, perdió 10 en brecha, recuperación 80%, rendimiento 100% -> 8 puntos origen = 0.20 materia', () => {
  const result = computeApplicableRecoveryCredit({
    roots: [
      {
        sourceItemId: 'it_1',
        eligibleLostPoints: 10,
        recoveryRateBps: 8000, // 80%
        subItems: [{ remediationItemId: 'rem_1', weightBps: 10000 }]
      }
    ],
    subItemResults: [
      {
        remediationItemId: 'rem_1',
        status: 'CORRECT',
        points: 10,
        maxPoints: 10,
        highestDeliveredLevel: 0
      }
    ],
    sourceTotalMaxPoints: 40,
    sourceBaseExactPoints: 30, // 30/40 = 3.75 en escala 0-5
    sourceWeightPercent: 20,
    sourceIsGraded: true,
    scaleMax: 5,
    decimals: 1,
    rounding: 'HALF_UP',
    caps: {
      enabled: true,
      maxCoursePublishedDelta: 0.5,
      maxPeriodPublishedDelta: 1.0
    },
    budgets: emptyBudgets()
  });

  assert.equal(result.status, 'APPLICABLE');
  assert.equal(result.totalAppliedExactPoints, 8, 'Debe recuperar 8 puntos del taller origen');
  assert.equal(result.exactCourseDelta, 0.2, 'Equivalencia exacta en materia debe ser 0.20');
  assert.equal(result.previousExactWorkshopGrade, 3.75);
  assert.equal(result.newExactWorkshopGrade, 4.75); // (30 + 8)/40 * 5 = 4.75
  assert.equal(result.previousPublishedWorkshopGrade, 3.8);
  assert.equal(result.newPublishedWorkshopGrade, 4.8);
});

test('TT09.2 - Salto de redondeo adversarial (2.84 -> 2.86 redondea 2.8 -> 2.9; al peso 20% el incremento oficial es 0.02, no 0.004) no supera el cap', () => {
  // Base: 22.72 / 40 puntos -> nota exacta taller = 5 * 22.72 / 40 = 2.84 -> publicada 2.8
  // Si suma 0.16 puntos (0.2 puntos perdidos * 80% = 0.16) -> nueva nota exacta = 5 * 22.88 / 40 = 2.86 -> publicada salta a 2.9 (+0.1 taller, +0.02 materia)
  // Si el cap publicado en materia es 0.01, el salto 2.8 -> 2.9 (+0.02 en materia) excede el cap y NO se concede redondeando hacia arriba.
  const resultBlocked = computeApplicableRecoveryCredit({
    roots: [
      {
        sourceItemId: 'it_adv',
        eligibleLostPoints: 0.2,
        recoveryRateBps: 8000,
        subItems: [{ remediationItemId: 'rem_adv', weightBps: 10000 }]
      }
    ],
    subItemResults: [
      {
        remediationItemId: 'rem_adv',
        status: 'CORRECT',
        points: 10,
        maxPoints: 10,
        highestDeliveredLevel: 0
      }
    ],
    sourceTotalMaxPoints: 40,
    sourceBaseExactPoints: 22.72, // 2.84 exacto -> 2.8 publicado
    sourceWeightPercent: 20,
    sourceIsGraded: true,
    scaleMax: 5,
    decimals: 1,
    rounding: 'HALF_UP',
    caps: {
      enabled: true,
      maxCoursePublishedDelta: 0.01 // El incremento exacto sería 0.004, pero el salto publicado es 0.02 > 0.01
    },
    budgets: emptyBudgets()
  });

  // Recorta el crédito antes del salto 2.85 (para mantenerse en 2.8 publicado, pubCDelta = 0 <= 0.01) o bloquea el salto a 2.9
  assert.ok(
    resultBlocked.newPublishedWorkshopGrade <= 2.8,
    'Un salto de redondeo nunca debe superar el cap de incremento publicado (no puede publicar 2.9)'
  );
  assert.ok(resultBlocked.publishedCourseDelta <= 0.01);
});

test('TT09.3 - Oportunidades múltiples aplican solo la diferencia positiva, independencia requerida bloquea asistido y pendiente no publica crédito', () => {
  // 1. Oportunidad previa ya acreditó 5 puntos; nueva oportunidad logra 8 puntos -> solo aplica la diferencia positiva (+3)
  const diffRes = computeApplicableRecoveryCredit({
    roots: [
      {
        sourceItemId: 'it_1',
        eligibleLostPoints: 10,
        recoveryRateBps: 8000,
        subItems: [{ remediationItemId: 'rem_1', weightBps: 10000 }]
      }
    ],
    subItemResults: [
      {
        remediationItemId: 'rem_1',
        status: 'CORRECT',
        points: 10,
        maxPoints: 10,
        highestDeliveredLevel: 0
      }
    ],
    sourceTotalMaxPoints: 40,
    sourceBaseExactPoints: 20,
    sourceWeightPercent: 20,
    sourceIsGraded: true,
    caps: { enabled: true },
    budgets: {
      ...emptyBudgets(),
      priorActiveItemPointsByRoot: { it_1: 5 }
    }
  });
  assert.equal(diffRes.status, 'APPLICABLE');
  assert.equal(diffRes.totalAppliedExactPoints, 3, 'Solo debe acreditar la diferencia positiva (8 - 5 = 3)');

  // 2. Independencia requerida rechaza logro asistido (highestDeliveredLevel > 0)
  const assistedRes = computeApplicableRecoveryCredit({
    roots: [
      {
        sourceItemId: 'it_1',
        eligibleLostPoints: 10,
        recoveryRateBps: 8000,
        subItems: [{ remediationItemId: 'rem_1', weightBps: 10000 }]
      }
    ],
    subItemResults: [
      {
        remediationItemId: 'rem_1',
        status: 'CORRECT',
        points: 8,
        maxPoints: 10,
        highestDeliveredLevel: 1
      }
    ],
    sourceTotalMaxPoints: 40,
    sourceBaseExactPoints: 20,
    sourceWeightPercent: 20,
    sourceIsGraded: true,
    caps: { enabled: true, requireIndependentAchievement: true },
    budgets: emptyBudgets()
  });
  assert.equal(assistedRes.status, 'NO_ELIGIBLE_CREDIT');
  assert.equal(assistedRes.roots[0].status, 'INELIGIBLE_ASSISTED');

  // 3. Subítem pendiente (REVIEW_REQUIRED) deja el crédito en PENDING_EVIDENCE con 0 puntos aplicados
  const pendingRes = computeApplicableRecoveryCredit({
    roots: [
      {
        sourceItemId: 'it_1',
        eligibleLostPoints: 10,
        recoveryRateBps: 8000,
        subItems: [{ remediationItemId: 'rem_1', weightBps: 10000 }]
      }
    ],
    subItemResults: [
      {
        remediationItemId: 'rem_1',
        status: 'REVIEW_REQUIRED',
        points: null,
        maxPoints: 10,
        highestDeliveredLevel: 0
      }
    ],
    sourceTotalMaxPoints: 40,
    sourceBaseExactPoints: 20,
    sourceWeightPercent: 20,
    sourceIsGraded: true,
    caps: { enabled: true },
    budgets: emptyBudgets()
  });
  assert.equal(pendingRes.status, 'PENDING_EVIDENCE');
  assert.equal(pendingRes.totalAppliedExactPoints, 0);
});
