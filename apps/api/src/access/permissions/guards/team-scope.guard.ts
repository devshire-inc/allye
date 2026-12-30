import {
  Injectable,
  CanActivate,
  ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ClientModule, ModuleAction } from '@prisma/client';
import { TEAM_SCOPE_KEY } from '../decorators/team-scope.decorator.js';
import { PermissionsService } from '../permissions.service.js';
import { apiError } from '../../../common/http/api-error.js';

@Injectable()
export class TeamScopeGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    private permissionsService: PermissionsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const module = this.reflector.get<ClientModule>(TEAM_SCOPE_KEY, context.getHandler());
    if (!module) return true;
    // ALY-15: the Projects services decide team access (TEAM_NOT_MEMBER / entity 404). Every other module keeps
    // the active-team rule.
    if (module === ClientModule.projects) return true;

    const req = context.switchToHttp().getRequest();
    const { userId, tenantId, teamId: userTeamId, teamIds } = req.user;
    const userTeamIds: string[] = teamIds || (userTeamId ? [userTeamId] : []);

    // Extract team_id from body > query > params (supports teamId and team_id)
    const targetTeamId =
      req.body?.team_id ||
      req.query?.team_id ||
      req.params?.team_id ||
      req.params?.teamId;

    // No target or user is member of target team -> ok
    if (!targetTeamId || userTeamIds.includes(targetTeamId)) return true;

    // Different team -> delegate to canAccessTeamResource
    const action = this.resolveAction(req.method);
    const canAccess = await this.permissionsService.canAccessTeamResource(
      userId,
      tenantId,
      module,
      action,
      targetTeamId,
      userTeamId,
    );

    if (!canAccess) {
      throw apiError(
        'FORBIDDEN_TEAM',
        'MANAGE permission required to operate on other teams',
        { module, action, team_id: targetTeamId, required: `${module}:manage` },
      );
    }
    return true;
  }

  private resolveAction(method: string): ModuleAction {
    const map: Record<string, ModuleAction> = {
      GET: ModuleAction.select,
      POST: ModuleAction.insert,
      PATCH: ModuleAction.update,
      PUT: ModuleAction.update,
      DELETE: ModuleAction.delete,
    };
    return map[method] || ModuleAction.select;
  }
}
