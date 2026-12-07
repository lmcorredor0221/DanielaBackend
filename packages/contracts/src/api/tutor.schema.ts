import { z } from 'zod';

export const TutorStartSessionSchema = {
  body: z.object({
    assignmentId: z.string().optional(),
    workshopVersionNumber: z.number().optional(),
    studentId: z.string().optional(),
    studentName: z.string().optional()
  })
};

export const TutorTurnSessionSchema = {
  params: z.object({
    id: z.string()
  }),
  body: z.object({
    studentMessage: z.string().optional(),
    workshopConfig: z.record(z.any()).optional(),
    userInput: z.string().optional(),
    message: z.string().optional(),
    studentResponse: z.string().optional(),
    action: z.enum(['chat', 'hint', 'submit', 'complete']).optional(),
    intent: z.enum(['SUBMIT_ANSWER', 'REQUEST_HELP', 'REQUEST_REVIEW_AND_CONTINUE', 'CLARIFY_STATEMENT', 'ACKNOWLEDGE']).optional(),
    itemId: z.string().min(1).max(64).optional(),
    expectedRevision: z.number().int().min(0).optional()
  })
};

export const TutorGetSessionSchema = {
  params: z.object({
    id: z.string()
  })
};

export const TutorSubjectChatSchema = {
  body: z.object({
    subjectId: z.string().min(1),
    offeringId: z.string().trim().min(1).max(64).optional(),
    studentMessage: z.string().trim().min(1).max(12000),
    tutorId: z.string().min(1).max(64).optional(),
      conversationId: z.string().min(1).max(64).optional(),
      requestId: z.string().trim().min(8).max(128).optional()
  }).strict()
};

export const TutorCreateProfileSchema = {
  body: z.object({ name: z.string().trim().min(1).max(120), audienceScope: z.enum(['ALL_SUBJECT','SELECTED_STUDENTS']).default('ALL_SUBJECT'), offeringId:z.string().trim().min(1).max(64).optional() }).strict()
};

export const TutorStartConversationSchema = {
  body: z.object({ tutorId: z.string().min(1).max(64), offeringId: z.string().trim().min(1).max(64).optional() }).strict()
};
