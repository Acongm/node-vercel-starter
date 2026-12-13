import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { ChatV1ContextDto } from '../../ai/v1/chat-v1.dto';

export class ChatPageQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsString()
  @Length(1, 1000)
  after?: string;

  /** Tail-first pagination: load messages older than this cursor. */
  @IsOptional()
  @IsString()
  @Length(1, 1000)
  before?: string;

  /** `desc` returns the latest page first (tail-first). Default `asc`. */
  @IsOptional()
  @IsIn(['asc', 'desc'])
  order?: 'asc' | 'desc';
}

export class CreateChatDto {
  @IsOptional()
  @IsString()
  @Length(1, 200)
  @Matches(/\S/, { message: 'title must contain non-whitespace characters' })
  title?: string;

  @IsOptional()
  @IsString()
  @Length(1, 512)
  pagePath?: string;

  @IsOptional()
  @IsString()
  @Length(1, 128)
  moduleKey?: string;

  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;
}

export class UpdateChatDto {
  // Omit a field to leave it unchanged. Null is not a valid update value.
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @Length(1, 200)
  @Matches(/\S/, { message: 'title must contain non-whitespace characters' })
  title?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @Length(1, 512)
  @Matches(/\S/, { message: 'pagePath must contain non-whitespace characters' })
  pagePath?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @Length(1, 128)
  @Matches(/\S/, { message: 'moduleKey must contain non-whitespace characters' })
  moduleKey?: string;

  // Metadata uses replacement semantics when supplied; null is invalid.
  @ValidateIf((_, value) => value !== undefined)
  @IsObject()
  metadata?: Record<string, unknown>;
}

const CHAT_MODELS = ['deepseek-flash', 'deepseek-v4-pro'] as const;

export class CreateChatMessageDto {
  @IsString()
  @Length(1, 12000)
  @Matches(/\S/, { message: 'content must contain non-whitespace characters' })
  content!: string;

  /** Stable assistant-ui/local message id for retry idempotency. */
  @IsOptional()
  @IsString()
  @Length(1, 200)
  @Matches(/\S/, { message: 'clientMessageId must contain non-whitespace characters' })
  clientMessageId?: string;

  /**
   * Previous message reference for branching. May be either a server message
   * UUID returned by the API or a stable clientMessageId known to this chat.
   */
  @IsOptional()
  @IsString()
  @Length(1, 200)
  @Matches(/\S/, { message: 'parentMessageId must contain non-whitespace characters' })
  parentMessageId?: string;

  /** Stable assistant-ui id for the assistant message produced by this run. */
  @IsOptional()
  @IsString()
  @Length(1, 200)
  @Matches(/\S/, { message: 'assistantMessageId must contain non-whitespace characters' })
  assistantMessageId?: string;

  /** One UUID per model run. Reuse it only when retrying the same request. */
  @IsOptional()
  @IsUUID('4')
  runId?: string;

  @IsOptional()
  @IsBoolean()
  enableWebSearch?: boolean;

  /** 仅作用于本次会话请求，不修改账号或服务端默认模型。 */
  @IsOptional()
  @IsIn(CHAT_MODELS)
  model?: (typeof CHAT_MODELS)[number];

  @IsOptional()
  @IsBoolean()
  enableThinking?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(8192)
  maxTokens?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => ChatV1ContextDto)
  context?: ChatV1ContextDto;
}
