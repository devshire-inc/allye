import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../../database/prisma.service.js";
import { kbInvalidContent } from "../kb.errors.js";
import { capabilitiesOf, canRead } from "../policy/kb-policy.js";
import { KbCapabilities, KbPrincipal } from "../policy/kb-policy.types.js";
import { projectTeamScope } from "../policy/project-team-scope.js";
import { KbSpaceRecord, KbSpacesRepository } from "./kb-spaces.repository.js";
import { ensureCompanySpace, ensurePersonalSpace, ensureReadableProjectSpaces } from "./kb-space-provisioning.js";

/** Fixed space keys of D-29; a project space uses the project key. */
export const KB_COMPANY_SPACE_KEY = "_company";
export const KB_PERSONAL_SPACE_KEY = "~me";

const invalidTeamId = () => kbInvalidContent("spaces.invalid_input", "Check the team_id parameter and try again.");

/** Query of `GET /api/kb/spaces` as received (`KbSpacesQuery`); validated here, never by the controller. */
export interface KbSpacesListOptions {
  teamId?: unknown;
}

export interface KbSpaceItem {
  id: string;
  space_kind: "company" | "project" | "personal";
  key: string;
  /** Derived on read: the project name for a project space, null otherwise (clients label the rest). */
  name: string | null;
  project_id: string | null;
  project_key: string | null;
  archived: boolean;
  capabilities: KbCapabilities;
}

@Injectable()
export class KbSpacesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: KbSpacesRepository,
  ) {}

  /**
   * AC-01: ensures the tenant's company space (idempotent write on a read path: SELECT first, INSERT
   * only when missing) and the missing spaces of the caller's readable projects (rollout gap of
   * projects created by the old build), then lists the spaces the caller can read, each with its
   * capabilities (AC-03). The policy is applied again on every row, so the listing can never be
   * wider than `canRead`. An inactive principal gets an empty list and nothing is created.
   *
   * ALY-155: an explicit `team_id` keeps only that team's project spaces (none for a team the caller
   * is not a member of, `projects:manage` included); company and personal spaces are unchanged. It is
   * validated first, so a malformed value is 422 `KB_INVALID_CONTENT` before any query or write.
   * Without it the repository call is the same as before (principal only).
   */
  async list(principal: KbPrincipal, options: KbSpacesListOptions = {}): Promise<KbSpaceItem[]> {
    const projectTeamIds = projectTeamScope(principal, options.teamId, invalidTeamId);
    if (!principal.active) return [];
    await ensureCompanySpace(this.prisma, principal.tenantId);
    await ensureReadableProjectSpaces(this.prisma, principal);
    const records =
      projectTeamIds === null
        ? await this.repository.listReadable(principal)
        : await this.repository.listReadable(principal, { projectTeamIds });
    return records.filter((r) => canRead(principal, r.descriptor)).map((r) => this.toItem(principal, r));
  }

  /** Read path of `~me`: a personal space that does not exist yet is `null` (empty), never an error. */
  async findPersonal(principal: KbPrincipal): Promise<KbSpaceItem | null> {
    if (!principal.active) return null;
    const record = await this.repository.findPersonal(principal.tenantId, principal.userId);
    return record && canRead(principal, record.descriptor) ? this.toItem(principal, record) : null;
  }

  /**
   * Write path of `~me`: creates the space idempotently. `null` when the principal is inactive
   * (nothing is created) or the space is orphaned or soft-deleted (nobody opens it, by design, BR-15).
   */
  async ensurePersonal(principal: KbPrincipal): Promise<KbSpaceItem | null> {
    if (!principal.active) return null;
    const ref = await ensurePersonalSpace(this.prisma, { tenantId: principal.tenantId, ownerUserId: principal.userId });
    if (!ref || ref.orphanedAt) return null;
    const record = await this.repository.findById(principal.tenantId, ref.id);
    return record && canRead(principal, record.descriptor) ? this.toItem(principal, record) : null;
  }

  private toItem(principal: KbPrincipal, record: KbSpaceRecord): KbSpaceItem {
    const { descriptor } = record;
    const key =
      descriptor.kind === "company"
        ? KB_COMPANY_SPACE_KEY
        : descriptor.kind === "personal"
          ? KB_PERSONAL_SPACE_KEY
          : (record.projectKey ?? "");
    return {
      id: record.id,
      space_kind: descriptor.kind,
      key,
      name: descriptor.kind === "project" ? record.projectName : null,
      project_id: descriptor.projectId ?? null,
      project_key: record.projectKey,
      archived: descriptor.projectArchived,
      capabilities: capabilitiesOf(principal, descriptor),
    };
  }
}
