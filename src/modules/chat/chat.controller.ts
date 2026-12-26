import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { appLogger } from '../../common/app-logger';
import {
  SupabaseAuthGuard,
  SupabaseAuthenticatedRequest,
} from '../auth/supabase-auth.guard';
import { toChatErrorFrame } from './chat.errors';
import { ChatService } from './chat.service';
import {
  ChatPageQueryDto,
  CreateChatDto,
  CreateChatMessageDto,
  UpdateChatDto,
} from './dto/chat.dto';
import { openEventStream } from '../../common/sse-response';

@Controller('api/chats')
@UseGuards(SupabaseAuthGuard)
export class ChatController {
  constructor(private readonly chatService: ChatService) {}

  @Get()
  list(
    @Req() request: SupabaseAuthenticatedRequest,
    @Query() query: ChatPageQueryDto,
  ) {
    return this.chatService.list(request, query);
  }

  @Post()
  create(
    @Req() request: SupabaseAuthenticatedRequest,
    @Body() dto: CreateChatDto,
  ) {
    return this.chatService.create(request, request.auth!, dto);
  }

  @Get(':id')
  get(
    @Req() request: SupabaseAuthenticatedRequest,
    @Param('id') id: string,
    @Query() query: ChatPageQueryDto,
  ) {
    return this.chatService.get(request, id, query);
  }

  @Patch(':id')
  update(
    @Req() request: SupabaseAuthenticatedRequest,
    @Param('id') id: string,
    @Body() dto: UpdateChatDto,
  ) {
    return this.chatService.update(request, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @Req() request: SupabaseAuthenticatedRequest,
    @Param('id') id: string,
  ) {
    await this.chatService.delete(request, id);
  }

  @Get(':id/messages')
  messages(
    @Req() request: SupabaseAuthenticatedRequest,
    @Param('id') id: string,
    @Query() query: ChatPageQueryDto,
  ) {
    return this.chatService.listMessages(request, id, query);
  }

  @Post(':id/messages/stream')
  async streamMessage(
    @Req() request: SupabaseAuthenticatedRequest,
    @Param('id') id: string,
    @Body() dto: CreateChatMessageDto,
    @Res() response: Response,
  ) {
    const stream = openEventStream(response);

    const startedAt = request.requestStartedAt ?? Date.now();
    let model: string | undefined = dto.model;
    const trace = {
      requestId: request.requestId,
      chatId: id,
      runId: dto.runId,
      hasParent: Boolean(dto.parentMessageId),
    };
    appLogger.info({ event: 'chat.send.start', ...trace, model, durationMs: Date.now() - startedAt });
    let failureCode: string | undefined;
    let done = false;
    try {
      for await (const event of this.chatService.streamMessage(
        id,
        dto,
        request,
        request.auth!,
        stream.signal,
      )) {
        if (event.type === 'meta') model = event.model;
        await stream.send(event);
        if (event.type === 'done') done = true;
      }
    } catch (error) {
      if (!stream.signal.aborted) {
        const frame = toChatErrorFrame(error);
        failureCode = frame.code;
        await stream.send(frame);
      }
    } finally {
      const timing = { ...trace, model, durationMs: Date.now() - startedAt };
      if (failureCode) {
        appLogger.error({ event: 'chat.stream.error', ...timing, code: failureCode });
      } else {
        appLogger.info({ event: done ? 'chat.stream.done' : 'chat.stream.cancel', ...timing });
      }
      stream.end();
    }
  }
}
