import type { ParsedResumePayload } from '@resume-platform/contracts';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmCompletionRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  responseFormat?: Record<string, unknown>;
}

export interface LlmCompletionResponse {
  content: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
}

export interface LlmProvider {
  complete: (req: LlmCompletionRequest) => Promise<LlmCompletionResponse>;
}

export interface ExtractResumeOptions {
  resumeText: string;
  fileName?: string;
  maxInputChars?: number;
}

export interface ExtractResumeResult {
  parsedData: ParsedResumePayload;
  model: string;
  tokensIn: number;
  tokensOut: number;
  confidence: number;
  repaired: boolean;
}

export class LlmExtractionError extends Error {
  public readonly code: string;
  public readonly retryable: boolean;
  public readonly tokensIn: number;
  public readonly tokensOut: number;

  constructor(
    message: string,
    options: { code: string; retryable: boolean; tokensIn?: number; tokensOut?: number },
  ) {
    super(message);
    this.name = 'LlmExtractionError';
    this.code = options.code;
    this.retryable = options.retryable;
    this.tokensIn = options.tokensIn ?? 0;
    this.tokensOut = options.tokensOut ?? 0;
  }
}
