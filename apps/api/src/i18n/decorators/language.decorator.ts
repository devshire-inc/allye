import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { I18nContext } from 'nestjs-i18n';
import { SupportedLanguage } from '../../common/enums/supported-language.enum.js';

/** The language the library chose for the request (ALY-306 D-04). */
export const CurrentLanguage = createParamDecorator(
  (data: unknown, ctx: ExecutionContext) => I18nContext.current(ctx)?.lang ?? SupportedLanguage.EN_US,
);
