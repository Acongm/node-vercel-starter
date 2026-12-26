import {
  BadRequestException,
  HttpException,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
import { Request } from 'express';
import {
  AiClient,
  ChatMessage,
  ChatSource,
} from '../../../adapters/ai/ai-client.interface';
import { searchWithTavily, formatWebSearchContext } from '../../../adapters/web-search/tavily.client';
import { extractChatRequestMeta } from '../../../common/chat-request-meta';
import { AI_CLIENT, APP_CONFIG, SITE_CONFIG } from '../../../common/tokens';
import { AppConfig } from '../../../config/app-config';
import { SiteConfig, getChatLimitPerDay } from '../../../config/site-config';
import { JwtAuthService } from '../../auth/jwt-auth.service';
import { AuthPrincipal } from '../../auth/roles';
import { ChatLogWriterService } from '../../chat-logs/chat-log-writer.service';
import { PlatformRuntimeConfigService } from '../../platform-config/platform-runtime-config.service';
import { RequestWithCaller } from '../ai-caller.guard';
import { ChatRateLimitService } from '../chat-rate-limit.service';
import { resolveEnableWebSearch } from '../../../common/chat-web-search-intent';
import { ChatV1Dto } from './chat-v1.dto';
import {
  prepareChatV1Messages,
  type ChatSettingsInjection,
} from './chat-v1.policy';

function requestIdOf(req?: Request): string | undefined {
  if (!req || !('requestId' in req)) return undefined;
  const value = req.requestId;
  return typeof value === 'string' ? value : undefined;
}

export type AiV1StreamEvent =
  | {
      type: 'meta';
      provider: string;
      model: string;
      conversationId?: string;
      enableThinking?: boolean;
      requestId?: string;
    }
  | { type: 'sources'; sources: ChatSource[] }
  | { type: 'thinking'; content: string }
  | { type: 'delta'; content: string }
  | {
      type: 'usage';
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
    }
  | { type: 'done' }
  | { type: 'error'; message: string };

@Injectable()
export class AiV1Service {
  constructor(
    @Inject(AI_CLIENT) private readonly aiClient: AiClient,
    @Inject(APP_CONFIG) private readonly appConfig: AppConfig,
    @Inject(SITE_CONFIG) private readonly siteConfig: SiteConfig,
    private readonly chatLogWriter: ChatLogWriterService,
    private readonly rateLimit: ChatRateLimitService,
    private readonly jwtAuth: JwtAuthService,
    @Optional() private readonly runtimeConfig?: PlatformRuntimeConfigService,
  ) {}

  async chat(
    dto: ChatV1Dto,
    req: Request,
    options: {
      skipRateLimit?: boolean;
      principal?: AuthPrincipal;
      endpoint?: string;
      skipLog?: boolean;
    } = {},
  ) {
    const principal =
      options.principal ||
      (options.skipRateLimit
        ? await this.jwtAuth.resolvePrincipal(req)
        : await this.enforceRateLimit(req));
    const prepared = this.withResolvedFlags(dto);
    const { messages, sources } = await this.prepare(prepared);
    const result = await this.aiClient.chat({
      model: prepared.model,
      messages,
      context: prepared.context,
      enableWebSearch: prepared.enableWebSearch,
      enableThinking: prepared.enableThinking,
      maxTokens: dto.maxTokens,
    });
    const response = {
      ...result,
      sources: sources.length ? sources : result.sources,
      conversationId:
        dto.conversationId || extractChatRequestMeta(req).conversationId,
      requestId: requestIdOf(req),
    };

    if (!options.skipLog) {
      await this.chatLogWriter.logFromRequest(req, {
        endpoint: options.endpoint || '/api/ai/v1/chat',
        dto,
        assistantMessage: response.message,
        thinking: response.thinking,
        provider: response.provider,
        model: response.model,
        sources: response.sources,
        userId: principal.userId,
        promptTokens: response.usage?.promptTokens,
        completionTokens: response.usage?.completionTokens,
        totalTokens: response.usage?.totalTokens,
      });
    }

    return response;
  }

  async *stream(
    dto: ChatV1Dto,
    options: {
      signal?: AbortSignal;
      principal?: AuthPrincipal;
      settings?: ChatSettingsInjection;
      requestId?: string;
    } = {},
  ): AsyncGenerator<AiV1StreamEvent> {
    // __CUSTOM__TAG__ 仅持久会话带入已校验的账号设置，显式单轮选择始终优先。
    const model = dto.model ?? options.settings?.defaultModel;
    const prepared = this.withResolvedFlags(dto, model);
    const { messages, sources } = await this.prepare(prepared, options.settings);
    const stream = this.aiClient.streamChat({
      model,
      messages,
      context: prepared.context,
      enableWebSearch: prepared.enableWebSearch,
      enableThinking: prepared.enableThinking,
      maxTokens: dto.maxTokens,
      signal: options.signal,
    });
    for await (const event of stream) {
      if (event.type === 'meta') {
        yield {
          ...event,
          conversationId: prepared.conversationId,
          enableThinking: prepared.enableThinking,
          requestId: options.requestId,
        };
        if (sources.length) yield { type: 'sources', sources };
      } else {
        yield event;
      }
    }
  }

  async enforceRateLimit(
    req: RequestWithCaller,
    principal?: AuthPrincipal,
  ): Promise<AuthPrincipal> {
    const verified = principal ?? (await this.jwtAuth.resolvePrincipal(req));
    const meta = extractChatRequestMeta(req);
    const limit = getChatLimitPerDay(this.siteConfig, verified.tier);
    const serviceCaller = req.resolvedCaller;
    const decision = await this.rateLimit.consume({
      tier: verified.tier,
      userId: verified.userId,
      clientId: meta.clientId,
      serviceId:
        serviceCaller?.kind === 'service' ? serviceCaller.callerId : undefined,
      limit,
    });

    if (!decision.allowed) {
      throw new HttpException(
        {
          code: 'CHAT_RATE_LIMIT',
          message: `Daily chat limit exceeded (${decision.limit}/day for ${decision.tier}).`,
          limit: decision.limit,
          remaining: 0,
          resetAt: decision.resetAt,
          tier: decision.tier,
        },
        429,
      );
    }

    return verified;
  }

  private withResolvedFlags(dto: ChatV1Dto, model: string | undefined = dto.model): ChatV1Dto {
    const prompt =
      dto.prompt ||
      [...(dto.messages ?? [])]
        .reverse()
        .find((message) => message.role === 'user')?.content;
    let enableThinking = dto.enableThinking ?? true;
    if (model === 'deepseek-v4-pro') enableThinking = true;
    if (model === 'deepseek-flash' || model === 'deepseek-v4-flash') enableThinking = false;
    return {
      ...dto,
      enableWebSearch: resolveEnableWebSearch(dto.enableWebSearch, prompt),
      enableThinking,
    };
  }

  private async prepare(dto: ChatV1Dto, settings?: ChatSettingsInjection) {
    const messages = prepareChatV1Messages(dto, settings);
    if (!messages.some((message) => message.role === 'user')) {
      throw new BadRequestException('Provide prompt or messages.');
    }
    const searchResult = await this.search(dto, messages);
    const sources = searchResult.sources;
    if (dto.enableWebSearch) {
      messages[0] = {
        ...messages[0],
        content: `${messages[0].content}\n\n${formatWebSearchContext(searchResult)}`,
      };
    } else if (sources.length) {
      messages[0] = {
        ...messages[0],
        content: `${messages[0].content}\n\n${formatWebSearchContext(searchResult)}`,
      };
    }
    return { messages, sources };
  }

  private async search(
    dto: ChatV1Dto,
    messages: ChatMessage[],
  ): Promise<Awaited<ReturnType<typeof searchWithTavily>>> {
    if (!dto.enableWebSearch || this.appConfig.ai.provider === 'mock') {
      return { sources: [] };
    }
    const apiKey = await this.resolveWebSearchApiKey();
    if (!apiKey) {
      return { sources: [] };
    }
    const query = [...messages]
      .reverse()
      .find((message) => message.role === 'user')
      ?.content.trim();
    return query ? searchWithTavily(query, apiKey) : { sources: [] };
  }

  private async resolveWebSearchApiKey(): Promise<string | undefined> {
    const envKey = this.appConfig.ai.webSearchApiKey?.trim();
    if (!this.runtimeConfig) {
      return envKey;
    }
    const key = await this.runtimeConfig.getWebSearchApiKey({ force: true });
    return key || envKey;
  }
}
