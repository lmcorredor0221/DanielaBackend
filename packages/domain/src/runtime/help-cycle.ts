import type { ItemProgressStatus, WorkshopTurnIntent } from '@plataforma/contracts';
import { DomainError, ValidationError } from '../errors.js';

export interface HelpCycleState {
  status: ItemProgressStatus;
  cycleIndex: 0 | 1 | 2 | 3;
  highestDeliveredLevel: 0 | 1 | 2 | 3;
  revision: number;
}
export type VerifiedHelpCycleAnswer = 'CORRECT' | 'INCORRECT' | 'UNRESOLVED' | 'PARTIAL' | 'NEEDS_CLARIFICATION';

export class HelpCycleTransitionError extends DomainError {
  constructor(message='Esta oportunidad de respuesta o ayuda ya no está disponible.') {
    super(message,'HELP_CYCLE_CONFLICT');
    this.name='HelpCycleTransitionError';
  }
}

const terminalStates:readonly ItemProgressStatus[]=['CORRECT','INCORRECT_EXHAUSTED','REVIEW_REQUIRED','CLOSED_ASSESSED'];
const states:readonly ItemProgressStatus[]=['AWAITING_INITIAL_RESPONSE','HELP_REQUESTED','AWAITING_ASSISTED_RESPONSE','AWAITING_REVISION',...terminalStates];
const neutralIntents:readonly WorkshopTurnIntent[]=['CLARIFY_STATEMENT','ACKNOWLEDGE'];

export interface HelpCycleContinuationContext {
  attempts:number;
  maxAttempts:number;
  maxHelpDeliveries:number;
}

export function mayRequestReviewAndContinue(state:HelpCycleState,context?:HelpCycleContinuationContext):boolean {
  validateState(state);
  if(!context||state.status!=='AWAITING_REVISION')return false;
  if(!Number.isInteger(context.attempts)||context.attempts<0
    ||!Number.isInteger(context.maxAttempts)||context.maxAttempts<2||context.maxAttempts>20
    ||!Number.isInteger(context.maxHelpDeliveries)||context.maxHelpDeliveries<0||context.maxHelpDeliveries>3)
    throw new ValidationError('Límites de continuidad de pregunta inválidos.');
  return context.attempts>=1&&context.attempts<context.maxAttempts&&state.cycleIndex>=context.maxHelpDeliveries;
}

function validateState(state:HelpCycleState):void {
  if (!state || !states.includes(state.status)
    || !Number.isSafeInteger(state.revision) || state.revision<1
    || !Number.isInteger(state.cycleIndex) || state.cycleIndex<0 || state.cycleIndex>3
    || !Number.isInteger(state.highestDeliveredLevel) || state.highestDeliveredLevel<0 || state.highestDeliveredLevel>3
    || (state.cycleIndex===0)!==(state.highestDeliveredLevel===0)
    || (state.status==='AWAITING_INITIAL_RESPONSE'&&state.cycleIndex!==0)
    || (state.status==='AWAITING_ASSISTED_RESPONSE'&&state.cycleIndex===0)
    || (state.status==='HELP_REQUESTED'&&state.cycleIndex===3)
  || (state.status==='INCORRECT_EXHAUSTED'&&state.cycleIndex!==3)
    ||(state.status==='CLOSED_ASSESSED'&&state.cycleIndex<0)) {
    throw new ValidationError('Estado persistido de ciclos de ayuda inválido.');
  }
}

function nextRevision(state:HelpCycleState):number {
  if (!Number.isSafeInteger(state.revision+1)) throw new ValidationError('Revisión de ítem fuera de rango.');
  return state.revision+1;
}

export function initialHelpCycleState():HelpCycleState {
  return {status:'AWAITING_INITIAL_RESPONSE',cycleIndex:0,highestDeliveredLevel:0,revision:1};
}

export function permittedHelpCycleIntents(state:HelpCycleState,continuation?:HelpCycleContinuationContext):readonly WorkshopTurnIntent[] {
  validateState(state);
  if (terminalStates.includes(state.status)) return [];
  if (state.status==='AWAITING_REVISION') return ['SUBMIT_ANSWER',...(state.cycleIndex<3?['REQUEST_HELP' as const]:[]),...neutralIntents,
    ...(mayRequestReviewAndContinue(state,continuation)?['REQUEST_REVIEW_AND_CONTINUE' as const]:[])];
  if (state.status==='AWAITING_INITIAL_RESPONSE') return ['SUBMIT_ANSWER','REQUEST_HELP',...neutralIntents];
  if (state.status==='HELP_REQUESTED') return ['REQUEST_HELP',...neutralIntents];
  return ['SUBMIT_ANSWER',...neutralIntents];
}

/** Close an exhausted question for human review without inventing another answer or hint. */
export function requestReviewAndContinue(state:HelpCycleState,context:HelpCycleContinuationContext):HelpCycleState {
  if(!mayRequestReviewAndContinue(state,context))throw new HelpCycleTransitionError('Aún puedes responder o todavía no se cumplen las condiciones para continuar.');
  return {...state,status:'REVIEW_REQUIRED',revision:nextRevision(state)};
}

/** Move an active item to teacher review after a neutral clarification could not resolve it. */
export function requireHelpCycleReview(state:HelpCycleState):HelpCycleState {
  assertHelpCycleIntent(state,'SUBMIT_ANSWER');
  return {...state,status:'REVIEW_REQUIRED',revision:nextRevision(state)};
}

/** Check before provider calls. Durable replay is handled by the repository before this check. */
export function assertHelpCycleIntent(state:HelpCycleState,intent:WorkshopTurnIntent,continuation?:HelpCycleContinuationContext):void {
  if (!permittedHelpCycleIntents(state,continuation).includes(intent)) throw new HelpCycleTransitionError();
}

/** The initial unassisted answer is optional. Reservation alone never delivers a help. */
export function requestHelpCycle(state:HelpCycleState):HelpCycleState {
  assertHelpCycleIntent(state,'REQUEST_HELP');
  if (state.status==='HELP_REQUESTED') return {...state};
  return {...state,status:'HELP_REQUESTED',revision:nextRevision(state)};
}

/** Invoke only after valid content exists; persist this state atomically with its help ledger. */
export function deliverHelpCycle(state:HelpCycleState,level:1|2|3):HelpCycleState {
  validateState(state);
  if (state.status!=='HELP_REQUESTED'||state.cycleIndex>=3) throw new HelpCycleTransitionError();
  if (!Number.isInteger(level)||level<1||level>3) throw new ValidationError('Nivel de ayuda inválido.');
  return {...state,status:'AWAITING_ASSISTED_RESPONSE',cycleIndex:(state.cycleIndex+1) as 1|2|3,
    highestDeliveredLevel:Math.max(state.highestDeliveredLevel,level) as 1|2|3,revision:nextRevision(state)};
}

/** A technical failure is not a verdict and must never call this transition. */
export function recordHelpCycleAnswer(state:HelpCycleState,verdict:VerifiedHelpCycleAnswer,
  options?:{allowRevision:boolean;attempt:number;maxAttempts:number}):HelpCycleState {
  assertHelpCycleIntent(state,'SUBMIT_ANSWER');
  if (!['CORRECT','INCORRECT','UNRESOLVED','PARTIAL','NEEDS_CLARIFICATION'].includes(verdict)) throw new ValidationError('Veredicto de respuesta inválido.');
  if (options?.allowRevision) {
    if (!Number.isInteger(options.attempt)||options.attempt<1||!Number.isInteger(options.maxAttempts)||options.maxAttempts<2||options.maxAttempts>20)
      throw new ValidationError('Límite de correcciones inválido.');
    const status:ItemProgressStatus=verdict==='CORRECT'?'CORRECT':verdict==='UNRESOLVED'?'REVIEW_REQUIRED':
      options.attempt>=options.maxAttempts?(verdict==='INCORRECT'&&state.cycleIndex===3?'INCORRECT_EXHAUSTED':'REVIEW_REQUIRED'):'AWAITING_REVISION';
    return {...state,status,revision:nextRevision(state)};
  }
  if (verdict==='PARTIAL'||verdict==='NEEDS_CLARIFICATION') throw new ValidationError('La revisión de respuestas requiere política explícita.');
  const status:ItemProgressStatus=verdict==='CORRECT'?'CORRECT':verdict==='UNRESOLVED'?'REVIEW_REQUIRED':
    state.cycleIndex===3?'INCORRECT_EXHAUSTED':'HELP_REQUESTED';
  return {...state,status,revision:nextRevision(state)};
}

/** Neutral text acknowledgement or restating the statement never consumes a cycle or answer. */
export function applyNeutralHelpCycleIntent(state:HelpCycleState,intent:'ACKNOWLEDGE'|'CLARIFY_STATEMENT'):HelpCycleState {
  assertHelpCycleIntent(state,intent);
  if (!neutralIntents.includes(intent)) throw new HelpCycleTransitionError('La intención no es una interacción neutra.');
  return {...state};
}
