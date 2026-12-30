import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsNotEmpty } from 'class-validator';
import { SupportedLanguage } from '../../../common/enums/supported-language.enum.js';

export class UpdateLanguageDto {
  @ApiProperty({ 
    description: 'User preferred language', 
    enum: SupportedLanguage,
    example: SupportedLanguage.EN_US
  })
  @IsEnum(SupportedLanguage, { message: 'Language must be one of: en-US, es-ES, pt-BR' })
  @IsNotEmpty({ message: 'Language is required' })
  language!: SupportedLanguage;
}
