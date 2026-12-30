export type UserStatus = 'active' | 'inactive' | 'pending' | 'invited' | 'suspended';

export type TeamStatusCategory = 'proposed' | 'in_progress' | 'done' | 'cancelled';

export type PermissionAction = 'select' | 'insert' | 'update' | 'delete' | 'export' | 'import' | 'manage';

export interface TUserTeamMembership {
  team_id: string;
  role: string;
  team: { id: string; name: string; prefix?: string };
}

export interface TUser {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string;
  type: string;
  status: UserStatus;
  team_id?: string;
  team?: TTeam;
  team_members?: TUserTeamMembership[];
  access_group_id?: string;
  accessGroup?: TAccessGroup;
  lastLoginAt?: string;
  created_at: string;
}

export interface TTeam {
  id: string;
  name: string;
  description?: string;
  prefix: string;
  next_key_number: number;
  membersCount: number;
  created_at: string;
  deleted_at?: string | null;
}

export interface TAccessGroup {
  id: string;
  name: string;
  description?: string;
  is_default: boolean;
  group_permissions: TGroupPermission[];
  usersCount?: number;
  created_at: string;
}

export interface TGroupPermission {
  module: string;
  action: PermissionAction;
  is_granted: boolean;
}

export interface TTeamManagementStats {
  totalUsers: number;
  activeUsers: number;
  pendingUsers: number;
  inactiveUsers: number;
  totalTeams: number;
  totalAccessGroups: number;
}

export const PERMISSION_ACTIONS: { key: PermissionAction; label: string; icon: string }[] = [
  { key: 'select', label: 'View', icon: 'Eye' },
  { key: 'insert', label: 'Create', icon: 'Plus' },
  { key: 'update', label: 'Edit', icon: 'Edit' },
  { key: 'delete', label: 'Delete', icon: 'Trash2' },
  { key: 'export', label: 'Export', icon: 'Download' },
  { key: 'import', label: 'Import', icon: 'Upload' },
  { key: 'manage', label: 'Manage', icon: 'Settings' },
];

export const STATUS_CATEGORY_CONFIG: Record<TeamStatusCategory, { label: string; color: string }> = {
  proposed: { label: 'Proposed', color: 'text-slate-500' },
  in_progress: { label: 'In Progress', color: 'text-blue-500' },
  done: { label: 'Done', color: 'text-emerald-500' },
  cancelled: { label: 'Cancelled', color: 'text-muted-foreground' },
};
