import { Pool } from 'undici';
import {
  LlmExtractionError,
  type LlmCompletionRequest,
  type LlmCompletionResponse,
  type LlmProvider,
} from './types.js';

export interface OpenRouterClientOptions {
  apiKey: string;
  baseUrl?: string;
  siteUrl?: string;
  appName?: string;
  timeoutMs?: number;
  connections?: number;
}

interface OpenRouterChatResponse {
  model?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
  error?: {
    message?: string;
    code?: number | string;
  };
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

export class OpenRouterClient implements LlmProvider {
  private readonly pool: Pool;
  private readonly basePath: string;
  private readonly apiKey: string;
  private readonly siteUrl?: string;
  private readonly appName: string;
  private readonly timeoutMs: number;

  constructor(options: OpenRouterClientOptions) {
    if (!options.apiKey || options.apiKey.trim().length === 0) {
      throw new Error('OpenRouterClient requires a non-empty apiKey');
    }
    const parsedUrl = new URL(options.baseUrl ?? 'https://openrouter.ai/api/v1');
    this.pool = new Pool(`${parsedUrl.protocol}//${parsedUrl.host}`, {
      connections: options.connections ?? 32,
      keepAliveTimeout: 30_000,
    });
    this.basePath = parsedUrl.pathname.replace(/\/$/, '');
    this.apiKey = options.apiKey;
    this.siteUrl = options.siteUrl;
    this.appName = options.appName ?? 'Resume-Intake-Platform';
    this.timeoutMs = options.timeoutMs ?? 45_000;
  }

  async complete(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    try {
      return await this.sendCompletion(req);
    } catch (err: unknown) {
      const isFormatUnsupported =
        req.responseFormat !== undefined &&
        err instanceof LlmExtractionError &&
        (err.code === 'OPENROUTER_HTTP_400' || err.code === 'OPENROUTER_HTTP_422') &&
        /response_format|json_schema|structured|schema/i.test(err.message);

      if (isFormatUnsupported) {
        return this.sendCompletion({ ...req, responseFormat: undefined });
      }
      throw err;
    }
  }

  private async sendCompletion(req: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const payload = {
      model: req.model,
      messages: req.messages,
      temperature: req.temperature ?? 0,
      ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
      ...(req.responseFormat ? { response_format: req.responseFormat } : {}),
    };

    let statusCode: number;
    let bodyText: string;

    try {
      const response = await this.pool.request({
        path: `${this.basePath}/chat/completions`,
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          'content-type': 'application/json',
          'x-title': this.appName,
          ...(this.siteUrl ? { 'http-referer': this.siteUrl } : {}),
        },
        body: JSON.stringify(payload),
        headersTimeout: this.timeoutMs,
        bodyTimeout: this.timeoutMs,
      });
      statusCode = response.statusCode;
      bodyText = await response.body.text();
    } catch (err: unknown) {
      throw new LlmExtractionError(
        `OpenRouter network error: ${err instanceof Error ? err.message : String(err)}`,
        { code: 'OPENROUTER_NETWORK_ERROR', retryable: true },
      );
    }

    if (statusCode < 200 || statusCode >= 300) {
      const retryable = RETRYABLE_HTTP_STATUSES.has(statusCode);
      throw new LlmExtractionError(
        `OpenRouter HTTP ${statusCode}: ${bodyText.slice(0, 400)}`,
        {
          code: statusCode === 429 ? 'OPENROUTER_RATE_LIMIT' : `OPENROUTER_HTTP_${statusCode}`,
          retryable,
        },
      );
    }

    const data = JSON.parse(bodyText) as OpenRouterChatResponse;
    const content = data.choices?.[0]?.message?.content;
    if (!content) {
      throw new LlmExtractionError('OpenRouter returned empty message content', {
        code: 'OPENROUTER_EMPTY_RESPONSE',
        retryable: true,
      });
    }

    return {
      content,
      model: data.model ?? req.model,
      tokensIn: data.usage?.prompt_tokens ?? 0,
      tokensOut: data.usage?.completion_tokens ?? 0,
    };
  }

  async close(): Promise<void> {
    await this.pool.close();
  }
}
