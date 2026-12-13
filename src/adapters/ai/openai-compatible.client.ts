import { createParser } from 'eventsource-parser';
import { z } from 'zod';
import { HttpException } from '@nestjs/common';
import {
  AiChatInput,
  AiChatResult,
  AiClient,
  AiProviderRuntimeConfig,
  AiStreamEvent,
  OpenAiChatCompletionRequest,
  OpenAiChatCompletionResponse,
  SummaryInput,
  SummaryResult,
} from './ai-client.interface';
import { parseSummaryResponse } from './summary.parser';
import { SUMMARY_SYSTEM_PROMPT } from './summary.prompt';
import {
  createThinkSplitState,
  flushThinkSplit,
  reasoningFromDelta,
  splitThinkDelta,
} from './think-text';

const streamChunk = z.object({
  choices: z.array(z.object({
    delta: z.object({
      reasoning_content: z.string().nullish(),
      content: z.string().nullish(),
      reasoning: z.string().nullish(),
      thinking: z.string().nullish(),
      thought: z.string().nullish(),
    }).nullish(),
    finish_reason: z.string().nullish(),
  })).optional(),
  usage: z.object({
    prompt_tokens: z.number().optional(),
    completion_tokens: z.number().optional(),
    total_tokens: z.number().optional(),
  }).nullish(),
  error: z.object({ message: z.string().optional() }).nullish(),
});

const MAX_SUMMARY_CONTENT_LENGTH = 3000;
const MAX_CHAT_MAX_TOKENS = 8192;

function messagesFor(input: AiChatInput) {
  return input.messages && input.messages.length > 0
    ? input.messages
    : [{ role: 'user' as const, content: input.prompt || '' }];
}

function resolveMaxTokens(input: AiChatInput, config: AiProviderRuntimeConfig): number {
  const fallback = input.enableThinking
    ? config.thinkingMaxTokens
    : config.maxTokensDefault;
  const requested = input.maxTokens ?? fallback;
  const ceiling = Math.max(
    config.maxTokensDefault,
    config.thinkingMaxTokens,
    MAX_CHAT_MAX_TOKENS,
  );
  return Math.min(Math.max(1, Math.floor(requested)), ceiling);
}

function thinkingPayload(enableThinking?: boolean) {
  return {
    thinking: { type: enableThinking ? 'enabled' : 'disabled' },
    enable_thinking: Boolean(enableThinking),
  };
}

function streamText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export class OpenAiCompatibleClient implements AiClient {
  constructor(private readonly config: AiProviderRuntimeConfig) {}

  async chat(input: AiChatInput): Promise<AiChatResult> {
    if (!this.config.apiKey) {
      throw new Error('AI_API_KEY is required for AI_PROVIDER=openai or custom.');
    }

    const json = (await this.createChatCompletion({
      model: this.config.model,
      messages: messagesFor(input),
      max_tokens: resolveMaxTokens(input, this.config),
      ...thinkingPayload(input.enableThinking),
    })) as {
      choices?: Array<{
        message?: {
          content?: string;
          reasoning_content?: string;
          reasoning?: string;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
    };

    const message = json.choices?.[0]?.message;
    const thinking =
      streamText(message?.reasoning_content) ||
      streamText(message?.reasoning) ||
      undefined;

    return {
      provider: this.config.provider,
      model: this.config.model,
      message: streamText(message?.content),
      thinking,
      usage: json.usage
        ? {
            promptTokens: json.usage.prompt_tokens || 0,
            completionTokens: json.usage.completion_tokens || 0,
            totalTokens: json.usage.total_tokens || 0,
          }
        : undefined,
    };
  }

  async *streamChat(input: AiChatInput): AsyncIterable<AiStreamEvent> {
    if (!this.config.apiKey) {
      throw new Error('AI_API_KEY is required for AI_PROVIDER=openai or custom.');
    }

    const model = input.model ?? this.config.model;
    yield { type: 'meta', provider: this.config.provider, model };
    const response = await fetch(`${this.config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: messagesFor(input),
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: resolveMaxTokens(input, this.config),
        ...(model.startsWith('deepseek-')
          ? { thinking: { type: input.enableThinking ? 'enabled' : 'disabled' } }
          : thinkingPayload(input.enableThinking)),
      }),
      signal: input.signal,
    });

    if (!response.ok) {
      const text = await response.text();
      throw new HttpException(
        `AI provider failed with ${response.status}: ${text.slice(0, 300)}`,
        response.status,
      );
    }
    if (!response.body) {
      throw new Error('AI provider returned an empty stream.');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const thinkState = createThinkSplitState();
    const frames: string[] = [];
    const parser = createParser({
      onEvent: ({ data }) => frames.push(data),
      onError(error) { throw error; },
    });

    try {
      while (true) {
        const { value, done } = await reader.read();
        parser.feed(decoder.decode(value, { stream: !done }));
        for (const data of frames) {
          if (data.trim() === '[DONE]') {
            const tail = flushThinkSplit(thinkState);
            if (tail.thinking) yield { type: 'thinking', content: tail.thinking };
            if (tail.text) yield { type: 'delta', content: tail.text };
            yield { type: 'done' };
            return;
          }
          const chunk = streamChunk.parse(JSON.parse(data));
          if (chunk.error) throw new Error(chunk.error.message || 'AI provider stream failed.');
          const choice = chunk.choices?.[0];
          if (choice?.finish_reason && choice.finish_reason !== 'stop') {
            throw new Error('AI provider stopped early: ' + choice.finish_reason);
          }
          const delta = choice?.delta;
          const tagged = splitThinkDelta(streamText(delta?.content), thinkState);
          const thinking = reasoningFromDelta(delta ?? {}) || tagged.thinking;
          if (thinking) yield { type: 'thinking', content: thinking };
          if (tagged.text) yield { type: 'delta', content: tagged.text };
          if (chunk.usage) {
            yield {
              type: 'usage',
              promptTokens: chunk.usage.prompt_tokens ?? 0,
              completionTokens: chunk.usage.completion_tokens ?? 0,
              totalTokens: chunk.usage.total_tokens ?? 0,
            };
          }
        }
        frames.length = 0;
        if (done) throw new Error('AI provider stream ended without [DONE].');
      }
    } finally {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  async generateSummary(input: SummaryInput): Promise<SummaryResult> {
    if (!this.config.apiKey) {
      throw new Error('AI_API_KEY is required for AI_PROVIDER=openai or custom.');
    }

    const content = input.content.slice(0, MAX_SUMMARY_CONTENT_LENGTH);
    const json = (await this.createChatCompletion({
      model: this.config.model,
      messages: [
        { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
        {
          role: 'user',
          content: `文档标题：${input.title}\n文档路径：${input.path}\n\n${content}`,
        },
      ],
    })) as {
      choices?: Array<{ message?: { content?: string } }>;
    };

    const raw = json.choices?.[0]?.message?.content || '';
    return parseSummaryResponse(raw);
  }

  async createChatCompletion(
    input: OpenAiChatCompletionRequest,
  ): Promise<OpenAiChatCompletionResponse> {
    if (!this.config.apiKey) {
      throw new Error('AI_API_KEY is required for AI_PROVIDER=openai or custom.');
    }

    const response = await fetch(`${this.config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        ...input,
        model: input.model || this.config.model,
      }),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new HttpException(
        `AI provider failed with ${response.status}: ${text.slice(0, 300)}`,
        response.status,
      );
    }

    return (await response.json()) as OpenAiChatCompletionResponse;
  }
}
