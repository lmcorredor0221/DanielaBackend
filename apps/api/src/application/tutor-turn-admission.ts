import { config } from '../config.js';

export class TutorTurnCapacityError extends Error {
  readonly code = 'AI_CAPACITY_BUSY';
  readonly status = 503;

  constructor() {
    super('Daniela está atendiendo otras interacciones. Vuelve a intentarlo en unos segundos.');
    this.name = 'TutorTurnCapacityError';
  }
}

interface QueuedTurn<T> {
  work: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  cancelled: boolean;
}

/** FIFO admission bound for synchronous turns that hold a DB transaction during AI. */
export class TutorTurnAdmission {
  private active = 0;
  private readonly queue: QueuedTurn<unknown>[] = [];

  constructor(
    private readonly maxActive: number,
    private readonly maxQueued: number,
    private readonly queueTimeoutMs: number
  ) {
    if (!Number.isInteger(maxActive) || maxActive < 1 || maxActive > 32 ||
        !Number.isInteger(maxQueued) || maxQueued < 1 || maxQueued > 200 ||
        !Number.isInteger(queueTimeoutMs) || queueTimeoutMs < 5_000 || queueTimeoutMs > 180_000) {
      throw new Error('La configuración de admisión de turnos debe respetar sus límites seguros.');
    }
  }

  run<T>(work: () => Promise<T>): Promise<T> {
    if (this.active < this.maxActive) return this.runImmediately(work);
    if (this.queue.reduce((count, entry) => count + Number(!entry.cancelled), 0) >= this.maxQueued) {
      return Promise.reject(new TutorTurnCapacityError());
    }
    return new Promise<T>((resolve, reject) => {
      const entry: QueuedTurn<T> = {
        work, resolve, reject, cancelled: false,
        timer: setTimeout(() => {
          entry.cancelled = true;
          reject(new TutorTurnCapacityError());
        }, this.queueTimeoutMs)
      };
      this.queue.push(entry as QueuedTurn<unknown>);
    });
  }

  snapshot(): Readonly<{ active: number; queued: number }> {
    return { active: this.active, queued: this.queue.reduce((count, entry) => count + Number(!entry.cancelled), 0) };
  }

  private runImmediately<T>(work: () => Promise<T>): Promise<T> {
    this.active += 1;
    return Promise.resolve().then(work).finally(() => {
      this.active -= 1;
      this.startNext();
    });
  }

  private startNext(): void {
    while (this.active < this.maxActive && this.queue.length) {
      const entry = this.queue.shift()!;
      if (entry.cancelled) continue;
      clearTimeout(entry.timer);
      this.active += 1;
      Promise.resolve().then(entry.work).then(entry.resolve, entry.reject).finally(() => {
        this.active -= 1;
        this.startNext();
      });
    }
  }
}

const processAdmission = new TutorTurnAdmission(
  config.AI_INTERACTIVE_MAX_CONCURRENCY,
  config.AI_INTERACTIVE_MAX_QUEUE,
  config.AI_INTERACTIVE_QUEUE_TIMEOUT_MS
);

export function admitInteractiveTutorTurn<T>(work: () => Promise<T>): Promise<T> {
  return processAdmission.run(work);
}
