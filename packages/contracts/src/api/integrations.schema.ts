import { z } from 'zod';

export const IntegrationsExportCsvSchema = {
  query: z.object({
    assignmentId: z.string().optional(),
    sectionId: z.string().optional()
  }).optional()
};

export const IntegrationsLtiSyncSchema = {
  body: z.object({
    assignmentId: z.string().optional(),
    studentId: z.string().optional(),
    score: z.number().optional()
  }).optional()
};
