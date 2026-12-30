import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsEnum, IsBoolean, IsOptional } from "class-validator";
import { ClientModule, ModuleAction } from "@prisma/client";

export class AddPermissionDto {
  @ApiProperty({
    description: "Módulo do sistema",
    enum: ClientModule,
  })
  @IsEnum(ClientModule)
  module!: ClientModule;

  @ApiProperty({
    description: "Ação permitida no módulo",
    enum: ModuleAction,
    example: ModuleAction.select,
  })
  @IsEnum(ModuleAction)
  action!: ModuleAction;

  @ApiPropertyOptional({
    description: "Se a permissão está habilitada",
    example: true,
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  isGranted?: boolean = true;
}
