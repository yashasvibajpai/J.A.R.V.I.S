import { Ollama } from 'ollama';
import type { LLMProvider, LLMOptions, LLMCapabilities, Message } from '@jarvis/shared';

/**
 * Ollama adapter — JARVIS's local/privacy fallback.
 * Runs Gemma, Llama, or any Ollama-compatible model on your own hardware.
 * Zero cost, zero data leaving your machine.
 */
export class OllamaAdapter implements LLMProvider {
  private client: Ollama;
  private model: string;
  private embedModel: string;
  private _supportsVision: boolean;

  constructor(host = 'http://localhost:11434', model = 'gemma3:4b', embedModel = 'nomic-embed-text', supportsVision?: boolean) {
    this.client = new Ollama({ host });
    this.model = model;
    this.embedModel = embedModel;
    this._supportsVision = supportsVision ?? /\b(llava|vision|vl|gemma3|gemma4|minicpm-v|moondream|pixtral)\b/i.test(model);
  }

  private toOllamaMessages(messages: Message[]) {
    return messages.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.images?.length ? { images: m.images.map((img) => img.dataBase64) } : {}),
    }));
  }

  async chat(messages: Message[], options?: LLMOptions): Promise<string> {
    if (options?.signal?.aborted) {
      throw new Error('Request aborted');
    }

    const abortHandler = () => {
      try { (this.client as any).abort?.(); } catch {}
    };
    options?.signal?.addEventListener('abort', abortHandler, { once: true });

    try {
      const response = await this.client.chat({
        model: this.model,
        messages: this.toOllamaMessages(messages),
        options: {
          temperature: 0.0, // Forced fully deterministic to prevent hallucinations
          num_predict: options?.maxTokens ?? 4096,
          ...(options?.stopSequences ? { stop: options.stopSequences } : {}),
        },
      });

      if (options?.signal?.aborted) {
        throw new Error('Request aborted');
      }
      return response.message.content;
    } finally {
      options?.signal?.removeEventListener('abort', abortHandler);
    }
  }

  async *stream(messages: Message[], options?: LLMOptions): AsyncGenerator<string> {
    if (options?.signal?.aborted) {
      throw new Error('Request aborted');
    }

    const abortHandler = () => {
      try { (this.client as any).abort?.(); } catch {}
    };
    options?.signal?.addEventListener('abort', abortHandler, { once: true });

    try {
      const stream = await this.client.chat({
        model: this.model,
        messages: this.toOllamaMessages(messages),
        stream: true,
        options: {
          temperature: 0.0, // Forced fully deterministic
          num_predict: options?.maxTokens ?? 4096,
          ...(options?.stopSequences ? { stop: options.stopSequences } : {}),
        },
      });

      for await (const chunk of stream) {
        if (options?.signal?.aborted) break;
        if (chunk.message.content) {
          yield chunk.message.content;
        }
      }
    } finally {
      options?.signal?.removeEventListener('abort', abortHandler);
    }
  }

  async embed(text: string): Promise<number[]> {
    const response = await this.client.embeddings({
      model: this.embedModel,
      prompt: text,
    });
    const vec = response.embedding ?? [];
    if (vec.length === 0) return vec;
    
    // Normalize vector to length 1 so LanceDB's L2 metric mathematically matches true Cosine Similarity
    const magnitude = Math.sqrt(vec.reduce((sum, val) => sum + val * val, 0));
    return vec.map((val) => val / magnitude);
  }

  getCapabilities(): LLMCapabilities {
    return {
      supportsTools: false, // depends on model, conservative default
      supportsStreaming: true,
      supportsVision: this._supportsVision,
      contextWindow: 8192, // varies by model — Gemma 3 27B supports 128k but we default conservatively
      providerId: 'ollama',
      modelId: this.model,
    };
  }

  async isAvailable(): Promise<boolean> {
    try {
      const models = await this.client.list();
      return models.models.some((m) => m.name.startsWith(this.model.split(':')[0]));
    } catch {
      return false;
    }
  }
}
