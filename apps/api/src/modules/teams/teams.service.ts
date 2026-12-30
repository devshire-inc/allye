import {
  Injectable,
  NotFoundException,
  ConflictException,
} from "@nestjs/common";
import { I18nService } from "nestjs-i18n";
import { PlanLimitsService } from "../../common/plan-limits/plan-limits.service.js";
import { PLAN_FEATURES } from "../../common/plan-limits/plan-limits.constants.js";
import { invalidateUserContext } from "../../common/cache/user-context.cache.js";
import { TeamsRepository } from "./infrastructure/teams.repository.js";
import { CreateTeamDto } from "./dto/create-team.dto.js";
import { UpdateTeamDto } from "./dto/update-team.dto.js";

@Injectable()
export class TeamsService {
  constructor(
    private readonly repository: TeamsRepository,
    private readonly i18n: I18nService,
    private readonly planLimits: PlanLimitsService,
  ) {}

  /** `creatorId`: the person who becomes the first member; the sign-up adds its own member and passes none. */
  async create(tenantId: string, dto: CreateTeamDto, creatorId?: string) {
    // Check if name already exists
    const existingName = await this.repository.findByName(tenantId, dto.name);
    if (existingName) {
      throw new ConflictException("teams.name_already_exists");
    }

    // Check if prefix already exists
    const existingPrefix = await this.repository.findByPrefix(
      tenantId,
      dto.prefix,
    );
    if (existingPrefix) {
      throw new ConflictException("teams.prefix_already_exists");
    }

    // Plan limit (ALY-342 BR-12): counted under the plan lock, in the transaction that creates the team.
    const team = await this.repository.createWithRoom(tenantId, dto, creatorId, (tx) =>
      this.planLimits.assertRoom(tx, { tenantId, feature: PLAN_FEATURES.MAX_TEAMS }),
    );
    if (creatorId) invalidateUserContext(creatorId);
    return team;
  }

  async getById(tenantId: string, id: string) {
    const team = await this.repository.findById(tenantId, id);
    if (!team) {
      throw new NotFoundException("teams.not_found");
    }
    return team;
  }

  async listSummary(tenantId: string) {
    return this.repository.listSummary(tenantId);
  }

  async list(tenantId: string) {
    return this.repository.list(tenantId);
  }

  async listAll(tenantId: string) {
    return this.repository.listIncludingDeleted(tenantId);
  }

  async update(tenantId: string, id: string, dto: UpdateTeamDto) {
    await this.getById(tenantId, id);

    if (dto.name) {
      const existingName = await this.repository.findByName(tenantId, dto.name);
      if (existingName && existingName.id !== id) {
        throw new ConflictException("teams.name_already_exists");
      }
    }

    if (dto.prefix) {
      const existingPrefix = await this.repository.findByPrefix(tenantId, dto.prefix);
      if (existingPrefix && existingPrefix.id !== id) {
        throw new ConflictException("teams.prefix_already_exists");
      }
    }

    return this.repository.update(tenantId, id, dto);
  }

  async delete(tenantId: string, id: string) {
    // Verifica se o team existe antes de deletar
    await this.getById(tenantId, id);
    return this.repository.delete(tenantId, id);
  }
}
