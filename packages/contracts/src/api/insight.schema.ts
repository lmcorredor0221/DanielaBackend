import { z } from 'zod';

export const InsightStudentSchema = {
  params: z.object({
    id: z.string()
  }),
  query: z.object({
    subjectId: z.string().optional()
  }).optional()
};
