// Test data factories
import {
  User,
  Tenant,
  Team,
  TenantUser,
  AccessGroup,
  AccessGroupPermission,
  TenantUserAccessGroup,
  AuthPat,
  ClientModule,
  ModuleAction,
  Prisma,
  Project,
  ProjectApp,
  Epic,
  Spec,
  SpecVersion,
  Task,
} from "@prisma/client";

// Base test data
export const TEST_TENANT_ID = "test-tenant-id";
export const TEST_TEAM_ID = "test-team-id";
export const TEST_USER_ID = "test-user-id";
export const TEST_TENANT_USER_ID = "test-tenant-user-id";
export const TEST_ACCESS_GROUP_ID = "test-access-group-id";
export const TEST_ACCESS_GROUP_ID_2 = "test-access-group-id-2";
export const TEST_PAT_ID = "test-pat-id";
export const TEST_PLAN_ID = "test-plan-id";

// Factory for Users
export const createMockUser = (overrides: Partial<User> = {}): User => ({
  id: TEST_USER_ID,
  email: "test@example.com",
  name: "Test User",
  type: "enterprise",
  status: "active",
  language: "pt",
  metadata: "",
  created_at: new Date(),
  updated_at: new Date(),
  last_active_at: null,
  memory_relocation_prompted_at: null,
  sessions_valid_from: null,
  ...overrides,
});

// Factory for Tenants
export const createMockTenant = (overrides: Partial<Tenant> = {}): Tenant => ({
  id: TEST_TENANT_ID,
  user_id: TEST_USER_ID,
  name: "Test Tenant",
  description: "Test tenant description",
  type: "individual",
  status: "active",
  plan_id: "test-plan-id",
  max_users: null,
  trial_ends_at: null,
  subscription_ends_at: null,
  mfa_required: false,
  created_at: new Date(),
  updated_at: new Date(),
  ...overrides,
});

// Factory for Teams
export const createMockTeam = (overrides: Partial<Team> = {}): Team => ({
  id: TEST_TEAM_ID,
  tenant_id: TEST_TENANT_ID,
  name: "Test Team",
  description: "Test team description",
  prefix: "TEST",
  next_key_number: 1,
  created_at: new Date(),
  updated_at: new Date(),
  deleted_at: null,
  ...overrides,
});

// ==================== AUTH/ACCESS FACTORIES ====================

// Factory for TenantUser
export const createMockTenantUser = (
  overrides: Partial<TenantUser> = {},
): TenantUser => ({
  id: TEST_TENANT_USER_ID,
  tenant_id: TEST_TENANT_ID,
  user_id: TEST_USER_ID,
  email: "test@example.com",
  name: "Test User",
  status: "active",
  created_at: new Date(),
  updated_at: new Date(),
  last_active_at: null,
  ...overrides,
});

// Factory for AccessGroup
export const createMockAccessGroup = (
  overrides: Partial<AccessGroup> = {},
): AccessGroup => ({
  id: TEST_ACCESS_GROUP_ID,
  tenant_id: TEST_TENANT_ID,
  name: "Test Access Group",
  description: "Test access group",
  is_default: false,
  created_at: new Date(),
  updated_at: new Date(),
  ...overrides,
});

// Factory for AccessGroupPermission
export const createMockAccessGroupPermission = (
  overrides: Partial<AccessGroupPermission> = {},
): AccessGroupPermission => ({
  id: "test-permission-id",
  group_id: TEST_ACCESS_GROUP_ID,
  module: "projects" as ClientModule,
  action: "select" as ModuleAction,
  is_granted: true,
  created_at: new Date(),
  ...overrides,
});

// Factory for TenantUserAccessGroup (join table)
export const createMockTenantUserAccessGroup = (
  overrides: Partial<TenantUserAccessGroup> = {},
): TenantUserAccessGroup => ({
  id: "test-tuag-id",
  user_id: TEST_TENANT_USER_ID,
  group_id: TEST_ACCESS_GROUP_ID,
  created_at: new Date(),
  ...overrides,
});

// Factory for AuthPat (Personal Access Token)
export const createMockAuthPat = (
  overrides: Partial<AuthPat> = {},
): AuthPat => ({
  id: TEST_PAT_ID,
  user_id: TEST_USER_ID,
  tenant_id: TEST_TENANT_ID,
  name: "test-pat",
  prefix: "abcdef012345",
  hash: "fakehashvalue",
  scopes: '["read:memories"]',
  source: "api",
  expires_at: null,
  last_used_at: null,
  created_at: new Date(),
  ...overrides,
});

// Factory for User with nested tenant/team relations (for AuthenticationService tests)
export const createMockUserWithTenant = (overrides: any = {}) => ({
  id: TEST_USER_ID,
  email: "test@example.com",
  name: "Test User",
  status: "active",
  tenant_users: [
    {
      id: TEST_TENANT_USER_ID,
      status: "active",
      tenant: {
        id: TEST_TENANT_ID,
        name: "Test Tenant",
        type: "individual",
        status: "active",
        mfa_required: false,
        plan: {
          id: TEST_PLAN_ID,
          name: "Free",
          type: "free",
        },
      },
    },
  ],
  team_members: [
    {
      team: {
        id: TEST_TEAM_ID,
        name: "Test Team",
        prefix: "TEST",
        tenant_id: TEST_TENANT_ID,
      },
      role: "member",
    },
  ],
  ...overrides,
});

// ==================== Projects module (Project → Epic → Spec → Task) ====================

export const TEST_PROJECT_ID = "11111111-1111-4111-8111-111111111111";
export const TEST_PROJECT_APP_ID = "22222222-2222-4222-8222-222222222222";
export const TEST_EPIC_ID = "33333333-3333-4333-8333-333333333333";
export const TEST_SPEC_ID = "44444444-4444-4444-8444-444444444444";
export const TEST_TASK_ID = "55555555-5555-4555-8555-555555555555";

const fixedDate = new Date("2026-10-01T00:00:00.000Z");

export const createMockProject = (overrides: Partial<Project> = {}): Project => ({
  id: TEST_PROJECT_ID,
  tenant_id: TEST_TENANT_ID,
  team_id: TEST_TEAM_ID,
  name: "Allye",
  key: "ALY",
  description: null,
  status: "active",
  next_key_number: 1,
  created_by: TEST_USER_ID,
  created_at: fixedDate,
  updated_at: fixedDate,
  deleted_at: null,
  ...overrides,
});

export const createMockProjectApp = (overrides: Partial<ProjectApp> = {}): ProjectApp => ({
  id: TEST_PROJECT_APP_ID,
  tenant_id: TEST_TENANT_ID,
  project_id: TEST_PROJECT_ID,
  name: "allye-api",
  repository_url: "https://github.com/acme/allye-api",
  repository_url_normalized: "github.com/acme/allye-api",
  default_branch: "main",
  description: null,
  archived_at: null,
  created_at: fixedDate,
  updated_at: fixedDate,
  ...overrides,
});

export const createMockEpic = (overrides: Partial<Epic> = {}): Epic => ({
  id: TEST_EPIC_ID,
  tenant_id: TEST_TENANT_ID,
  project_id: TEST_PROJECT_ID,
  key: "ALY-1",
  title: "Checkout",
  description: null,
  status: "planned",
  position: 0,
  created_by: TEST_USER_ID,
  created_at: fixedDate,
  updated_at: fixedDate,
  cancelled_at: null,
  ...overrides,
});

export const createMockSpec = (overrides: Partial<Spec> = {}): Spec => ({
  id: TEST_SPEC_ID,
  tenant_id: TEST_TENANT_ID,
  project_id: TEST_PROJECT_ID,
  epic_id: TEST_EPIC_ID,
  key: "ALY-2",
  title: "Pay with card",
  type: "functional",
  status: "draft",
  priority: "medium",
  owner_id: TEST_USER_ID,
  content: "",
  current_version: 1,
  next_task_number: 1,
  tags: [],
  submitted_at: null,
  approved_at: null,
  started_at: null,
  done_at: null,
  cancelled_at: null,
  created_by: TEST_USER_ID,
  created_at: fixedDate,
  updated_at: fixedDate,
  deleted_at: null,
  ...overrides,
});

export const createMockSpecVersion = (overrides: Partial<SpecVersion> = {}): SpecVersion => ({
  id: "66666666-6666-4666-8666-666666666666",
  spec_id: TEST_SPEC_ID,
  version: 1,
  title: "Pay with card",
  content: "",
  change_note: null,
  created_by: TEST_USER_ID,
  created_at: fixedDate,
  ...overrides,
});

export const createMockTask = (overrides: Partial<Task> = {}): Task => ({
  id: TEST_TASK_ID,
  tenant_id: TEST_TENANT_ID,
  project_id: TEST_PROJECT_ID,
  spec_id: TEST_SPEC_ID,
  key: "ALY-2.1",
  title: "Add card form",
  status: "todo",
  priority: "medium",
  assignee_id: null,
  refs: [],
  files: [],
  verify: null,
  notes: null,
  position: 0,
  branch_name: null,
  pr_url: null,
  started_at: null,
  completed_at: null,
  created_by: TEST_USER_ID,
  created_at: fixedDate,
  updated_at: fixedDate,
  ...overrides,
});
