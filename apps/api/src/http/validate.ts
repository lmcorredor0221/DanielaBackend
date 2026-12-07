import type { Request, Response, NextFunction } from 'express';
import { z, type ZodSchema } from 'zod';
import { sendProblem } from './problem.js';

export interface ValidationSchemas {
  body?: ZodSchema<any>;
  params?: ZodSchema<any>;
  query?: ZodSchema<any>;
}

export function validate(schemas: ValidationSchemas) {
  return (req: Request, res: Response, next: NextFunction): void => {
    try {
      if (schemas.body) {
        req.body = schemas.body.parse(req.body);
      }
      if (schemas.params) {
        req.params = schemas.params.parse(req.params);
      }
      if (schemas.query) {
        req.query = schemas.query.parse(req.query);
      }
      next();
    } catch (err: any) {
      if (err instanceof z.ZodError) {
        const issues = err.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message
        }));
        sendProblem(res, 400, 'VALIDATION_FAILED', 'Los datos suministrados no cumplen con el esquema requerido.', issues);
        return;
      }
      next(err);
    }
  };
}
