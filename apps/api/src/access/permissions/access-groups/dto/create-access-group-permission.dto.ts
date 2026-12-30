import { ApiProperty } from "@nestjs/swagger";
import { IsEnum, IsNotEmpty } from "class-validator";

export enum ClientModule {
  SKILLS = "skills",
  DOCUMENTATION_ITEMS = "documentation_items",
  ACCESS_MANAGEMENT = "access_management",
  API_CATALOG = "api_catalog",
  AUDIT = "audit",
  ORGANIZATION = "organization",
  ANALYTICS = "analytics",
  PROJECTS = "projects",
  MEMORIES = "memories",
}

export enum ModuleAction {
  SELECT = "select",
  INSERT = "insert",
  UPDATE = "update",
  DELETE = "delete",
  EXPORT = "export",
  IMPORT = "import",
  MANAGE = "manage",
}

export class CreateAccessGroupPermissionDto {
  @ApiProperty({
    description: "Module for which the permission applies",
    enum: ClientModule,
    example: ClientModule.ACCESS_MANAGEMENT,
  })
  @IsEnum(ClientModule)
  @IsNotEmpty()
  module!: ClientModule;

  @ApiProperty({
    description: "Action allowed on the module",
    enum: ModuleAction,
    example: ModuleAction.SELECT,
  })
  @IsEnum(ModuleAction)
  @IsNotEmpty()
  action!: ModuleAction;
}
