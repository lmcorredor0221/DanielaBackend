export class CircuitBreakerOpenError extends Error {
  public readonly code = 'CIRCUIT_BREAKER_OPEN';
  constructor(public readonly key: string, public readonly resetTimeMs: number) {
    super(`Circuito abierto para ${key}. Temporalmente bloqueado hasta ${new Date(resetTimeMs).toISOString()}.`);
    this.name = 'CircuitBreakerOpenError';
  }
}

export interface CircuitBreakerOptions {
  failureThreshold?: number; // fallos consecutivos para abrir (default: 3)
  cooldownMs?: number; // tiempo que permanece abierto (default: 10000 ms)
}

interface CircuitState {
  failures: number;
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  nextAttemptTime: number;
}

export class CircuitBreaker {
  private states: Map<string, CircuitState> = new Map();
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;

  constructor(options?: CircuitBreakerOptions) {
    this.failureThreshold = options?.failureThreshold || 3;
    this.cooldownMs = options?.cooldownMs || 10000;
  }

  beforeCall(key: string): void {
    const state = this.getState(key);
    const now = Date.now();

    if (state.state === 'OPEN') {
      if (now >= state.nextAttemptTime) {
        state.state = 'HALF_OPEN';
      } else {
        throw new CircuitBreakerOpenError(key, state.nextAttemptTime);
      }
    }
  }

  recordSuccess(key: string): void {
    const state = this.getState(key);
    state.failures = 0;
    state.state = 'CLOSED';
    state.nextAttemptTime = 0;
  }

  recordFailure(key: string): void {
    const state = this.getState(key);
    state.failures += 1;
    if (state.failures >= this.failureThreshold || state.state === 'HALF_OPEN') {
      state.state = 'OPEN';
      state.nextAttemptTime = Date.now() + this.cooldownMs;
    }
  }

  reset(): void {
    this.states.clear();
  }

  private getState(key: string): CircuitState {
    let state = this.states.get(key);
    if (!state) {
      state = { failures: 0, state: 'CLOSED', nextAttemptTime: 0 };
      this.states.set(key, state);
    }
    return state;
  }
}
