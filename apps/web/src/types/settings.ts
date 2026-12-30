// Personal Access Token
export interface TPat {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  source: string;
  expires_at?: string;
  last_used_at?: string;
  created_at: string;
  isActive: boolean;
}

export interface TCreatePatRequest {
  name: string;
  scopes?: string[];
  expiresAt?: string;
  source?: string;
}

export type PatStatus = 'active' | 'expired' | 'expiring' | 'inactive';

// Profile & Account
export interface TProfileData {
  user: {
    id: string;
    name: string;
    email: string;
    type: 'individual' | 'enterprise';
    status: 'active' | 'inactive' | 'pending';
    language: 'en-US' | 'es-ES' | 'pt-BR';
    avatar?: string;
    // The profile API returns metadata as a JSON string
    metadata: string | {
      bio?: string;
      location?: string;
      website?: string;
    };
    created_at: string;
    updated_at: string;
  };
  tenant: {
    id: string;
    name: string;
    type: 'individual' | 'enterprise';
    plan: { id: string; name: string; type: 'free' | 'paid' };
  };
  team?: {
    id: string;
    name: string;
    description?: string;
  };
}

// Settings Tabs
export type TSettingsTab = 'pat' | 'profile' | 'personalization' | 'security';

export const TAB_ITEMS: Array<{ value: TSettingsTab; label: string }> = [
  { value: 'pat', label: 'Tokens' },
  { value: 'profile', label: 'Profile' },
  { value: 'personalization', label: 'Personalization' },
  { value: 'security', label: 'Security' },
];

// Helper to calculate PAT status
export function calculatePatStatus(pat: TPat): PatStatus {
  if (!pat.expires_at) return 'active';

  const expiresAt = new Date(pat.expires_at);
  const now = new Date();
  const daysUntilExpiry = Math.ceil((expiresAt.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));

  if (daysUntilExpiry <= 0) return 'expired';
  if (daysUntilExpiry <= 7) return 'expiring';
  return 'active';
}

export const PAT_STATUS_CONFIG: Record<PatStatus, { label: string; className: string }> = {
  active: { label: 'Active', className: 'bg-green-500/10 text-green-600 border-green-500/30' },
  expired: { label: 'Expired', className: 'bg-red-500/10 text-red-600 border-red-500/30' },
  expiring: { label: 'Expiring Soon', className: 'bg-yellow-500/10 text-yellow-600 border-yellow-500/30' },
  inactive: { label: 'Inactive', className: 'bg-gray-500/10 text-gray-600 border-gray-500/30' },
};

export const LANGUAGES = [
  { value: 'en-US', label: 'English' },
  { value: 'pt-BR', label: 'Português' },
  { value: 'es-ES', label: 'Español' },
] as const;
