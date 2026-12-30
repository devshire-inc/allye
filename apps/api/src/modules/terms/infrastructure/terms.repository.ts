import { Injectable } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";

export type TermsDocumentType = "terms" | "privacy";

export interface TermsAcceptanceRow {
  userId: string;
  tenantId: string | null;
  documentType: TermsDocumentType;
  termsVersion: string;
  ipAddress: string | null;
  userAgent: string | null;
  acceptedAt: Date;
}

export interface TermsPair {
  documentType: TermsDocumentType;
  termsVersion: string;
}

@Injectable()
export class TermsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Race-safe and idempotent: INSERT ... ON CONFLICT DO NOTHING on (user_id, document_type, terms_version). */
  async insertMany(rows: TermsAcceptanceRow[], tx?: Prisma.TransactionClient): Promise<void> {
    await (tx ?? this.prisma).termsAcceptance.createMany({
      data: rows.map((r) => ({
        user_id: r.userId,
        tenant_id: r.tenantId,
        document_type: r.documentType,
        terms_version: r.termsVersion,
        ip_address: r.ipAddress,
        user_agent: r.userAgent,
        accepted_at: r.acceptedAt,
      })),
      skipDuplicates: true,
    });
  }

  /** One indexed query: which of the given (type, version) pairs the user has accepted. */
  async findAccepted(userId: string, pairs: TermsPair[]): Promise<TermsPair[]> {
    const rows = await this.prisma.termsAcceptance.findMany({
      where: {
        user_id: userId,
        OR: pairs.map((p) => ({ document_type: p.documentType, terms_version: p.termsVersion })),
      },
      select: { document_type: true, terms_version: true },
    });
    return rows.map((r) => ({ documentType: r.document_type as TermsDocumentType, termsVersion: r.terms_version }));
  }
}
