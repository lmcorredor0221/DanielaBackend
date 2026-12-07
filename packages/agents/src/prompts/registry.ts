export interface PromptDefinition<T = any> {
  id: string;
  version: string;
  description: string;
  compileSystemPrompt: (input: T) => string;
  deriveCacheKey: (input: T) => string;
}

export class PromptRegistry {
  private static prompts: Map<string, PromptDefinition<any>> = new Map();

  static register<T>(prompt: PromptDefinition<T>): void {
    this.prompts.set(prompt.id, prompt);
  }

  static get<T = any>(id: string): PromptDefinition<T> | undefined {
    return this.prompts.get(id);
  }

  static require<T = any>(id: string): PromptDefinition<T> {
    const prompt = this.prompts.get(id);
    if (!prompt) {
      throw new Error(`[PromptRegistry] Prompt no encontrado: ${id}`);
    }
    return prompt;
  }

  static list(): PromptDefinition<any>[] {
    return Array.from(this.prompts.values());
  }

  static clear(): void {
    this.prompts.clear();
  }
}
