import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { appLogger } from './common/app-logger';
import { AppModule } from './app.module';
import { configureApp } from './runtime/configure-app';

let cachedServer: ReturnType<NestExpressApplication['getHttpAdapter']> extends infer T
  ? T extends { getInstance(): infer U }
    ? U
    : never
  : never;

export async function createVercelHandler() {
  if (!cachedServer) {
    const app = await NestFactory.create<NestExpressApplication>(AppModule, {
      logger: ['error', 'warn', 'log'],
    });
    configureApp(app);
    app.useStaticAssets(join(process.cwd(), 'public'));
    await app.init();
    appLogger.info({ event: 'app.start', runtime: 'vercel' });
    cachedServer = app.getHttpAdapter().getInstance();
  }

  return cachedServer;
}
