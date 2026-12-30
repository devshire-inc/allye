import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../database/prisma.service.js";
import { ProjectsRequestContext } from "../projects/shared/projects-request-context.js";
import { notFound } from "../projects/shared/projects-errors.js";
import { ProjectAccessService } from "../projects/shared/project-access.service.js";
import { SpecsRepository } from "./infrastructure/specs.repository.js";
import { diffSpecVersions, SpecDiff } from "./domain/spec-diff.js";
import { SpecsService } from "./specs.service.js";
import { SpecDetailResponse, UserRef } from "./specs.mappers.js";
import { RevertSpecVersionDto } from "./dto/spec-relations.dto.js";

export interface SpecVersionSummaryResponse {
  version: number;
  title: string;
  change_note: string | null;
  created_by: UserRef;
  created_at: Date;
  approvals_count: number;
  is_current: boolean;
}

export interface SpecVersionResponse {
  version: number;
  title: string;
  content: string;
  change_note: string | null;
  created_by: UserRef;
  created_at: Date;
  is_current: boolean;
}

/** Immutable spec versions: list, get, structured diff and revert (revert = a NEW version). */
@Injectable()
export class SpecVersionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: SpecsRepository,
    private readonly specs: SpecsService,
    private readonly access: ProjectAccessService,
  ) {}

  async list(ctx: ProjectsRequestContext, idOrKey: string): Promise<SpecVersionSummaryResponse[]> {
    const spec = await this.loadForRead(ctx, idOrKey);
    const [versions, approvals] = await Promise.all([
      this.repository.listVersions(spec.id),
      this.repository.approvalsCountByVersion(spec.id),
    ]);
    const users = await this.userMap(versions.map((v) => v.created_by));
    return versions.map((v) => ({
      version: v.version,
      title: v.title,
      change_note: v.change_note,
      created_by: users.get(v.created_by) ?? { id: v.created_by, name: "" },
      created_at: v.created_at,
      approvals_count: approvals.get(v.version) ?? 0,
      is_current: v.version === spec.current_version,
    }));
  }

  async get(ctx: ProjectsRequestContext, idOrKey: string, version: number): Promise<SpecVersionResponse> {
    // Read check before the version lookup: a non-member never gets SPEC_VERSION_NOT_FOUND (D-18).
    const spec = await this.loadForRead(ctx, idOrKey);
    const found = await this.loadVersionOrFail(spec, version);
    const users = await this.userMap([found.created_by]);
    return {
      version: found.version,
      title: found.title,
      content: found.content,
      change_note: found.change_note,
      created_by: users.get(found.created_by) ?? { id: found.created_by, name: "" },
      created_at: found.created_at,
      is_current: found.version === spec.current_version,
    };
  }

  async diff(ctx: ProjectsRequestContext, idOrKey: string, from: number, to: number): Promise<SpecDiff> {
    const spec = await this.loadForRead(ctx, idOrKey);
    const [a, b] = await Promise.all([this.loadVersionOrFail(spec, from), this.loadVersionOrFail(spec, to)]);
    return diffSpecVersions(a, b);
  }

  /**
   * Creates a new version with the title and content of `version` (same edit rules as PATCH:
   * approved → in_review, in_progress needs a change_note — defaulted to "Revert to vN" —, done and
   * cancelled are read-only). Reverting to content identical to the current version is a no-op.
   */
  async revert(
    ctx: ProjectsRequestContext,
    idOrKey: string,
    version: number,
    dto: RevertSpecVersionDto = {},
  ): Promise<SpecDetailResponse> {
    const spec = await this.specs.loadOrFail(ctx, idOrKey);
    // ALY-15 D-24: authorize before the version lookup so a non-member gets SPEC_NOT_FOUND for the
    // key they sent, never a version 404.
    await this.access.assertCanWrite(ctx, spec.project, { entity: "spec", idOrKey });
    this.access.assertNotArchived(spec.project);
    const target = await this.loadVersionOrFail(spec, version);
    return this.specs.update(ctx, idOrKey, {
      title: target.title,
      content: target.content,
      change_note: dto.change_note?.trim() || `Revert to v${version}`,
    });
  }

  /** BR-03 / D-18: membership in the spec's project team (or manage), else SPEC_NOT_FOUND. */
  private async loadForRead(ctx: ProjectsRequestContext, idOrKey: string) {
    const spec = await this.specs.loadOrFail(ctx, idOrKey);
    await this.access.assertCanRead(ctx, spec.project, { entity: "spec", idOrKey });
    return spec;
  }

  private async loadVersionOrFail(spec: { id: string; key: string }, version: number) {
    const found = await this.repository.getVersion(this.prisma, spec.id, version);
    if (!found) throw notFound("spec_version", `${spec.key} v${version}`);
    return found;
  }

  private async userMap(ids: string[]): Promise<Map<string, UserRef>> {
    const users = await this.repository.usersByIds(ids);
    return new Map(users.map((u) => [u.id, { id: u.id, name: u.name }]));
  }
}
