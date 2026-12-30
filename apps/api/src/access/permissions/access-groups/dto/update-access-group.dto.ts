import { ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsIn, ValidateBy, ValidateIf } from 'class-validator';
import { PartialType } from '@nestjs/swagger';
import { CreateAccessGroupDto } from './create-access-group.dto.js';
import { ClientModule, ModuleAction } from './create-access-group-permission.dto.js';

/** Every "module:action" pair a group can hold. */
const KNOWN_PERMISSIONS: readonly string[] = Object.values(ClientModule).flatMap((module) =>
  Object.values(ModuleAction).map((action) => `${module}:${action}`),
);

/** @ArrayUnique in linear time. */
const ArrayUniqueLinear = () =>
  ValidateBy({
    name: 'arrayUnique',
    validator: {
      validate: (value: unknown) => Array.isArray(value) && new Set(value).size === value.length,
      defaultMessage: () => 'permissions must not repeat an entry',
    },
  });

export class UpdateAccessGroupDto extends PartialType(CreateAccessGroupDto) {
  @ApiPropertyOptional({
    description: 'List of permissions in the format "module:action"',
    example: ['access_management:select', 'projects:insert', 'memories:manage'],
    enum: KNOWN_PERMISSIONS,
    isArray: true,
  })
  // Only an absent list is "not sent": @IsOptional would also let null through (ALY-300).
  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(KNOWN_PERMISSIONS.length)
  @ArrayUniqueLinear()
  // The message is fixed so that a refused entry is never echoed back.
  @IsIn(KNOWN_PERMISSIONS, { each: true, message: 'permissions must contain only known "module:action" pairs' })
  permissions?: string[];
}
