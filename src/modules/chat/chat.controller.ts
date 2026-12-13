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
import { RequestWithId } from '../../common/request-id.middleware';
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

    const requestId = (request as RequestWithId).requestId;
    const userId = request.auth?.userId;
    const startedAt = Date.now();
    appLogger.info({
      event: 'chat.send.start',
      requestId,
      chatId: id,
      userId,
      clientMessageId: dto.clientMessageId,
      runId: dto.runId,
    });

    try {
      for await (const event of this.chatService.streamMessage(
        id,
        dto,
        request,
        request.auth!,
        stream.signal,
      )) {
        await stream.send(event);
      }

      if (stream.signal.aborted) {
        appLogger.info({
          event: 'chat.stream.cancel',
          requestId,
          chatId: id,
          userId,
          runId: dto.runId,
          durationMs: Date.now() - startedAt,
        });
      } else {
        appLogger.info({
          event: 'chat.stream.done',
          requestId,
          chatId: id,
          userId,
          runId: dto.runId,
          durationMs: Date.now() - startedAt,
        });
      }
    } catch (error) {
      if (stream.signal.aborted) {
        appLogger.info({
          event: 'chat.stream.cancel',
          requestId,
          chatId: id,
          userId,
          runId: dto.runId,
          durationMs: Date.now() - startedAt,
        });
      } else {
        appLogger.error({
          event: 'chat.stream.error',
          requestId,
          chatId: id,
          userId,
          runId: dto.runId,
          durationMs: Date.now() - startedAt,
          message: error instanceof Error ? error.message : 'Chat stream failed',
        });
        await stream.send(toChatErrorFrame(error));
      }
    } finally {
      stream.end();
    }
  }
}
