import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../../database/prisma.service.js";
import { ActivityEntityType, Prisma } from "@prisma/client";

const authorSelect = {
  id: true,
  name: true,
  email: true,
};

const resolverSelect = {
  id: true,
  name: true,
};

/** Relations returned with every comment. */
const commentInclude = {
  author: { select: authorSelect },
  resolver: { select: resolverSelect },
};

export type CommentStatusFilter = "open" | "resolved" | "all";

@Injectable()
export class CommentsRepository {
  constructor(private readonly db: PrismaService) {}

  /**
   * Create a new comment with author included (optionally inside the caller's transaction)
   */
  async create(data: Prisma.CommentCreateInput, client: Prisma.TransactionClient = this.db) {
    return client.comment.create({
      data,
      include: commentInclude,
    });
  }

  /**
   * Find comments by entity with pagination
   * Orders by created_at DESC, includes author
   */
  async findByEntity(
    entityType: ActivityEntityType,
    entityId: string,
    tenantId: string,
    options: { limit: number; offset: number; status?: CommentStatusFilter },
  ) {
    return this.db.comment.findMany({
      where: {
        entity_type: entityType,
        entity_id: entityId,
        tenant_id: tenantId,
        ...(options.status === "open" ? { resolved_at: null } : {}),
        ...(options.status === "resolved" ? { resolved_at: { not: null } } : {}),
      },
      include: commentInclude,
      orderBy: { created_at: "desc" },
      take: options.limit,
      skip: options.offset,
    });
  }

  /**
   * Find a single comment by ID and tenant for validation
   */
  async findById(id: string, tenantId: string) {
    return this.db.comment.findFirst({
      where: {
        id,
        tenant_id: tenantId,
      },
      include: commentInclude,
    });
  }

  /**
   * Update comment content, edited_at, and mentions
   */
  async update(
    id: string,
    data: { content: string; edited_at: Date; mentions: any },
  ) {
    return this.db.comment.update({
      where: { id },
      data: {
        content: data.content,
        edited_at: data.edited_at,
        mentions: data.mentions,
      },
      include: commentInclude,
    });
  }

  /**
   * Set or clear the resolution of a comment (resolvedBy null clears both fields)
   */
  async setResolution(id: string, tenantId: string, resolvedBy: string | null) {
    await this.db.comment.updateMany({
      where: { id, tenant_id: tenantId },
      data: resolvedBy
        ? { resolved_at: new Date(), resolved_by: resolvedBy }
        : { resolved_at: null, resolved_by: null },
    });
    return this.findById(id, tenantId);
  }

  /**
   * Hard delete a comment
   */
  async delete(id: string, tenantId: string) {
    return this.db.comment.delete({
      where: { id },
    });
  }

  /**
   * Add a reaction emoji for a user using raw SQL for JSONB manipulation
   * reactions format: {"emoji": ["userId1", "userId2"]}
   */
  async addReaction(id: string, emoji: string, userId: string, tenantId: string) {
    // Use raw query to append userId to the emoji array in JSONB
    // If the emoji key doesn't exist, create it with [userId]
    // If it exists, append userId to the array
    await this.db.$executeRaw`
      UPDATE comments
      SET reactions = CASE
        WHEN reactions ? ${emoji}
        THEN jsonb_set(reactions, ${`{${emoji}}`}::text[], (reactions->${emoji}) || ${`"${userId}"`}::jsonb)
        ELSE jsonb_set(reactions, ${`{${emoji}}`}::text[], ${`["${userId}"]`}::jsonb)
      END,
      updated_at = NOW()
      WHERE id = ${id} AND tenant_id = ${tenantId}
    `;

    return this.findById(id, tenantId);
  }

  /**
   * Remove a reaction emoji for a user using raw SQL for JSONB manipulation
   */
  async removeReaction(id: string, emoji: string, userId: string, tenantId: string) {
    // Remove userId from the emoji array
    // If the array becomes empty, remove the key entirely
    await this.db.$executeRaw`
      UPDATE comments
      SET reactions = CASE
        WHEN (SELECT count(*) FROM jsonb_array_elements_text(reactions->${emoji}) AS elem WHERE elem != ${userId}) = 0
        THEN reactions - ${emoji}
        ELSE jsonb_set(reactions, ${`{${emoji}}`}::text[], (
          SELECT jsonb_agg(elem)
          FROM jsonb_array_elements_text(reactions->${emoji}) AS elem
          WHERE elem != ${userId}
        ))
      END,
      updated_at = NOW()
      WHERE id = ${id} AND tenant_id = ${tenantId}
      AND reactions ? ${emoji}
    `;

    return this.findById(id, tenantId);
  }
}
