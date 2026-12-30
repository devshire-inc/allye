export interface TUserProfile {
  id: string;
  name: string;
  email: string;
  type: 'individual' | 'enterprise';
  status: 'active' | 'inactive' | 'pending';
  language: 'en-US' | 'es-ES' | 'pt-BR';
  metadata: string; // JSON string
  created_at: string;
  updated_at: string;
}

export interface TTenantProfile {
  id: string;
  name: string;
  type: 'individual' | 'enterprise';
  plan: {
    id: string;
    name: string;
    type: 'free' | 'paid';
  };
}

export interface TTeamProfile {
  id: string;
  name: string;
  description?: string;
}

export interface TProfileData {
  user: TUserProfile;
  tenant: TTenantProfile;
  team: TTeamProfile;
}

export interface TUpdateProfileRequest {
  name?: string;
  language?: 'en-US' | 'es-ES' | 'pt-BR';
  metadata?: string;
}

export interface TChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

export interface TUpdateLanguageRequest {
  language: 'en-US' | 'es-ES' | 'pt-BR';
}

export interface TProfileMetadata {
  bio?: string;
  location?: string;
  website?: string;
  avatar?: string;
}
