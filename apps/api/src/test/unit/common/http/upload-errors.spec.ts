import { Controller, INestApplication, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';

@Controller('upload')
class UploadController {
  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 } }))
  upload(@UploadedFile() file: { size: number }) {
    return { size: file.size };
  }
}

describe('upload errors of the installed multer', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = (await Test.createTestingModule({ controllers: [UploadController] }).compile()).createNestApplication();
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterAll(() => app.close());

  const send = (field: string, content: string) => request(app.getHttpServer()).post('/upload').attach(field, Buffer.from(content), 'a.json');

  it('answers 400 for a wrong file field, 413 for a large file and accepts a good one', async () => {
    expect((await send('other', 'x')).status).toBe(400);
    expect((await send('file', 'x'.repeat(11))).status).toBe(413);
    expect((await send('file', 'x')).body).toEqual({ size: 1 });
  });
});
