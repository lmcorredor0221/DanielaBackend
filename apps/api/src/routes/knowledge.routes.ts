import { Router } from 'express';
import { z } from 'zod';
import { defineRoute } from './route-registry.js';
import { getDbPool } from '../db/pool.js';
import { CourseKnowledgeService } from '../application/course-knowledge.service.js';
import { TutorRuntimeError } from '../application/tutor-runtime.js';
import { DocumentIngestionService } from '../application/documents/document-ingestion.service.js';
import { RetrievalPolicySchema } from '../application/knowledge/retrieval-policy.js';

export const knowledgeRouter=Router();
const service=()=>new CourseKnowledgeService(getDbPool());
const principal=(req:any)=>({tenantId:req.principal!.tenantId,userId:req.principal!.userId,role:req.principal!.role});
const offeringId=(req:any)=>typeof req.query?.offeringId==='string'?req.query.offeringId:undefined;
const sendError=(err:any,res:any,next:any)=>{
  if(err.status){res.status(err.status).json({error:err.message,code:err.code});return;}
  if(err instanceof TutorRuntimeError){res.status(err.status).json({error:err.message,code:err.code});return;}
  if(err instanceof z.ZodError){res.status(400).json({error:'Los datos de la fuente no son válidos.',code:'VALIDATION_ERROR'});return;}
  next(err);
};

defineRoute(knowledgeRouter,{
  method:'post',path:'/subjects/:subjectId/retrieval-compare',fullPath:'/api/v1/knowledge/subjects/:subjectId/retrieval-compare',permission:'workshop:create',summary:'Comparar recuperación autorizada sin llamar al LLM',
  schema:{body:z.object({query:z.string().trim().min(2).max(1000),offeringId:z.string().trim().min(1).max(64).optional()}).strict()},
  handler:async(req,res,next)=>{try{res.json({success:true,...await service().compareRetrieval(principal(req),req.params.subjectId,req.body.query,req.body.offeringId)});}catch(e){sendError(e,res,next);}}
});

defineRoute(knowledgeRouter,{
  method:'get',path:'/subjects/:subjectId/retrieval-policy',fullPath:'/api/v1/knowledge/subjects/:subjectId/retrieval-policy',permission:'workshop:create',summary:'Consultar política de búsqueda del curso',
  handler:async(req,res,next)=>{try{res.json({success:true,...await service().retrievalSettings(principal(req),req.params.subjectId,offeringId(req))});}catch(e){sendError(e,res,next);}}
});
defineRoute(knowledgeRouter,{
  method:'put',path:'/subjects/:subjectId/retrieval-policy',fullPath:'/api/v1/knowledge/subjects/:subjectId/retrieval-policy',permission:'workshop:create',summary:'Configurar búsqueda para nuevas sesiones sin alterar las existentes',
  schema:{body:z.object({revision:z.number().int().min(0),policy:RetrievalPolicySchema,offeringId:z.string().trim().min(1).max(64).optional()}).strict()},
  handler:async(req,res,next)=>{try{res.json({success:true,...await service().saveRetrievalSettings(principal(req),req.params.subjectId,req.body.revision,req.body.policy,req.body.offeringId)});}catch(e){sendError(e,res,next);}}
});
for(const action of ['index','pause','cancel'] as const)defineRoute(knowledgeRouter,{
  method:'post',path:`/subjects/:subjectId/sources/:sourceId/semantic/${action}`,fullPath:`/api/v1/knowledge/subjects/:subjectId/sources/:sourceId/semantic/${action}`,permission:'workshop:create',summary:'Administrar índice semántico sin modificar el documento',schema:{body:z.object({offeringId:z.string().trim().min(1).max(64).optional()}).strict()},
  handler:async(req,res,next)=>{try{res.status(202).json({success:true,...await service().semanticIndex(principal(req),req.params.subjectId,req.params.sourceId,action,req.body.offeringId)});}catch(e){sendError(e,res,next);}}
});

defineRoute(knowledgeRouter,{
  method:'get',path:'/subjects/:subjectId/sources',fullPath:'/api/v1/knowledge/subjects/:subjectId/sources',
  permission:'workshop:create',summary:'Listar el catálogo de fuentes centralizadas de un curso',
  handler:async(req,res,next)=>{try{res.json({success:true,...await service().listSources(principal(req),req.params.subjectId,offeringId(req))});}catch(err){sendError(err,res,next);}}
});

defineRoute(knowledgeRouter,{
  method:'post',path:'/subjects/:subjectId/sources/:sourceId/bindings',fullPath:'/api/v1/knowledge/subjects/:subjectId/sources/:sourceId/bindings',
  permission:'workshop:create',summary:'Vincular una fuente verificada existente a una edición sin duplicar el documento',
  schema:{body:z.object({offeringId:z.string().trim().min(1).max(64)}).strict()},
  handler:async(req,res,next)=>{try{res.status(201).json({success:true,...await service().bindSourceToOffering(principal(req),req.params.subjectId,req.params.sourceId,req.body.offeringId)});}catch(err){sendError(err,res,next);}}
});

defineRoute(knowledgeRouter,{
  method:'get',path:'/subjects/:subjectId/capabilities',fullPath:'/api/v1/knowledge/subjects/:subjectId/capabilities',
  permission:'workshop:create',summary:'Consultar límites de carga efectivos del repositorio del curso',
  handler:async(req,res,next)=>{try{res.json({success:true,...await service().capabilities(principal(req),req.params.subjectId,offeringId(req))});}catch(err){sendError(err,res,next);}}
});

defineRoute(knowledgeRouter,{
  method:'get',path:'/subjects/:subjectId/sources/:sourceId/usage',fullPath:'/api/v1/knowledge/subjects/:subjectId/sources/:sourceId/usage',
  permission:'workshop:create',summary:'Consultar usos actuales e históricos de una fuente del curso',
  handler:async(req,res,next)=>{try{res.json({success:true,...await service().getSourceUsage(principal(req),req.params.subjectId,req.params.sourceId,offeringId(req))});}catch(err){sendError(err,res,next);}}
});

defineRoute(knowledgeRouter,{
  method:'get',path:'/subjects/:subjectId/ingestions/:ingestionId',fullPath:'/api/v1/knowledge/subjects/:subjectId/ingestions/:ingestionId',
  permission:'workshop:create',summary:'Consultar una incorporación durable al repositorio del curso',
  handler:async(req,res,next)=>{try{res.json({success:true,ingestion:await new DocumentIngestionService(getDbPool()).get(principal(req),req.params.subjectId,req.params.ingestionId,offeringId(req))});}catch(err){sendError(err,res,next);}}
});

const ingestionService=()=>new DocumentIngestionService(getDbPool());
const metadataSchema=z.object({title:z.string().trim().min(1).max(255),type:z.string().min(1).max(32),reference:z.string().max(1000),supersedesSourceId:z.string().max(64).optional()}).strict();
defineRoute(knowledgeRouter,{
  method:'post',path:'/subjects/:subjectId/ingestions',fullPath:'/api/v1/knowledge/subjects/:subjectId/ingestions',permission:'workshop:create',summary:'Iniciar extracción documental recuperable sin LLM',
  schema:{body:z.object({fileId:z.string().min(1).max(64),requestId:z.string().min(1).max(128),offeringId:z.string().trim().min(1).max(64).optional(),metadata:metadataSchema}).strict()},
  handler:async(req,res,next)=>{try{const ingestion=await ingestionService().start(principal(req),req.params.subjectId,req.body);res.status(ingestion.status==='COMPLETED'?200:202).json({success:true,ingestion});}catch(e){sendError(e,res,next);}}
});
defineRoute(knowledgeRouter,{
  method:'get',path:'/subjects/:subjectId/ingestions',fullPath:'/api/v1/knowledge/subjects/:subjectId/ingestions',permission:'workshop:create',summary:'Recuperar incorporaciones recientes del curso',
  handler:async(req,res,next)=>{try{res.json({success:true,ingestions:await ingestionService().list(principal(req),req.params.subjectId,offeringId(req))});}catch(e){sendError(e,res,next);}}
});
defineRoute(knowledgeRouter,{
  method:'get',path:'/subjects/:subjectId/ingestions/:ingestionId/units',fullPath:'/api/v1/knowledge/subjects/:subjectId/ingestions/:ingestionId/units',permission:'workshop:create',summary:'Revisar una página sin descargar todo el documento',
  handler:async(req,res,next)=>{try{const q=z.object({page:z.coerce.number().int().min(1).max(100000).default(1),offset:z.coerce.number().int().min(0).max(10000000).default(0),offeringId:z.string().trim().min(1).max(64).optional()}).parse(req.query);res.json({success:true,...await ingestionService().unit(principal(req),req.params.subjectId,req.params.ingestionId,q.page,q.offset,q.offeringId)});}catch(e){sendError(e,res,next);}}
});
defineRoute(knowledgeRouter,{
  method:'post',path:'/subjects/:subjectId/ingestions/:ingestionId/confirm',fullPath:'/api/v1/knowledge/subjects/:subjectId/ingestions/:ingestionId/confirm',permission:'workshop:create',summary:'Confirmar revisión documental y completar el índice local',
  schema:{body:z.object({manifestHash:z.string().length(64),acknowledgePages:z.array(z.number().int().positive()).max(1000).default([]),metadata:metadataSchema.optional(),offeringId:z.string().trim().min(1).max(64).optional()}).strict()},
  handler:async(req,res,next)=>{try{res.status(202).json({success:true,ingestion:await ingestionService().confirm(principal(req),req.params.subjectId,req.params.ingestionId,req.body.manifestHash,req.body.acknowledgePages,req.body.metadata,req.body.offeringId)});}catch(e){sendError(e,res,next);}}
});
for(const action of ['retry','cancel'] as const)defineRoute(knowledgeRouter,{
  method:'post',path:`/subjects/:subjectId/ingestions/:ingestionId/${action}`,fullPath:`/api/v1/knowledge/subjects/:subjectId/ingestions/:ingestionId/${action}`,permission:'workshop:create',summary:action==='retry'?'Reanudar incorporación desde el avance confirmado':'Cancelar incorporación sin eliminar la fuente original',
  schema:{body:z.object({offeringId:z.string().trim().min(1).max(64).optional()}).strict()},
  handler:async(req,res,next)=>{try{res.json({success:true,ingestion:await ingestionService().action(principal(req),req.params.subjectId,req.params.ingestionId,action,req.body.offeringId)});}catch(e){sendError(e,res,next);}}
});

defineRoute(knowledgeRouter,{
  method:'post',path:'/subjects/:subjectId/sources',fullPath:'/api/v1/knowledge/subjects/:subjectId/sources',
  permission:'workshop:create',summary:'Crear o reutilizar una fuente de texto en el repositorio del curso',
  schema:{body:z.object({title:z.string().trim().min(1).max(255),type:z.string().max(80).default('Guía'),reference:z.string().max(1000).default(''),content:z.string().trim().min(20).max(200000),requestId:z.string().trim().min(1).max(128).optional(),supersedesSourceId:z.string().trim().min(1).max(64).optional(),offeringId:z.string().trim().min(1).max(64).optional()}).strict()},
  handler:async(req,res,next)=>{try{res.status(201).json({success:true,source:await service().addTextSource(principal(req),req.params.subjectId,req.body)});}catch(err){sendError(err,res,next);}}
});

defineRoute(knowledgeRouter,{
  method:'patch',path:'/subjects/:subjectId/sources/:sourceId/status',fullPath:'/api/v1/knowledge/subjects/:subjectId/sources/:sourceId/status',
  permission:'workshop:create',summary:'Retirar una fuente de una edición o archivar/restaurar el catálogo global sin borrar su historial',
  schema:{body:z.object({status:z.enum(['ACTIVE','ARCHIVED']),offeringId:z.string().trim().min(1).max(64).optional()}).strict()},
  handler:async(req,res,next)=>{try{res.json({success:true,...await service().setSourceStatus(principal(req),req.params.subjectId,req.params.sourceId,req.body.status,req.body.offeringId)});}catch(err){sendError(err,res,next);}}
});
