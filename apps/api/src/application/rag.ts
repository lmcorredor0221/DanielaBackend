import type pg from 'pg';
import { withTenant } from '../db/tenant-context.js';
import { PgKnowledgeRepository } from '../infrastructure/pg/knowledge.repo.js';
import {
  tokenize,
  corpusCoverage,
  resolveKnowledgeMode,
  buildKnowledgeGovernanceClause,
  buildRetrievedContextBlock,
  STRICT_DOCS_REFUSAL
} from '@plataforma/agents';
import type { KnowledgeMode, DocumentChunkDto } from '@plataforma/contracts';
import { RetrievalPolicyService, type RetrievalPurpose } from './knowledge/retrieval-policy.js';
import { HybridSearchService, type RankedChunk } from './knowledge/hybrid-search.js';
import { KnowledgeSelectionResolver } from './knowledge/hybrid-search.js';
import { RetrievalSnapshotStore } from './knowledge/retrieval-snapshot.js';
import { hashText } from './knowledge/embedding-client.js';

export interface RetrievedRagChunk {
  id: string;
  sourceId: string;
  sourceTitle: string;
  title: string;
  content: string;
  verified: boolean;
  score: number;
  pageStart?:number;
  pageEnd?:number;
}

export interface WorkshopVersionRagConfig {
  knowledgeMode?: KnowledgeMode;
  subjectId?: string;
  sourcesLabel?: string;
  config?: any;
}

export interface RagRetrieveInput {
  tenantId: string;
  workshopVersion: {
    workshopId?: string;
    versionNumber?: number;
    subjectId?: string;
    config?: any;
    tutorPromptSpec?: string;
  };
  query: string;
  k?: number;
  sessionKey?: string;
  actorId?: string;
  purpose?: RetrievalPurpose;
  offeringId?: string;
  draftId?: string;
  tutorProfileId?: string;
}

export interface RagRetrieveResult {
  knowledgeMode: KnowledgeMode;
  retrieved: RetrievedRagChunk[];
  coverage: number;
  ragContextBlock: string;
  governanceClause: string;
  isBlockedByStrictDocs: boolean;
  refusalMessage?: string;
  retrieval?: { strategy:string; reason:string; elapsedMs:number; profile?:string };
}

export class RagService {
  private knowledgeRepo: PgKnowledgeRepository;

  constructor(private readonly pool: pg.Pool) {
    this.knowledgeRepo = new PgKnowledgeRepository(pool);
  }

  /**
   * Ejecuta la recuperación RAG institucional con filtrado estricto por tenant,
   * FTS en español, sólo fuentes verificadas, y salvaguarda determinista de STRICT_DOCS.
   */
  async retrieve(input: RagRetrieveInput): Promise<RagRetrieveResult> {
    const { tenantId, workshopVersion, query, k = 3 } = input;
    const cleanQuery = String(query || '').trim();

    // 1. Extraer knowledgeMode de la versión inmutable del taller
    const versionConfig =
      typeof workshopVersion.config === 'string'
        ? JSON.parse(workshopVersion.config)
        : workshopVersion.config || {};

    const configuredMode: KnowledgeMode | undefined =
      versionConfig.knowledgeMode || versionConfig.ragConfig?.mode;

    const sourceIdsAllowed: string[] = Array.isArray(versionConfig.knowledgeSourceIds)
      ? [...new Set<string>(versionConfig.knowledgeSourceIds.filter((id: unknown): id is string =>
          typeof id === 'string' && id.length > 0
          && !['AUTHORING_GUIDANCE','PRIVATE_REFERENCE'].includes(versionConfig.knowledgeSourceRoles?.[id])))]
      : [];
    const subjectId = workshopVersion.subjectId;
    const scope={tenantId,subjectId:subjectId||'',sourceIds:sourceIdsAllowed,purpose:input.purpose||'TUTOR',actorId:input.actorId,
      offeringId:input.offeringId||undefined,draftId:input.draftId||undefined,tutorProfileId:input.tutorProfileId||undefined};
    const mode = resolveKnowledgeMode(configuredMode, sourceIdsAllowed.length > 0);
    // No client chunks and no tenant-wide fallback: the published allow-list is authoritative.
    if (mode === 'AI_ONLY' || !subjectId || sourceIdsAllowed.length === 0) {
      return {
        knowledgeMode: mode, retrieved: [], coverage: 0, ragContextBlock: '',
        governanceClause: buildKnowledgeGovernanceClause(mode, []),
        isBlockedByStrictDocs: mode === 'STRICT_DOCS',
        refusalMessage: mode === 'STRICT_DOCS' ? STRICT_DOCS_REFUSAL : undefined
      };
    }

    // Resolve the immutable consumer allow-list once, before either hybrid or
    // lexical/fallback retrieval. An active offering never falls back to the
    // subject-wide catalog when its edition binding is absent.
    scope.sourceIds=await new KnowledgeSelectionResolver(this.pool).resolve(scope);
    if(!scope.sourceIds.length){
      const blocked=mode==='STRICT_DOCS';
      return {knowledgeMode:mode,retrieved:[],coverage:0,ragContextBlock:'',governanceClause:buildKnowledgeGovernanceClause(mode,[]),
        isBlockedByStrictDocs:blocked,refusalMessage:blocked?STRICT_DOCS_REFUSAL:undefined,
        retrieval:{strategy:'LEXICAL_V1',reason:'NO_AUTHORIZED_SOURCES',elapsedMs:0}};
    }

    if(process.env.KNOWLEDGE_HYBRID_ENABLED==='true'){
      const purpose=input.purpose||'TUTOR';
      const policy=await new RetrievalPolicyService(this.pool).resolve(tenantId,subjectId,input.sessionKey,purpose,input.offeringId);
      if(policy.strategy==='HYBRID_V1'&&cleanQuery){
        const snapshotKey=hashText(JSON.stringify([cleanQuery,policy,scope.sourceIds,input.offeringId||'',input.draftId||'',input.tutorProfileId||'',input.actorId||'',purpose,k]));
        const snapshots=new RetrievalSnapshotStore(this.pool);
        const indexCoverage=await new KnowledgeSelectionResolver(this.pool).coverage(scope);
        const saved=input.sessionKey?await snapshots.get(scope,input.sessionKey,snapshotKey,indexCoverage.revision):null;
        const result=saved?{chunks:saved.chunks,...saved.metadata,elapsedMs:0}:await new HybridSearchService(this.pool).search(scope,cleanQuery,{...policy,maxChunks:Math.min(k,policy.maxChunks)});
        if(!saved&&input.sessionKey)await snapshots.save(scope,input.sessionKey,snapshotKey,result.chunks,{mode:result.mode,reason:result.reason,coverage:result.coverage});
        const retrieved:RankedChunk[]=result.chunks;
        if(mode==='STRICT_DOCS'&&!retrieved.length&&['SEMANTIC_UNAVAILABLE','PARTIAL_INDEX_COVERAGE'].includes(result.reason))throw new Error('RETRIEVAL_UNAVAILABLE');
        const coverage=corpusCoverage(retrieved.map(r=>({...r,tokenCount:0})),cleanQuery);
        const blocked=mode==='STRICT_DOCS'&&!retrieved.length;
        return {knowledgeMode:mode,retrieved,coverage,isBlockedByStrictDocs:blocked,refusalMessage:blocked?STRICT_DOCS_REFUSAL:undefined,
          governanceClause:buildKnowledgeGovernanceClause(mode,retrieved.map(r=>`[Fuente: ${r.sourceTitle}; fragmento ${r.id}]`)),
          ragContextBlock:buildRetrievedContextBlock(mode,retrieved.map(r=>({...r,chunkIndex:0})),coverage)+
            (result.mode==='HYBRID_V1'?'\nLa recuperación semántica se validó independientemente de la coincidencia de palabras.':'\nSe utilizó recuperación textual de respaldo.')+' Fundamenta la respuesta únicamente en los fragmentos citados; su similitud no es una calificación.',
          retrieval:{strategy:result.mode,reason:result.reason,elapsedMs:result.elapsedMs,profile:'e5-small-614241f-int8-v1'}};
      }
    }
    return withTenant(this.pool, tenantId, async (client) => {
      // 2. Buscar chunks relevantes mediante tsvector en español (SOLO fuentes verified=true)
      let searchItems: any[] = [];
      if (cleanQuery.length > 0) {
        searchItems = await this.knowledgeRepo.searchChunks(tenantId, cleanQuery, {
          verifiedOnly: true,
          limit: k, subjectId, sourceIds: scope.sourceIds
        });
      }

      // Si searchChunks con FTS @@ plainto_tsquery no arrojó resultados (ej. palabras con ortografía variable o sinónimos simples),
      // realizar fallback seguro dentro de los chunks verificados del tenant
      if (searchItems.length === 0 && cleanQuery.length > 0) {
        const fallbackRes = await client.query(
          `SELECT c.id, c.source_id, c.title, c.content, c.page_start,c.page_end, s.verified, s.title as source_title
           FROM knowledge_chunks c
           JOIN knowledge_sources s ON s.id = c.source_id AND s.tenant_id = c.tenant_id
          WHERE c.tenant_id = $1 AND s.verified = TRUE AND s.source_status='ACTIVE'
             AND s.subject_id = $2 AND s.id = ANY($3)
             AND c.search_vector @@ to_tsquery('spanish',$4)
           ORDER BY ts_rank(c.search_vector,to_tsquery('spanish',$4)) DESC,c.id
           LIMIT 20;`,
          [tenantId, subjectId, scope.sourceIds,Array.from(new Set(tokenize(cleanQuery))).slice(0,32).map(t=>t.replace(/[^a-z0-9]/g,'')).filter(Boolean).join(' | ')||'documento']
        );

        if (fallbackRes.rowCount && fallbackRes.rowCount > 0) {
          const qTokens = Array.from(new Set(tokenize(cleanQuery)));
          const scored = fallbackRes.rows
            .map((row) => {
              const rowTokens = new Set(tokenize(row.content + ' ' + row.title));
              const hits = qTokens.filter((t) => rowTokens.has(t)).length;
              const score = qTokens.length > 0 ? hits / qTokens.length : 0;
              return {
                id: row.id,
                sourceId: row.source_id,
                title: row.title,
                content: row.content,
                verified: Boolean(row.verified),
                sourceTitle: row.source_title || row.title,
                score
                ,pageStart:row.page_start??undefined,pageEnd:row.page_end??undefined
              };
            })
            .filter((item) => item.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, k);

          searchItems = scored;
        }
      }

      // Cargar títulos de las fuentes para las citas
      const sourceIds = Array.from(new Set(searchItems.map((s) => s.sourceId)));
      const sourceTitlesMap = new Map<string, string>();

      if (sourceIds.length > 0) {
        const sourcesRes = await client.query(
          `SELECT id, title FROM knowledge_sources WHERE tenant_id = $1 AND id = ANY($2) AND source_status='ACTIVE';`,
          [tenantId, sourceIds]
        );
        sourcesRes.rows.forEach((r) => sourceTitlesMap.set(r.id, r.title));
      }

      const retrieved: RetrievedRagChunk[] = searchItems.map((item) => ({
        id: item.id,
        sourceId: item.sourceId,
        sourceTitle: sourceTitlesMap.get(item.sourceId) || item.title || 'Documento Oficial',
        title: item.title,
        content: item.content,
        verified: item.verified,
        score: item.score ?? item.rank ?? 1.0,pageStart:item.pageStart,pageEnd:item.pageEnd
      }));

      // Determinar modo efectivo de conocimiento
      const effectiveMode = mode;

      // Calcular cobertura léxica sobre los fragmentos verificados recuperados
      const dtos: DocumentChunkDto[] = retrieved.map((r) => ({
        id: r.id,
        sourceId: r.sourceId,
        sourceTitle: r.sourceTitle,
        title: r.title,
        content: r.content,
        tokenCount: 0
      }));

      const coverage = dtos.length > 0 ? corpusCoverage(dtos, cleanQuery) : 0;

      // Salvaguarda STRICT_DOCS en servidor: si el taller exige STRICT_DOCS
      // y la cobertura es 0 (o no hay chunks verificados relevantes), rechazo fundamentado sin llamar al LLM
      const isBlockedByStrictDocs =
        effectiveMode === 'STRICT_DOCS' && (retrieved.length === 0 || coverage === 0);

      // Generar cláusulas de gobernanza y bloques contextuales
      const sourceTexts = retrieved.map(
        (r) => `[Fuente: ${r.sourceTitle}] ${r.content}`
      );
      const governanceClause = buildKnowledgeGovernanceClause(effectiveMode, sourceTexts);

      const agentRetrievedFormat = retrieved.map((r) => ({
        ...r,
        chunkIndex: 0
      }));
      const ragContextBlock = buildRetrievedContextBlock(
        effectiveMode,
        agentRetrievedFormat,
        coverage
      );

      return {
        knowledgeMode: effectiveMode,
        retrieved,
        coverage,
        ragContextBlock,
        governanceClause,
        isBlockedByStrictDocs,
        refusalMessage: isBlockedByStrictDocs ? STRICT_DOCS_REFUSAL : undefined
      };
    });
  }
}
