import {
  Injectable,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { LlmProvider, UserLlmProvider } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service.js';
import { EncryptionService } from '../../common/security/encryption.service.js';
import {
  CreateUserLlmProviderDto,
  UpdateUserLlmProviderDto,
  UserLlmProviderResponseDto,
} from './dto/index.js';

@Injectable()
export class UserLlmProvidersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
  ) {}

  /**
   * Create a new LLM provider for a user.
   * The API key is encrypted before storage.
   */
  async create(
    userId: string,
    dto: CreateUserLlmProviderDto,
  ): Promise<UserLlmProviderResponseDto> {
    // Check if provider already exists for this user
    const existing = await this.prisma.userLlmProvider.findUnique({
      where: {
        user_id_provider: {
          user_id: userId,
          provider: dto.provider,
        },
      },
    });

    if (existing) {
      throw new ConflictException(
        `Provider ${dto.provider} already configured. Use update to change the API key.`,
      );
    }

    const encryptedKey = this.encryption.encrypt(dto.apiKey);

    const provider = await this.prisma.userLlmProvider.create({
      data: {
        user_id: userId,
        provider: dto.provider,
        api_key_encrypted: encryptedKey,
      },
    });

    return this.toResponseDto(provider);
  }

  /**
   * Get all LLM providers for a user.
   * API keys are masked in the response.
   */
  async findAll(userId: string): Promise<UserLlmProviderResponseDto[]> {
    const providers = await this.prisma.userLlmProvider.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'asc' },
    });

    return providers.map((p) => this.toResponseDto(p));
  }

  /**
   * Get a specific provider by ID.
   */
  async findOne(
    userId: string,
    providerId: string,
  ): Promise<UserLlmProviderResponseDto> {
    const provider = await this.prisma.userLlmProvider.findFirst({
      where: {
        id: providerId,
        user_id: userId,
      },
    });

    if (!provider) {
      throw new NotFoundException('Provider not found');
    }

    return this.toResponseDto(provider);
  }

  /**
   * Get a provider by type (e.g., 'openai', 'anthropic').
   * Returns the decrypted API key for internal use.
   */
  async getActiveProviderKey(
    userId: string,
    providerType: LlmProvider,
  ): Promise<string | null> {
    const provider = await this.prisma.userLlmProvider.findFirst({
      where: {
        user_id: userId,
        provider: providerType,
        is_active: true,
      },
    });

    if (!provider) {
      return null;
    }

    // Update last used timestamp
    await this.prisma.userLlmProvider.update({
      where: { id: provider.id },
      data: { last_used_at: new Date() },
    });

    return this.encryption.decrypt(provider.api_key_encrypted);
  }

  /**
   * Update a provider's API key or active status.
   */
  async update(
    userId: string,
    providerId: string,
    dto: UpdateUserLlmProviderDto,
  ): Promise<UserLlmProviderResponseDto> {
    const provider = await this.prisma.userLlmProvider.findFirst({
      where: {
        id: providerId,
        user_id: userId,
      },
    });

    if (!provider) {
      throw new NotFoundException('Provider not found');
    }

    const updateData: {
      api_key_encrypted?: string;
      is_active?: boolean;
      updated_at: Date;
    } = {
      updated_at: new Date(),
    };

    if (dto.apiKey) {
      updateData.api_key_encrypted = this.encryption.encrypt(dto.apiKey);
    }

    if (dto.isActive !== undefined) {
      updateData.is_active = dto.isActive;
    }

    const updated = await this.prisma.userLlmProvider.update({
      where: { id: providerId },
      data: updateData,
    });

    return this.toResponseDto(updated);
  }

  /**
   * Delete a provider configuration.
   */
  async delete(userId: string, providerId: string): Promise<void> {
    const provider = await this.prisma.userLlmProvider.findFirst({
      where: {
        id: providerId,
        user_id: userId,
      },
    });

    if (!provider) {
      throw new NotFoundException('Provider not found');
    }

    await this.prisma.userLlmProvider.delete({
      where: { id: providerId },
    });
  }

  /**
   * Check if user has any active custom provider.
   */
  async hasActiveProvider(userId: string): Promise<boolean> {
    const count = await this.prisma.userLlmProvider.count({
      where: {
        user_id: userId,
        is_active: true,
      },
    });

    return count > 0;
  }

  /**
   * Convert entity to response DTO with masked API key.
   */
  private toResponseDto(provider: UserLlmProvider): UserLlmProviderResponseDto {
    // Decrypt to get last 4 chars for masking
    let maskedKey = '****...****';
    try {
      const decrypted = this.encryption.decrypt(provider.api_key_encrypted);
      const last4 = decrypted.slice(-4);
      maskedKey = `****...${last4}`;
    } catch {
      // If decryption fails, just show masked
    }

    return {
      id: provider.id,
      provider: provider.provider,
      apiKeyMasked: maskedKey,
      isActive: provider.is_active,
      lastUsedAt: provider.last_used_at,
      createdAt: provider.created_at,
      updatedAt: provider.updated_at,
    };
  }
}
