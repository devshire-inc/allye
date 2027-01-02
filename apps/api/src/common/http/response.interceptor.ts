import { CallHandler, ExecutionContext, Injectable, NestInterceptor, StreamableFile } from '@nestjs/common';
import { Request, Response } from 'express';
import { map } from 'rxjs/operators';

@Injectable()
export class ResponseEnvelopeInterceptor<T> implements NestInterceptor<T, any> {
  intercept(context: ExecutionContext, next: CallHandler<T>) {
    const now = Date.now();
    const ctx = context.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();

    // Skip envelope for SSE/streaming responses that manage the response manually.
    // When @Res() is used, headers are flushed before the pipe runs — wrapping
    // the undefined return value would break the stream.
    if (res.headersSent) {
      return next.handle();
    }

    return next.handle().pipe(
      map((data) => {
        // If the handler returned nothing (manual @Res() response), skip wrapping
        if (data === undefined) {
          return data;
        }
        // A file stream is the whole body: the framework pipes it to the response.
        if (data instanceof StreamableFile) {
          return data;
        }
        return {
          timestamp: new Date().toISOString(),
          requestId: (req as any).requestId,
          correlationId: (req as any).correlationId,
          path: req.url,
          durationMs: Date.now() - now,
          data,
        };
      }),
    );
  }
}


