import { ExecutionContext, Inject, Injectable } from "@nestjs/common";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import {
  I18N_LOADER_OPTIONS,
  I18nLoader,
  I18nOptions,
  I18nResolver,
  I18nTranslation,
} from "nestjs-i18n";
import { SupportedLanguage } from "../common/enums/supported-language.enum.js";

const LANGUAGES: string[] = Object.values(SupportedLanguage);

/**
 * One JSON file per language (ALY-306 D-01). The library's `I18nJsonLoader` reads one folder per language and
 * finds none here. A missing or broken file stops the start of the API (AC-04).
 */
@Injectable()
export class LocaleFileLoader extends I18nLoader {
  constructor(@Inject(I18N_LOADER_OPTIONS) private readonly options: { path: string }) {
    super();
  }

  async languages(): Promise<string[]> {
    return LANGUAGES;
  }

  async load(): Promise<I18nTranslation> {
    const entries = await Promise.all(
      LANGUAGES.map(async (language) => {
        const file = path.join(this.options.path, `${language}.json`);
        try {
          return [language, JSON.parse(await readFile(file, "utf8")) as I18nTranslation] as const;
        } catch (error) {
          throw new Error(`Cannot load the translation file ${file}: ${(error as Error).message}`);
        }
      }),
    );
    return Object.fromEntries(entries);
  }
}

/**
 * `?lang=` counts only when it is exactly one supported language (ALY-306 D-03). The library's `QueryResolver`
 * passes any value on, and `translate` recurses once per "-" in it.
 */
@Injectable()
export class SupportedLanguageQueryResolver implements I18nResolver {
  resolve(context: ExecutionContext): string | undefined {
    const lang: unknown = context.switchToHttp().getRequest().query?.lang;
    return typeof lang === "string" && LANGUAGES.includes(lang) ? lang : undefined;
  }
}

/**
 * The only options of `I18nModule`, for the API and for the tests that start its modules (ALY-306 D-02).
 * The browser's `Accept-Language` is left out on purpose: the screens are in English only, so the messages are
 * too, unless the request asks with `?lang=` (D-07).
 */
export const i18nOptions: I18nOptions = {
  fallbackLanguage: SupportedLanguage.EN_US,
  loader: LocaleFileLoader,
  loaderOptions: { path: path.join(process.cwd(), "src/i18n/locales") },
  resolvers: [SupportedLanguageQueryResolver],
};
