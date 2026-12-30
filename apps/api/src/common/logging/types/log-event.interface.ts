export interface LogEvent {
  level: 'INFO' | 'ERROR' | 'WARN' | 'DEBUG';
  timestamp: string;
  message: string;
  correlationId: string;
  requestId: string;
  service: string;
  method: string;
  
  // Contexto opcional
  user?: UserContext;
  tenant?: TenantContext;
  error?: ErrorContext;
  request?: RequestContext;
  response?: ResponseContext;
  database?: DatabaseContext;
  external?: ExternalContext;
  performance?: PerformanceContext;
  data?: any;
  operation?: string;
  phase?: 'start' | 'end' | 'failed';
}

export interface LogContext {
  correlationId?: string;
  requestId?: string;
  service?: string;
  method?: string;
  user?: UserContext;
  tenant?: TenantContext;
  error?: ErrorContext;
  request?: RequestContext;
  response?: ResponseContext;
  database?: DatabaseContext;
  external?: ExternalContext;
  performance?: PerformanceContext;
  data?: any;
  operation?: string;
  phase?: 'start' | 'end' | 'failed';
}

export interface UserContext {
  id?: string;
  email?: string;
  tenantId?: string;
  name?: string;
}

export interface TenantContext {
  id?: string;
  name?: string;
  type?: string;
}

export interface ErrorContext {
  message: string;
  name?: string;
  stack?: string;
  code?: string | number;
  status?: number;
}

export interface RequestContext {
  method?: string;
  url?: string;
  headers?: Record<string, any>;
  body?: any;
  params?: any;
  query?: any;
  ip?: string;
  userAgent?: string;
}

export interface ResponseContext {
  statusCode?: number;
  headers?: Record<string, any>;
  body?: any;
  size?: number;
}

export interface DatabaseContext {
  query?: string;
  duration?: number;
  timestamp?: string;
  table?: string;
  operation?: 'CREATE' | 'READ' | 'UPDATE' | 'DELETE';
}

export interface ExternalContext {
  service?: string;
  method?: string;
  url?: string;
  duration?: number;
  timestamp?: string;
  statusCode?: number;
  response?: any;
}

export interface PerformanceContext {
  duration?: number;
  timestamp?: string;
  memory?: {
    used?: number;
    total?: number;
  };
}
