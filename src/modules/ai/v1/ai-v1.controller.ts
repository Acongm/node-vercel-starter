import { Body, Controller, Post, Req, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { ChatLogWriterService } from '../../chat-logs/chat-log-writer.service';
import { AiV1Service } from './ai-v1.service';
import { AiCallerGuard, RequestWithCaller } from '../ai-caller.guard';
import { ChatV1Dto } from './chat-v1.dto';
import { openEventStream } from '../../../common/sse-response';

@Controller('api/ai/v1')
@UseGuards(AiCallerGuard)
export class AiV1Controller {
  constructor(
    private readonly aiV1Service: AiV1Service,
    private readonly chatLogWriter: ChatLogWriterService,
  ) {}

  @Post('chat')
  chat(@Body() dto: ChatV1Dto, @Req() req: RequestWithCaller) {
    return this.aiV1Service.chat(dto, req);
  }

  @Post('chat/stream')
  async stream(
    @Body() dto: ChatV1Dto,
    @Req() req: RequestWithCaller,
    @Res() response: Response,
  ) {
    const principal = await this.aiV1Service.enforceRateLimit(req);
    const stream = openEventStream(response);

    let provider = '';
    let model = '';
    let assistantMessage = '';
    let thinking = '';
    let promptTokens: number | undefined;
    let completionTokens: number | undefined;
    let totalTokens: number | undefined;

    try {
      for await (const event of this.aiV1Service.stream(dto, {
        signal: stream.signal,
        principal,
        requestId: req.requestId,
      })) {
        if (event.type === 'meta') {
          provider = event.provider;
          model = event.model;
        }
        if (event.type === 'thinking' && event.content) {
          thinking += event.content;
        }
        if (event.type === 'delta' && event.content) {
          assistantMessage += event.content;
        }
        if (event.type === 'usage') {
          promptTokens = event.promptTokens;
          completionTokens = event.completionTokens;
          totalTokens = event.totalTokens;
        }

        await stream.send(event);
      }
    } catch (error) {
      if (!stream.signal.aborted) {
        await stream.send({
          type: 'error',
          message: error instanceof Error ? error.message : 'AI stream failed.',
        });
      }
    } finally {
      stream.end();
      if (assistantMessage.trim()) {
        await this.chatLogWriter.logFromRequest(req, {
          endpoint: '/api/ai/v1/chat/stream',
          dto,
          assistantMessage,
          thinking: thinking || undefined,
          provider: provider || undefined,
          model: model || undefined,
          userId: principal.userId,
          promptTokens,
          completionTokens,
          totalTokens,
        });
      }

    }
  }
}
