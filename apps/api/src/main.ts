import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { HttpAdapterHost } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { RequestAbortedFilter } from './common/request-aborted.filter';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableCors();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.useGlobalFilters(new RequestAbortedFilter(app.get(HttpAdapterHost)));

  const docConfig = new DocumentBuilder()
    .setTitle('Book OCR to Markdown API')
    .setDescription('Runtime VLM detection with llama.cpp OpenAI-compatible API')
    .setVersion('2.0.0')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, docConfig);
  SwaggerModule.setup('/docs', app, document);

  await app.listen(4000);
  const server = app.getHttpServer();
  server.requestTimeout = 3 * 60 * 60 * 1000;
  server.headersTimeout = 3 * 60 * 60 * 1000 + 60 * 1000;
}

bootstrap();
