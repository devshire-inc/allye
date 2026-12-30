import { Injectable } from "@nestjs/common";
import { kbForbidden } from "../kb.errors.js";
import type { KbUsage, KbUsageSpace } from "../kb.contract.js";
import { isTenantAdmin } from "../policy/kb-policy.js";
import { KbPrincipal } from "../policy/kb-policy.types.js";
import { KB_COMPANY_SPACE_KEY, KB_PERSONAL_SPACE_KEY } from "../spaces/kb-spaces.service.js";
import { KbUsageRepository } from "./kb-usage.repository.js";

@Injectable()
export class KbUsageService {
  constructor(private readonly repository: KbUsageRepository) {}

  /**
   * AC-61, D-128: content-free aggregate for tenant admins. Everyone else (inactive principals
   * included) gets KB_FORBIDDEN, not KB_NOT_FOUND. Personal spaces appear as per-member rows
   * (owner_user_id, orphaned flag): never titles, content, filenames or page ids.
   */
  async usage(principal: KbPrincipal): Promise<KbUsage> {
    if (!principal.active || !isTenantAdmin(principal)) {
      throw kbForbidden("Only a tenant administrator can read the knowledge base usage.");
    }
    const rows = await this.repository.aggregate(principal.tenantId);
    const spaces: KbUsageSpace[] = rows.map((r) => ({
      space_id: r.space_id,
      space_kind: r.space_kind,
      key:
        r.space_kind === "company"
          ? KB_COMPANY_SPACE_KEY
          : r.space_kind === "personal"
            ? KB_PERSONAL_SPACE_KEY
            : (r.project_key ?? ""),
      owner_user_id: r.space_kind === "personal" ? r.owner_user_id : null,
      orphaned: r.orphaned,
      page_count: r.page_count,
      attachment_bytes: r.attachment_bytes,
      attachment_count: r.attachment_count,
      trashed_page_count: r.trashed_page_count,
    }));
    return {
      spaces,
      total_pages: spaces.reduce((n, s) => n + s.page_count, 0),
      total_attachment_bytes: spaces.reduce((n, s) => n + s.attachment_bytes, 0),
    };
  }
}
