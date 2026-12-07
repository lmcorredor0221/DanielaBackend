import { z } from 'zod';
export const DocumentPolicySchema=z.object({
  maxPdfPages:z.number().int().min(1).max(1000).default(500),
  maxExtractedCharacters:z.number().int().min(200000).max(10000000).default(5000000),
  maxUnitCharacters:z.number().int().min(16000).max(500000).default(200000),
  maxChunks:z.number().int().min(1000).max(20000).default(10000),
  pageTimeoutMs:z.number().int().min(45000).max(120000).default(45000),
  jobTimeoutMs:z.number().int().min(60000).max(1200000).default(600000),
}).strict();
export type DocumentPolicy=z.infer<typeof DocumentPolicySchema>;
export const DEFAULT_DOCUMENT_POLICY=DocumentPolicySchema.parse({});
export const DOCUMENT_PIPELINE='course-pages-v2';
export const DOCUMENT_FORMATS=[
  {extension:'pdf',mimeType:'application/pdf',maxBytes:10*1024*1024,extraction:'LOCAL_TEXT',ocr:false},
  {extension:'docx',mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',maxBytes:10*1024*1024,extraction:'LOCAL_TEXT',ocr:false},
  {extension:'txt',mimeType:'text/plain',maxBytes:2*1024*1024,extraction:'LOCAL_TEXT'},
  {extension:'md',mimeType:'text/markdown',maxBytes:2*1024*1024,extraction:'LOCAL_TEXT'},
];
