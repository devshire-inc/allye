import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap, catchError } from 'rxjs/operators';
import { Reflector } from '@nestjs/core';
import { AuditService } from '../audit.service.js';
import { AUDITABLE_KEY, AuditableMetadata } from '../decorators/auditable.decorator.js';
import { CreateAuditLogDto } from '../dto/create-audit-log.dto.js';
import { AuditAction, AuditEntity } from '../types/audit.types.js';
import { LoggerService } from '../../../common/logging/logger.service.js';

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly auditService: AuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const auditMetadata = this.reflector.get<AuditableMetadata>(
      AUDITABLE_KEY,
      context.getHandler(),
    );

    // ⚡ Se não tem metadata @Auditable, pula a auditoria
    if (!auditMetadata) {
      return next.handle();
    }

    const request = context.switchToHttp().getRequest();
    const user = request.user;
    const startTime = Date.now();

    // 📝 Coletar dados da requisição
    const requestData = this.extractRequestData(request, auditMetadata);

    LoggerService.logInfo('Audit interceptor triggered', {
      user: { id: user?.userId, tenantId: user?.tenantId },
      data: { 
        action: auditMetadata.action, 
        entity: auditMetadata.entity,
        method: request.method,
        url: request.url 
      }
    });

    return next.handle().pipe(
      tap((responseData) => {
        // ✅ SUCESSO - Registrar auditoria
        this.createAuditLog({
          auditMetadata,
          request,
          user,
          requestData,
          responseData,
          duration: Date.now() - startTime,
          success: true,
        }).catch((error) => {
          LoggerService.logError('Failed to create audit log on success', {
            error: { message: error.message },
            user: { id: user?.userId, tenantId: user?.tenantId },
            data: { action: auditMetadata.action, entity: auditMetadata.entity }
          });
        });
      }),
      catchError((error) => {
        // ❌ ERRO - Registrar tentativa falhada
        this.createAuditLog({
          auditMetadata,
          request,
          user,
          requestData,
          responseData: undefined,
          duration: Date.now() - startTime,
          success: false,
          error: error.message,
        }).catch((auditError) => {
          LoggerService.logError('Failed to create audit log on error', {
            error: { message: auditError.message },
            user: { id: user?.userId, tenantId: user?.tenantId },
            data: { action: auditMetadata.action, entity: auditMetadata.entity }
          });
        });

        throw error; // Re-throw original error
      }),
    );
  }

  private extractRequestData(request: any, metadata: AuditableMetadata) {
    const data: any = {
      ip_address: request.ip || request.connection?.remoteAddress,
      user_agent: request.headers['user-agent'],
      resource: `${request.method} ${request.route?.path || request.url}`,
    };

    // 📝 Para UPDATEs, capturar o ID da entidade
    if (request.auditEntityId) {
      data.entity_id = request.auditEntityId;
    } else if (request.params?.id) {
      data.entity_id = request.params.id;
    }

    // 📋 Capturar valores novos (para CREATE/UPDATE)
    if (metadata.includeNewValues && request.body) {
      // 🔒 Remover dados sensíveis antes de salvar
      const sanitizedBody = this.sanitizeData(request.body);
      data.new_values = JSON.stringify(sanitizedBody);
    }

    return data;
  }

  private async createAuditLog({
    auditMetadata,
    request,
    user,
    requestData,
    responseData,
    duration,
    success,
    error,
  }: {
    auditMetadata: AuditableMetadata;
    request: any;
    user: any;
    requestData: any;
    responseData: any;
    duration: number;
    success: boolean;
    error?: string;
  }) {
    // 🔍 Extrair user_id e tenant_id da resposta quando disponível (signup/login)
    const extractedUserData = this.extractUserDataFromResponse(responseData, user);

    // 🎯 Extrair entity_id da resposta ou parâmetros
    const entityId = this.extractEntityId(auditMetadata, requestData, responseData, extractedUserData);

    const auditDto: CreateAuditLogDto = {
      action: success ? auditMetadata.action : this.getFailedAction(auditMetadata.action),
      entity: auditMetadata.entity,
      entity_id: entityId,
      resource: requestData.resource,
      old_values: undefined, // TODO: Implementar captura de valores antigos
      new_values: requestData.new_values,
      metadata: JSON.stringify({
        description: auditMetadata.description,
        duration_ms: duration,
        success,
        error: error || undefined,
        request_size: JSON.stringify(request.body || {}).length,
        response_size: responseData ? JSON.stringify(responseData).length : 0,
      }),
      user_id: extractedUserData.userId,
      user_type: extractedUserData.userType,
      tenant_id: extractedUserData.tenantId,
      tenant_type: extractedUserData.tenantType,
      ip_address: requestData.ip_address,
      user_agent: requestData.user_agent,
    };

    await this.auditService.createAuditLog(auditDto);
  }

  /**
   * 🎯 Extrai o entity_id baseado no tipo de operação e dados disponíveis
   */
  private extractEntityId(
    auditMetadata: AuditableMetadata,
    requestData: any,
    responseData: any,
    extractedUserData: any
  ): string | undefined {
    try {
      // 🔹 1. Para UPDATE/DELETE: ID vem nos parâmetros da requisição
      if (requestData.entity_id) {
        return requestData.entity_id;
      }

      // 🔹 2. Para CREATE com sucesso: ID vem na resposta
      if (responseData?.data?.id) {
        return responseData.data.id;
      }

      // 🔹 3. Para operações de usuário (signup/login): usar user_id
      if (auditMetadata.entity === AuditEntity.USER && extractedUserData.userId) {
        return extractedUserData.userId;
      }

      // 🔹 4. Para operações de tenant: usar tenant_id
      if (auditMetadata.entity === AuditEntity.TENANT && extractedUserData.tenantId) {
        return extractedUserData.tenantId;
      }

      // 🔹 5. Para operações que falham: tentar extrair da estrutura de resposta alternativa
      if (responseData?.id) {
        return responseData.id;
      }

      // 🔹 6. Para CREATE que falha: não temos ID (entidade não foi criada)
      LoggerService.logWarn('Could not extract entity_id for audit log', {
        data: {
          action: auditMetadata.action,
          entity: auditMetadata.entity,
          hasRequestId: !!requestData.entity_id,
          hasResponseData: !!responseData,
          hasUserId: !!extractedUserData.userId
        }
      });

      return undefined;
    } catch (error) {
      LoggerService.logError('Failed to extract entity_id for audit log', {
        error: { message: error instanceof Error ? error.message : String(error) }
      });
      return undefined;
    }
  }

  /**
   * 🔒 Remove dados sensíveis antes de salvar no audit log
   */
  private sanitizeData(data: any): any {
    const sensitiveFields = ['password', 'token', 'secret', 'key', 'auth'];
    
    if (typeof data !== 'object' || data === null) {
      return data;
    }

    const sanitized = { ...data };
    
    for (const [key, value] of Object.entries(sanitized)) {
      if (sensitiveFields.some(field => key.toLowerCase().includes(field))) {
        sanitized[key] = '[REDACTED]';
      } else if (typeof value === 'object' && value !== null) {
        sanitized[key] = this.sanitizeData(value);
      }
    }

    return sanitized;
  }

  /**
   * 🔍 Extrai dados do usuário da resposta da operação (signup/login)
   */
  private extractUserDataFromResponse(responseData: any, fallbackUser: any) {
    try {
      // 🔹 1. Para operações autenticadas (PAT, etc.), SEMPRE usar dados do JWT primeiro
      if (fallbackUser?.userId) {
        return {
          userId: fallbackUser.userId,
          tenantId: fallbackUser.tenantId,
          userType: 'enterprise',
          tenantType: 'individual',
        };
      }

      // 🔹 2. Para signup/login quando não há JWT, extrair da resposta
      if (responseData?.data?.user && responseData?.data?.tenant) {
        return {
          userId: responseData.data.user.id,
          tenantId: responseData.data.tenant.id,
          userType: 'enterprise',
          tenantType: responseData.data.tenant.type || 'individual',
        };
      }

      // Debug: Log quando não conseguimos extrair dados do usuário
      LoggerService.logWarn('Could not extract user data from response or fallback', {
        data: { 
          hasResponseData: !!responseData, 
          hasFallbackUser: !!fallbackUser,
          fallbackUserKeys: fallbackUser ? Object.keys(fallbackUser) : []
        }
      });

      // Fallback: valores vazios
      return {
        userId: undefined,
        tenantId: undefined,
        userType: 'enterprise',
        tenantType: 'individual',
      };
    } catch (error) {
      LoggerService.logError('Failed to extract user data from response', {
        error: { message: error instanceof Error ? error.message : String(error) }
      });

      return {
        userId: fallbackUser?.userId,
        tenantId: fallbackUser?.tenantId,
        userType: 'enterprise',
        tenantType: 'individual',
      };
    }
  }

  /**
   * 🔄 Converte ação de sucesso para ação de falha
   */
  private getFailedAction(successAction: AuditAction): AuditAction {
    const failureMap: Record<string, AuditAction> = {
      [AuditAction.LOGIN]: AuditAction.LOGIN_FAILED,
      // Adicionar outros mapeamentos conforme necessário
    };

    return failureMap[successAction] || successAction;
  }
}
