// Lifecycle de uma API
export type ApiLifecycleStatus = 'draft' | 'published' | 'deprecated' | 'retired';

// Versão do formato OpenAPI
export type OpenApiFormatVersion = 'v2_0' | 'v3_0' | 'v3_1';

// Especificação de API (entidade principal)
export interface TApiSpecification {
  id: string;
  slug: string;
  title: string;
  description?: string;
  original_title: string;
  original_description?: string;
  lifecycle_status: ApiLifecycleStatus;
  tags: string[];
  current_version_id?: string;
  team?: { id: string; name: string };
  creator?: { id: string; name: string };
  current_version?: TApiVersion;
  versions?: TApiVersion[];
  environments?: TApiEnvironment[];
  endpointsCount?: number;
  created_at: string;
  updated_at: string;
}

// Versão de uma API
export interface TApiVersion {
  id: string;
  specification_id: string;
  version: string;
  openapi_spec?: object;
  openapi_version: OpenApiFormatVersion;
  changelog?: string;
  is_current: boolean;
  created_at: string;
}

// Ambiente (servers configurados)
export interface TApiEnvironment {
  id: string;
  name: string;
  base_url: string;
  variables: Record<string, string>;
  position: number;
}

// Endpoint (para busca e preview)
export interface TApiEndpoint {
  path: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | 'HEAD';
  summary?: string;
  description?: string;
  operation_id?: string;
  tags: string[];
  deprecated: boolean;
}

// Preview durante import
export interface SpecPreview {
  title: string;
  description?: string;
  version: string;
  openapiVersion: string;
  endpointsCount: number;
  schemasCount: number;
  tags: string[];
  servers: Array<{ url: string; description?: string }>;
  endpoints: TApiEndpoint[];
  rawContent: string;
  isValid: boolean;
  errors?: string[];
}

// Tipos de autenticação para fetch de URL
export type AuthType = 'none' | 'bearer' | 'basic' | 'apiKey' | 'custom';

export interface AuthConfig {
  type: AuthType;
  token?: string;
  username?: string;
  password?: string;
  headerName?: string;
  keyValue?: string;
  headerValue?: string;
}

// Import source type
export type ImportSourceType = 'upload' | 'url' | 'paste';

// Import wizard step
export type ImportWizardStep = 'source' | 'preview' | 'importing' | 'success' | 'error';

// Method colors mapping
export const METHOD_COLORS: Record<string, { bg: string; text: string; border: string }> = {
  GET: { bg: 'bg-blue-500/10', text: 'text-blue-600', border: 'border-blue-500/30' },
  POST: { bg: 'bg-green-500/10', text: 'text-green-600', border: 'border-green-500/30' },
  PUT: { bg: 'bg-orange-500/10', text: 'text-orange-600', border: 'border-orange-500/30' },
  PATCH: { bg: 'bg-yellow-500/10', text: 'text-yellow-600', border: 'border-yellow-500/30' },
  DELETE: { bg: 'bg-red-500/10', text: 'text-red-600', border: 'border-red-500/30' },
  OPTIONS: { bg: 'bg-purple-500/10', text: 'text-purple-600', border: 'border-purple-500/30' },
  HEAD: { bg: 'bg-gray-500/10', text: 'text-gray-600', border: 'border-gray-500/30' },
};

// Status config
export const STATUS_CONFIG: Record<ApiLifecycleStatus, { label: string; variant: 'default' | 'secondary' | 'destructive' | 'outline' }> = {
  draft: { label: 'Draft', variant: 'outline' },
  published: { label: 'Published', variant: 'default' },
  deprecated: { label: 'Deprecated', variant: 'secondary' },
  retired: { label: 'Retired', variant: 'destructive' },
};
