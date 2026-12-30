// API Catalog Types - Matches backend models

export const ApiLifecycleStatus = {
  DRAFT: 'draft',
  PUBLISHED: 'published',
  DEPRECATED: 'deprecated',
  RETIRED: 'retired',
} as const
export type ApiLifecycleStatus = (typeof ApiLifecycleStatus)[keyof typeof ApiLifecycleStatus]

export const OpenApiFormatVersion = {
  V2_0: 'v2_0',
  V3_0: 'v3_0',
  V3_1: 'v3_1',
} as const
export type OpenApiFormatVersion = (typeof OpenApiFormatVersion)[keyof typeof OpenApiFormatVersion]

// API Specification (main entity)
export interface TApiSpecification {
  id: string
  tenant_id: string
  team_id: string
  slug: string
  title: string
  description?: string
  original_title: string
  original_description?: string
  lifecycle_status: ApiLifecycleStatus
  tags: string[]
  current_version_id?: string
  created_by: string
  created_at: string
  updated_at: string
  deleted_at?: string
  // Relations (when included)
  team?: { id: string; name: string }
  creator?: { id: string; name: string }
  current_version?: TApiVersion
  versions?: TApiVersion[]
  environments?: TApiEnvironment[]
  _count?: {
    versions?: number
    environments?: number
  }
}

// API Version
export interface TApiVersion {
  id: string
  specification_id: string
  version: string
  openapi_spec?: Record<string, unknown>
  openapi_version: OpenApiFormatVersion
  changelog?: string
  created_by: string
  created_at: string
  is_current?: boolean
  creator?: { id: string; name: string }
}

// API Environment
export interface TApiEnvironment {
  id: string
  specification_id: string
  name: string
  base_url: string
  variables: Record<string, unknown>
  position: number
  created_at: string
  updated_at: string
}

// API Endpoint (from embedding table, for display)
export interface TApiEndpoint {
  id: string
  version_id: string
  path: string
  method: string
  summary?: string
  description?: string
  operation_id?: string
  tags: string[]
}

// List item (simplified for listings)
export interface TApiCatalogListItem {
  id: string
  slug: string
  title: string
  description?: string
  lifecycle_status: ApiLifecycleStatus
  tags: string[]
  current_version?: {
    version: string
    openapi_version: OpenApiFormatVersion
  }
  team?: { id: string; name: string }
  creator?: { id: string; name: string }
  _count?: {
    versions: number
    environments: number
  }
  created_at: string
  updated_at: string
}

// Sort types
export type ApiCatalogSortField = 'title' | 'version' | 'status' | 'team' | 'updated_at'
export type SortDirection = 'asc' | 'desc'

// Filters for listing
export interface TApiCatalogFilter {
  query?: string
  status?: ApiLifecycleStatus[]
  tags?: string[]
  /** Team filter of the Manage screens, which show the catalog of the whole organization. */
  teamId?: string
  /** The team the list screens scope to (ALY-156 D-09); sent instead of `teamId` when both are set. */
  team_id?: string
  limit: number
  offset: number
  sortField?: ApiCatalogSortField
  sortDirection?: SortDirection
}

// Page data
export interface TApiCatalogData {
  specifications: TApiCatalogListItem[]
  total: number
  filters: TApiCatalogFilter
}

// Full detail (for documentation view)
export interface TApiCatalogDetail extends TApiSpecification {
  current_version: TApiVersion & {
    openapi_spec: Record<string, unknown>
  }
  versions: TApiVersion[]
  environments: TApiEnvironment[]
  endpointsCount?: number
}

// Default filters
export const DEFAULT_API_CATALOG_FILTERS: TApiCatalogFilter = {
  limit: 20,
  offset: 0,
}

// ==================== Import Types ====================

export interface TImportResult {
  id: string
  slug: string
  title: string
  version: string
  endpointsCount: number
}

export interface TSpecEndpoint {
  method: string
  path: string
  summary?: string
  operationId?: string
  tags: string[]
  deprecated?: boolean
}

export interface TSpecServer {
  url: string
  description?: string
}

export interface TSpecPreview {
  title: string
  version: string
  description?: string
  openapiVersion: string
  endpointsCount: number
  schemasCount: number
  tags: string[]
  servers: TSpecServer[]
  endpoints: TSpecEndpoint[]
  rawContent: string
}

// Auth types for URL import
export type AuthType = 'none' | 'bearer' | 'basic' | 'apiKey' | 'custom'

export interface AuthConfigBearer {
  type: 'bearer'
  token: string
}

export interface AuthConfigBasic {
  type: 'basic'
  username: string
  password: string
}

export interface AuthConfigApiKey {
  type: 'apiKey'
  headerName: string
  keyValue: string
}

export interface AuthConfigCustom {
  type: 'custom'
  headerName: string
  headerValue: string
}

export type AuthConfig = AuthConfigBearer | AuthConfigBasic | AuthConfigApiKey | AuthConfigCustom

// Update data for PATCH
export interface TApiCatalogUpdate {
  title?: string
  description?: string
  tags?: string[]
  lifecycle_status?: ApiLifecycleStatus
}

// Import from URL request
export interface TImportFromUrlRequest {
  url: string
  mode?: 'create' | 'new_version'
  existingSpecificationId?: string
  changelog?: string
  authHeaders?: Record<string, string>
}
