export type TUserTeamMembership = {
  team_id: string;
  role: string;
  team: { id: string; name: string; prefix?: string };
};

export type TUser = {
  id: string;
  email: string;
  name: string;
  type: string;
  status: string;
  team_id?: string;
  team?: TTeam;
  team_members?: TUserTeamMembership[];
  access_group_id?: string;
  accessGroup?: TAccessGroup;
  created_at: string;
  updatedAt?: string;
  lastLoginAt?: string;
  avatarUrl?: string;
};

export type TTeam = {
  id: string;
  name: string;
  description?: string;
  prefix?: string;
  next_key_number?: number;
  status?: string;
  membersCount?: number;
  created_at: string;
  updated_at: string;
  _count?: {
    users?: number;
    members?: number;
  };
};

export type TAccessGroup = {
  id: string;
  name: string;
  description?: string;
  permissions?: string[];
  is_default: boolean;
  created_at: string;
  updated_at: string;
  group_permissions?: Array<{
    id: string;
    group_id: string;
    module: string;
    action: string;
    is_granted: boolean;
    created_at: string;
  }>;
};

export type TCreateUserRequest = {
  email: string;
  name: string;
  teamId?: string;
  teamIds?: string[];
  accessGroupId?: string;
};

export type TUpdateUserRequest = {
  name?: string;
  teamId?: string;
  accessGroupId?: string;
  status?: string;
};

export type TUserFilters = {
  search?: string;
  teamId?: string;
  accessGroupId?: string;
  status?: string;
};

export type TUsersListResponse = {
  data: TUser[];
  total?: number;
  page?: number;
  limit?: number;
};

export type TTeamsListResponse = {
  data: TTeam[];
  total?: number;
};

export type TAccessGroupsListResponse = {
  data: TAccessGroup[];
  total?: number;
};

