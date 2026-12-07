import type { DocumentChunkDto, KnowledgeMode } from '@plataforma/contracts';

/**
 * MEJ-02 · Gobernanza cognitiva y recuperación documental (RAG léxico determinista).
 *
 * - `chunkText`: divide un documento en fragmentos indexables respetando párrafos.
 * - `retrieve`: recupera los fragmentos más relevantes para una consulta (BM25 simplificado, sin dependencias).
 * - `buildKnowledgeGovernanceClause`: compila la cláusula de adhesión cognitiva que se inyecta en el TutorPromptSpec.
 */

export const STRICT_DOCS_REFUSAL = 'Ese concepto no está cubierto en el material oficial de nuestro curso';

const STOPWORDS = new Set(
  (
    'el la los las un una unos unas de del al a y o u e en con por para como que qué se su sus es son ser fue ' +
    'este esta estos estas ese esa eso lo le les mi tu nos más menos muy sin sobre entre cuando donde cual cuál ' +
    'cómo porque pero si sí no ya también hay tiene tienen puede pueden debe deben cada todo toda todos todas ' +
    'the of and or to in on for with is are be by an as at from this that it'
  ).split(/\s+/)
);

export function normalizeForSearch(text: string): string {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9ñ\s]/g, ' ');
}

export function tokenize(text: string): string[] {
  return normalizeForSearch(text)
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
}

/** Divide un texto en fragmentos de ~`maxChars` caracteres respetando los límites de párrafo. */
export function chunkText(
  text: string,
  sourceTitle: string,
  opts: { maxChars?: number; maxChunks?: number; sourceId?: string; idPrefix?: string } = {}
): DocumentChunkDto[] {
  const maxChars = opts.maxChars ?? 1200;
  const maxChunks = opts.maxChunks ?? 40;
  const clean = String(text || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim();
  if (!clean) return [];

  const paragraphs = clean.split(/\n\s*\n|\n(?=\s*(?:\d+[.)]|[-•*])\s)/).map((p) => p.replace(/\n/g, ' ').trim()).filter(Boolean);
  const chunks: DocumentChunkDto[] = [];
  let buffer = '';

  const flush = () => {
    const content = buffer.trim();
    if (content && chunks.length < maxChunks) {
      chunks.push({
        id: `${opts.idPrefix || 'chk'}_${chunks.length + 1}`,
        sourceId: opts.sourceId,
        sourceTitle,
        content
      });
    }
    buffer = '';
  };

  for (const p of paragraphs) {
    if (p.length > maxChars) {
      // Párrafo gigante: se corta por oraciones
      flush();
      const sentences = p.split(/(?<=[.!?])\s+/);
      for (const s of sentences) {
        if ((buffer + ' ' + s).length > maxChars) flush();
        buffer += (buffer ? ' ' : '') + s;
      }
      flush();
      continue;
    }
    if ((buffer + '\n' + p).length > maxChars) flush();
    buffer += (buffer ? '\n' : '') + p;
  }
  flush();
  return chunks;
}

export interface RetrievedChunk extends DocumentChunkDto {
  score: number;
}

/** Recuperación léxica BM25 simplificada (k1=1.2, b=0.75). Determinista y sin dependencias externas. */
export function retrieve(chunks: DocumentChunkDto[], query: string, k = 3): RetrievedChunk[] {
  const qTokens = Array.from(new Set(tokenize(query)));
  if (!chunks.length || !qTokens.length) return [];

  const docs = chunks.map((c) => tokenize(c.content));
  const avgLen = docs.reduce((a, d) => a + d.length, 0) / docs.length || 1;
  const df = new Map<string, number>();
  for (const t of qTokens) df.set(t, docs.filter((d) => d.includes(t)).length);

  const k1 = 1.2;
  const b = 0.75;
  const N = docs.length;

  return chunks
    .map((c, i) => {
      const d = docs[i];
      let score = 0;
      for (const t of qTokens) {
        const tf = d.filter((x) => x === t).length;
        if (!tf) continue;
        const n = df.get(t) || 0;
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * d.length) / avgLen)));
      }
      return { ...c, score: Number(score.toFixed(4)) };
    })
    .filter((c) => c.score > 0)
    .sort((a, b2) => b2.score - a.score)
    .slice(0, k);
}

/**
 * Proporción de términos significativos de la consulta presentes en el corpus.
 * Se usa como salvaguarda determinista en modo STRICT_DOCS.
 */
export function corpusCoverage(chunks: DocumentChunkDto[], query: string): number {
  const qTokens = Array.from(new Set(tokenize(query)));
  if (!qTokens.length) return 1;
  const corpus = new Set(chunks.flatMap((c) => tokenize(c.content)));
  const hits = qTokens.filter((t) => corpus.has(t) || Array.from(corpus).some((c) => c.length >= 5 && (c.startsWith(t) || t.startsWith(c))));
  return hits.length / qTokens.length;
}

/** Modo efectivo: respeta el configurado; si no existe, HYBRID cuando hay fuentes y AI_ONLY cuando no. */
export function resolveKnowledgeMode(mode: KnowledgeMode | undefined | null, hasSources: boolean): KnowledgeMode {
  if (mode === 'STRICT_DOCS' || mode === 'HYBRID' || mode === 'AI_ONLY') return mode;
  return hasSources ? 'HYBRID' : 'AI_ONLY';
}

/** Compila la cláusula de gobernanza cognitiva para el TutorPromptSpec. */
export function buildKnowledgeGovernanceClause(mode: KnowledgeMode, sources: string[]): string {
  const list = sources.filter((s) => String(s || '').trim()).map((s, i) => `[Fuente ${i + 1}] ${s}`).join('\n\n');

  if (mode === 'STRICT_DOCS') {
    return [
      'POLÍTICA DE GOBERNANZA COGNITIVA: EXCLUSIVA (GROUNDING ESTRICTO / CERO ALUCINACIÓN EXTERNA)',
      `GROUNDING ESTRICTO (ZERO HALLUCINATION): Tu conocimiento está limitado con rigor absoluto a los textos suministrados en el bloque FUENTES AUTORIZADAS. Si la respuesta a la pregunta del estudiante no está contenida en dichas fuentes, tienes PROHIBIDO usar conocimiento externo y debes responder exactamente: '${STRICT_DOCS_REFUSAL}'.`,
      '1. Prohibido responder con hechos, fechas, definiciones o métodos que no figuren en las fuentes.',
      '2. Si el estudiante indaga sobre temas fuera de estas fuentes, redirígelo socráticamente al material oficial de la guía.',
      `FUENTES AUTORIZADAS:\n${list || '(El docente aún no ha cargado fragmentos: responde únicamente con la frase de rechazo indicada.)'}`
    ].join('\n');
  }

  if (mode === 'HYBRID') {
    return [
      'POLÍTICA DE GOBERNANZA COGNITIVA: MIXTA (RAG ENRIQUECIDO CON IA SOCRÁTICA)',
      '1. Las FUENTES AUTORIZADAS constituyen el marco conceptual y terminológico obligatorio: usa sus definiciones y su vocabulario.',
      '2. Puedes recurrir a tu conocimiento general EXCLUSIVAMENTE para elaborar analogías pedagógicas, contraejemplos didácticos y preguntas socráticas que faciliten la comprensión de los conceptos de la fuente.',
      '3. Si una afirmación no proviene de las fuentes, preséntala como analogía o ejemplo, nunca como definición oficial del curso.',
      `FUENTES AUTORIZADAS:\n${list || 'Solo conocimiento general del tema.'}`
    ].join('\n');
  }

  return [
    'POLÍTICA DE GOBERNANZA COGNITIVA: MODELO GENERAL (OPEN DOMAIN)',
    'Utiliza libremente el conocimiento general de la disciplina con rigor metodológico y estilo socrático.',
    list ? `FUENTES DE REFERENCIA SUGERIDAS:\n${list}` : 'FUENTES DE REFERENCIA: Solo conocimiento general del tema.'
  ].join('\n');
}

/**
 * Selecciona los textos fuente que se inyectan en el prompt estático, acotando el tamaño total
 * para preservar el prefijo cacheable (≈ `maxChars` caracteres).
 */
export function selectSourceTexts(
  opts: { sourcesLabel?: string; chunks?: DocumentChunkDto[]; maxChars?: number }
): string[] {
  const maxChars = opts.maxChars ?? 6000;
  const out: string[] = [];
  let used = 0;
  if (opts.sourcesLabel && opts.sourcesLabel.trim()) {
    out.push(opts.sourcesLabel.trim());
    used += opts.sourcesLabel.length;
  }
  for (const c of opts.chunks || []) {
    const text = `«${c.sourceTitle}» ${c.content}`;
    if (used + text.length > maxChars) break;
    out.push(text);
    used += text.length;
  }
  return out;
}

/** Bloque dinámico de fragmentos recuperados para una consulta concreta (sufijo de sesión). */
export function buildRetrievedContextBlock(mode: KnowledgeMode, retrieved: RetrievedChunk[], coverage: number): string {
  if (mode === 'AI_ONLY') return '';
  if (!retrieved.length) {
    return mode === 'STRICT_DOCS'
      ? `FRAGMENTOS RECUPERADOS PARA ESTA CONSULTA: ninguno. La consulta no está cubierta por el material oficial (cobertura ${(coverage * 100).toFixed(0)} %). Responde exactamente: '${STRICT_DOCS_REFUSAL}' y reorienta al objetivo del taller.`
      : 'FRAGMENTOS RECUPERADOS PARA ESTA CONSULTA: ninguno relevante. Apóyate en el marco conceptual de las fuentes autorizadas.';
  }
  return [
    `FRAGMENTOS RECUPERADOS PARA ESTA CONSULTA (RAG · cobertura léxica ${(coverage * 100).toFixed(0)} %):`,
    ...retrieved.map((r, i) => `[R${i + 1} · «${r.sourceTitle}»${r.pageStart?` · página ${r.pageStart}${r.pageEnd&&r.pageEnd!==r.pageStart?`–${r.pageEnd}`:''}`:''} · score ${r.score}] ${r.content}`)
  ].join('\n');
}
