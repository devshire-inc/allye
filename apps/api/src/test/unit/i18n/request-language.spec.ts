import { Controller, Get, Injectable } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { I18nModule, I18nService } from 'nestjs-i18n';
import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { applyRequestDefaults } from '../../../config/request-defaults.js';
import { SupportedLanguage } from '../../../common/enums/supported-language.enum.js';
import { CurrentLanguage } from '../../../i18n/decorators/language.decorator.js';
import { i18nOptions } from '../../../i18n/i18n.options.js';

const TEXT = {
  'en-US': 'Invalid email or password',
  'pt-BR': 'Email ou senha inválidos',
  'es-ES': 'Correo electrónico o contraseña inválidos',
} as const;

/** Translates without giving a language, as most services do. */
@Injectable()
class Greeting {
  constructor(private readonly i18n: I18nService) {}

  text(): string {
    return this.i18n.translate('auth.login.invalid_credentials');
  }
}

@Controller('probe')
class ProbeController {
  constructor(private readonly greeting: Greeting) {}

  @Get()
  probe(@CurrentLanguage() lang: string) {
    return { lang, message: this.greeting.text() };
  }
}

describe('language of the request (ALY-306)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [I18nModule.forRoot(i18nOptions)],
      controllers: [ProbeController],
      providers: [Greeting],
    }).compile();
    app = module.createNestApplication<NestExpressApplication>({ logger: false });
    applyRequestDefaults(app);
    await app.init();
  });

  afterAll(() => app.close());

  it.each<[string, string, string | undefined, keyof typeof TEXT]>([
    ['nothing', '', undefined, 'en-US'],
    ['a browser in Portuguese (D-07)', '', 'pt-BR,pt;q=0.9', 'en-US'],
    ['?lang=pt-BR', '?lang=pt-BR', undefined, 'pt-BR'],
    ['?lang=es-ES over the header', '?lang=es-ES', 'pt-BR', 'es-ES'],
    ['?lang=en-US', '?lang=en-US', undefined, 'en-US'],
    ['?lang=fr-FR', '?lang=fr-FR', undefined, 'en-US'],
    ['?lang=debug', '?lang=debug', undefined, 'en-US'],
    ['an empty ?lang', '?lang=', undefined, 'en-US'],
    ['a repeated ?lang', '?lang=es-ES&lang=es-ES', undefined, 'en-US'],
    ['an object in ?lang', '?lang[a]=es-ES', undefined, 'en-US'],
    ['a very long ?lang', `?lang=${'a-'.repeat(4000)}`, undefined, 'en-US'],
  ])('answers %s', async (_case, query, header, lang) => {
    const call = request(app.getHttpServer()).get(`/probe${query}`);
    if (header) call.set('Accept-Language', header);

    const response = await call;

    expect({ status: response.status, body: response.body }).toEqual({ status: 200, body: { lang, message: TEXT[lang] } });
  });

  it('covers every supported language', () => {
    expect(Object.keys(TEXT).sort()).toEqual(Object.values(SupportedLanguage).sort());
  });

  // AC-04
  it.each<[string, string | undefined]>([
    ['is missing', undefined],
    ['is not valid JSON', '{ "auth": '],
  ])('does not start when a file %s, and names it', async (_case, content) => {
    const folder = mkdtempSync(join(tmpdir(), 'locales-'));
    writeFileSync(join(folder, 'en-US.json'), '{}');
    writeFileSync(join(folder, 'es-ES.json'), '{}');
    if (content !== undefined) writeFileSync(join(folder, 'pt-BR.json'), content);
    const module = await Test.createTestingModule({
      imports: [I18nModule.forRoot({ ...i18nOptions, loaderOptions: { path: folder } })],
    })
      .setLogger({ log: () => undefined, error: () => undefined, warn: () => undefined })
      .compile();

    await expect(module.init()).rejects.toThrow(join(folder, 'pt-BR.json'));

    rmSync(folder, { recursive: true, force: true });
  });
});
