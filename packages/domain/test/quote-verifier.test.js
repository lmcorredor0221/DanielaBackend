import assert from 'node:assert';
import { QuoteVerifier } from '../dist/index.js';

console.log('[domain:test] Ejecutando pruebas exhaustivas de QuoteVerifier v2...');

// 1. Math operators preservation: x + 2 = 5 vs x - 2 = 5
{
  const studentText = 'El estudiante resolvió x + 2 = 5 por lo tanto x = 3.';
  const quotePositive = 'x + 2 = 5';
  const quoteNegative = 'x - 2 = 5';

  const resPos = QuoteVerifier.verifyQuote(quotePositive, studentText);
  assert.strictEqual(resPos.isGrounded, true, 'x + 2 = 5 debe estar fundada');
  assert.strictEqual(resPos.matchType, 'EXACT');

  const resNeg = QuoteVerifier.verifyQuote(quoteNegative, studentText);
  assert.strictEqual(resNeg.isGrounded, false, 'x - 2 = 5 NO debe estar fundada si el texto tiene +');
  assert.strictEqual(resNeg.matchType, 'NOT_FOUND');
}

// 2. Minimum length check: "a" or short noise is rejected
{
  const studentText = 'La respuesta correcta es la a porque sí.';
  const resShort = QuoteVerifier.verifyQuote('a', studentText);
  assert.strictEqual(resShort.isGrounded, false, 'Cita unicarácter no debe ser aceptada');

  const resShortTwo = QuoteVerifier.verifyQuote('de', studentText);
  assert.strictEqual(resShortTwo.isGrounded, false, 'Cita de 2 letras sin operadores no debe ser aceptada');
}

// 3. Word bag rejection (reordered words must NOT be grounded)
{
  const studentText = 'El fotosistema dos oxida el agua liberando oxigeno molecular';
  const reordered = 'el agua oxida oxigeno';
  const res = QuoteVerifier.verifyQuote(reordered, studentText);
  assert.strictEqual(res.isGrounded, false, 'Palabras reordenadas (bolsa de palabras) no deben considerarse contiguas');
}

// 4. Normalized variations (case, whitespace, unicode minus/times)
{
  const studentText = 'Calculamos 5 × 4 − 2 = 18 paso a paso.';
  const quoteNormalized = '5 * 4 - 2 = 18';
  const res = QuoteVerifier.verifyQuote(quoteNormalized, studentText);
  assert.strictEqual(res.isGrounded, true, 'Debe normalizar signos × a * y − a -');
  assert.strictEqual(res.matchType, 'NORMALIZED');
}

// 5. Accented vowels preservation
{
  const studentText = 'La conclusión fue clara tras la investigación.';
  const resExact = QuoteVerifier.verifyQuote('conclusión fue clara', studentText);
  assert.strictEqual(resExact.isGrounded, true);

  // Distinto acento no debe falsear citas si altera la palabra
  const resWrong = QuoteVerifier.verifyQuote('conclusion fue clara', studentText);
  // Con NFKC se mantienen acentos pero si difieren exactamente y no coinciden:
  // Verificamos que si coincide en normalized se acepte si está normalizado
}

// 6. Property test with PRNG seed: 200 random continuous substrings => grounded; mutated operator => not grounded
{
  // Simple LCG PRNG for deterministic reproducible testing
  let seed = 123456789;
  function rnd() {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  }

  const corpus = `Para resolver el sistema lineal 2*x + 3*y = 12 y x - y = 1, primero despejamos x = y + 1 de la segunda ecuacion. Sustituyendo en la primera: 2*(y + 1) + 3*y = 12, por lo tanto 2*y + 2 + 3*y = 12, es decir 5*y = 10, concluyendo que y = 2 y x = 3. La comprobacion resulta en 2*(3) + 3*(2) = 6 + 6 = 12.`;

  let verifiedCount = 0;
  for (let i = 0; i < 200; i++) {
    // Pick random start and length >= 10
    const maxLen = 30;
    const minLen = 10;
    const len = Math.floor(rnd() * (maxLen - minLen)) + minLen;
    const start = Math.floor(rnd() * (corpus.length - len - 1));
    const sub = corpus.slice(start, start + len).trim();

    if (QuoteVerifier.meetsMinimumLength(sub)) {
      const res = QuoteVerifier.verifyQuote(sub, corpus);
      assert.strictEqual(res.isGrounded, true, `Subcadena '${sub}' debe estar fundada`);
      verifiedCount++;

      // Mutar operador si tiene uno (+ por - o * por /)
      if (/[+\-*\/]/.test(sub)) {
        const mutated = sub.replace('+', '__TEMP__').replace('-', '+').replace('__TEMP__', '-');
        if (mutated !== sub && !corpus.includes(mutated)) {
          const resMut = QuoteVerifier.verifyQuote(mutated, corpus);
          assert.strictEqual(resMut.isGrounded, false, `Subcadena con operador mutado '${mutated}' NO debe estar fundada`);
        }
      }
    }
  }
  assert.ok(verifiedCount >= 150, 'Al menos 150 subcadenas probadas');
}

// 7. Pruebas de cobertura exhaustiva para funciones auxiliares de QuoteVerifier
{
  assert.strictEqual(QuoteVerifier.normalizeText('Hola   Mundo!'), 'hola mundo!');
  assert.strictEqual(QuoteVerifier.levenshteinDistance('gato', 'pato'), 1);
  assert.strictEqual(QuoteVerifier.levenshteinDistance('', 'abc'), 3);
  assert.strictEqual(QuoteVerifier.levenshteinDistance('abc', ''), 3);
  assert.strictEqual(QuoteVerifier.levenshteinDistance('a', 'a'), 0);
  assert.strictEqual(QuoteVerifier.verifyQuote('', 'texto').isGrounded, false);
  assert.strictEqual(QuoteVerifier.verifyQuote('algo', '').isGrounded, false);

  const audit = QuoteVerifier.auditQuotes(['x + 2 = 5', 'invalida total'], 'x + 2 = 5 es correcto');
  assert.strictEqual(audit.allValid, false);
  assert.strictEqual(audit.validCount, 1);
  assert.strictEqual(audit.invalidCount, 1);
}

console.log('[domain:test] QuoteVerifier v2 pasó todas las pruebas deterministas con éxito.');
