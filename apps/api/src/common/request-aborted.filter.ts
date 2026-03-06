import { ArgumentsHost, Catch, Logger } from '@nestjs/common';
import { BaseExceptionFilter, HttpAdapterHost } from '@nestjs/core';

@Catch()
export class RequestAbortedFilter extends BaseExceptionFilter {
  private readonly logger = new Logger(RequestAbortedFilter.name);

  constructor(adapterHost: HttpAdapterHost) {
    super(adapterHost.httpAdapter);
  }

  override catch(exception: unknown, host: ArgumentsHost) {
    if (this.isRequestAborted(exception)) {
      const ctx = host.switchToHttp();
      const request = ctx.getRequest<Request & { originalUrl?: string; method?: string; headers?: Record<string, string | string[] | undefined> }>();
      const response = ctx.getResponse();
      const contentLength = request.headers?.['content-length'];

      this.logger.warn(
        [
          'Upload request aborted before completion',
          request.method,
          request.originalUrl ?? '',
          `content-length=${Array.isArray(contentLength) ? contentLength[0] : contentLength ?? 'unknown'}`
        ].join(' ')
      );

      if (!response.headersSent) {
        response.status(408).json({
          statusCode: 408,
          message: 'Upload interrupted before completion. Retry the upload and check proxy or client timeout limits.'
        });
      }
      return;
    }

    super.catch(exception, host);
  }

  private isRequestAborted(exception: unknown) {
    return exception instanceof Error && exception.message === 'Request aborted';
  }
}
