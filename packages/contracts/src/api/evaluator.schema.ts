import { z } from 'zod';

export const EvaluatorEvaluateSchema = {
  body: z.object({
    assignmentId: z.string().min(1).optional(),
    sessionId: z.string().min(1),
    evidenceId: z.string().min(1).optional(),
    sessionRevision: z.number().int().min(1).optional()
  }).strict()
};

export const EvaluatorReviewApproveSchema = {
  params: z.object({
    id: z.string()
  }),
  body: z.object({
    note: z.string().optional(),
    teacherNote: z.string().optional()
  }).optional()
};

export const EvaluatorReviewModifySchema = {
  params: z.object({
    id: z.string()
  }),
  body: z.object({
    level: z.number().optional(),
    score: z.number().optional(),
    note: z.string().optional(),
    modifiedLevel: z.number().int().min(0).max(3).optional(),
    modifiedScore: z.number().min(0).max(5).optional(),
    teacherNote: z.string().optional()
  })
};

export const EvaluatorReviewPublishSchema = {
  params: z.object({
    id: z.string()
  })
};
