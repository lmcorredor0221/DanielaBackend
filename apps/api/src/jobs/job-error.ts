export class JobExecutionError extends Error {
  constructor(public readonly code:string,public readonly retryable:boolean){super(code);this.name='JobExecutionError';}
}
