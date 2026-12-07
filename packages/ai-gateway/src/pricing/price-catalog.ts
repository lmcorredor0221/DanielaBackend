export interface PriceCatalogEntry {
  id: string;
  provider: string;
  model: string;
  inputCostPerM: number;
  outputCostPerM: number;
  cachedInputCostPerM: number;
  active: boolean;
  effectiveFrom: number;
}

export interface UsageTokens {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
}

export class UnknownModelPriceError extends Error {
  readonly code = 'AI_MODEL_PRICE_UNKNOWN';
  constructor(readonly provider: string, readonly model: string) {
    super(`No hay una tarifa vigente para ${provider}/${model}; la solicitud se bloqueó antes de llamar al proveedor.`);
    this.name = 'UnknownModelPriceError';
  }
}

export class PriceCatalog {
  private entries: Map<string, PriceCatalogEntry> = new Map();
  public readonly usdToCopRate: number = 4150;

  constructor(customEntries?: PriceCatalogEntry[]) {
    this.seedDefaults();
    if (customEntries) {
      this.loadEntries(customEntries);
    }
  }

  private seedDefaults(): void {
    const defaults: PriceCatalogEntry[] = [
      {
        id: 'prc_deepseek_chat',
        provider: 'deepseek',
        model: 'deepseek-chat',
        inputCostPerM: 0.14,
        outputCostPerM: 0.28,
        cachedInputCostPerM: 0.014,
        active: true,
        effectiveFrom: 0
      },
      {
        id: 'prc_openai_gpt4o_mini',
        provider: 'openai',
        model: 'gpt-4o-mini',
        inputCostPerM: 0.15,
        outputCostPerM: 0.60,
        cachedInputCostPerM: 0.075,
        active: true,
        effectiveFrom: 0
      },
      {
        id: 'prc_openai_gpt4o',
        provider: 'openai',
        model: 'gpt-4o',
        inputCostPerM: 2.50,
        outputCostPerM: 10.00,
        cachedInputCostPerM: 1.25,
        active: true,
        effectiveFrom: 0
      },
      {
        id: 'prc_gemini_15_flash',
        provider: 'gemini',
        model: 'gemini-1.5-flash',
        inputCostPerM: 0.075,
        outputCostPerM: 0.30,
        cachedInputCostPerM: 0.01875,
        active: true,
        effectiveFrom: 0
      },
      {
        id: 'prc_mock',
        provider: 'mock',
        model: 'mock-model',
        inputCostPerM: 0.0,
        outputCostPerM: 0.0,
        cachedInputCostPerM: 0.0,
        active: true,
        effectiveFrom: 0
      },
      {
        id: 'prc_mock_provider',
        provider: 'mock-provider',
        model: 'mock-model',
        inputCostPerM: 0.0,
        outputCostPerM: 0.0,
        cachedInputCostPerM: 0.0,
        active: true,
        effectiveFrom: 0
      }
    ];

    defaults.forEach((e) => this.addEntry(e));
  }

  private makeKey(provider: string, model: string): string {
    return `${provider.toLowerCase()}:${model.toLowerCase()}`;
  }

  public addEntry(entry: PriceCatalogEntry): void {
    this.entries.set(this.makeKey(entry.provider, entry.model), entry);
    // Also index by provider as fallback default
    if (!this.entries.has(entry.provider.toLowerCase())) {
      this.entries.set(entry.provider.toLowerCase(), entry);
    }
  }

  public loadEntries(entries: PriceCatalogEntry[]): void {
    for (const e of entries) {
      if (e.active) {
        this.addEntry(e);
      }
    }
  }

  public getEntry(provider: string, model?: string): PriceCatalogEntry | undefined {
    if (model) {
      const exact = this.entries.get(this.makeKey(provider, model));
      if (exact) return exact;
    }
    return this.entries.get(provider.toLowerCase());
  }

  public getExactEntry(provider: string, model: string): PriceCatalogEntry | undefined {
    return this.entries.get(this.makeKey(provider, model));
  }

  public costUsd(provider: string, model: string, usage: UsageTokens): number {
    const provLower = provider.toLowerCase();
    if (provLower === 'mock' || provLower === 'mock-provider') {
      return 0;
    }

    const entry = this.getExactEntry(provider, model);
    if (!entry) throw new UnknownModelPriceError(provider, model);

    const cached = usage.cachedTokens || 0;
    const freshInput = Math.max(0, (usage.inputTokens || 0) - cached);
    const output = usage.outputTokens || 0;

    const freshCost = (freshInput * entry.inputCostPerM) / 1_000_000;
    const cachedCost = (cached * entry.cachedInputCostPerM) / 1_000_000;
    const outputCost = (output * entry.outputCostPerM) / 1_000_000;

    const total = freshCost + cachedCost + outputCost;
    return Number(total.toFixed(6));
  }

  public usdToCop(costUsd: number, decimals: number = 4): number {
    return Number((costUsd * this.usdToCopRate).toFixed(decimals));
  }
}
