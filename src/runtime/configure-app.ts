import { redirectConsole } from '../common/redirect-console';
import { json, NextFunction, Request, Response } from 'express';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { AppConfig } from '../config/app-config';
import { APP_CONFIG } from '../common/tokens';
import { HttpExceptionFilter } from '../common/http-exception.filter';
import { httpRequestLogMiddleware } from '../common/http-request-log.middleware';
import { initRequestLogSink } from '../common/request-log-sink';
import { requestIdMiddleware } from '../common/request-id.middleware';

export function configureApp(app: INestApplication) {
  const config = app.get<AppConfig>(APP_CONFIG);
  initRequestLogSink(config);

  app.enableCors({
    origin: (origin, callback) => {
      if (!origin || isAllowedOrigin(origin, config.corsOrigins)) {
        callback(null, true);
        return;
      }

      callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'content-type',
      'authorization',
      'x-request-id',
      'x-client-id',
      'x-call-source',
      'x-conversation-id',
      'x-api-secret',
      'x-service-id',
      'x-service-key',
    ],
    exposedHeaders: ['x-request-id'],
  });

  app.use(requestIdMiddleware);
  app.use(redirectConsole);
  // 私有资源可通过不同站点访问，禁止 CDN 或浏览器复用前一个账号的响应。
  app.use(['/api/notes', '/api/edu', '/api/life', '/api/admin', '/api/auth'], (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  });
  // 512 KiB 的笔记正文另有标题和版本等元数据。笔记和作业以外沿用 Nest 默认限制。
  const noteBody = json({ limit: '768kb' });
  // 作业包含压缩后的 JPEG 预览，不接受 PDF 原件。
  const homeworkBody = json({ limit: '530kb' });
  const defaultBody = json();
  app.use(function jsonParser(req: Request, res: Response, next: NextFunction) {
    if (/^\/api\/edu\/family\/homework(?:\/mac\/draft)?\/?$/.test(req.path)) {
      return homeworkBody(req, res, next);
    }
    const parse = /^\/api\/notes(?:\/|$)/.test(req.path) ? noteBody : defaultBody;
    parse(req, res, next);
  });
  app.use(httpRequestLogMiddleware);
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
}

function isAllowedOrigin(origin: string, allowedOrigins: string[]): boolean {
  return allowedOrigins.some((allowedOrigin) => {
    if (allowedOrigin === origin) {
      return true;
    }

    if (!allowedOrigin.includes('*')) {
      return false;
    }

    const pattern = allowedOrigin
      .split('*')
      .map((part) => escapeRegExp(part))
      .join('[^.]+');
    return new RegExp(`^${pattern}$`).test(origin);
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
