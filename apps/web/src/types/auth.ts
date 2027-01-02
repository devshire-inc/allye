export interface User {
  id: string
  email: string
  name: string
  avatar_url?: string
  type?: string
  status?: string
  language?: string
  metadata?: string
  created_at?: string
  updated_at?: string
}

export interface Tenant {
  id: string
  name: string
  type: string
  mfaRequired?: boolean
  plan?: {
    id: string
    name: string
    type: string
  }
}

/** An organization the person can open (ALY-331). */
export interface Organization {
  id: string
  name: string
}

export interface Team {
  id: string
  name: string
  description?: string
}

export interface TeamMembership {
  id: string
  name: string
  description?: string
  prefix?: string
  role: 'owner' | 'admin' | 'member' | 'viewer'
}

export interface ProfileResponse {
  user: User
  tenant: Tenant
  teams: TeamMembership[]
  team?: Team
  permissions: string[]
  mfaEnrolled?: boolean
  /** Web identity only; absent means not required. Never persisted in the profile cache (ALY-244 AC-06). */
  termsAcceptanceRequired?: boolean
  termsVersions?: TermsVersions
  /** Web identity only; false for a social-only account. Missing means true. Never persisted (ALY-250 D-100). */
  hasPassword?: boolean
  authProviders?: AuthProvider[]
  /** Web session only: the organizations the person can switch to, by name. Never persisted (ALY-331 D-05). */
  organizations?: Organization[]
}

export type AuthProvider = 'google' | 'github'

export interface TermsVersions {
  terms: string
  privacy: string
}

/** 'unknown' until the first network profile of the session resolves; in memory only. */
export type TermsAcceptance = 'unknown' | 'required' | 'satisfied'

export interface MfaLoginResponse {
  // Normal login fields (when MFA not required)
  accessToken?: string
  refreshToken?: string
  user?: User
  tenant?: Tenant
  // MFA fields (when MFA required)
  mfaRequired?: boolean
  mfaEnrolled?: boolean
  /** Opaque in-memory ticket (ALY-228); the Supabase tokens never reach the client. */
  mfaTicket?: string
}

export interface MfaStatus {
  /** Whether the person has an authenticator app. */
  enrolled: boolean
  factorType?: string
  /** How many passkeys the person has; absent in an older API. */
  passkeys?: number
  /** A passkey is the only proof that the person has and must give. */
  passkeyOnly?: boolean
}

export interface AuthState {
  user: User | null
  tenant: Tenant | null
  teams: TeamMembership[]
  currentTeamId: string | null
  team: Team | null
  permissions: string[]
  isAuthenticated: boolean
  isLoading: boolean
}

export interface LoginCredentials {
  email: string
  password: string
}

export interface AuthTokens {
  access_token: string
  refresh_token: string
}

export interface PasswordStrength {
  score: number
  label: string
  color: string
}

export function calculatePasswordStrength(password: string): PasswordStrength {
  if (!password) return { score: 0, label: 'None', color: 'bg-muted' }

  let score = 0

  // Length check
  if (password.length >= 8) score++
  if (password.length >= 12) score++

  // Complexity checks
  if (/[a-z]/.test(password) && /[A-Z]/.test(password)) score++
  if (/\d/.test(password)) score++
  if (/[^a-zA-Z0-9]/.test(password)) score++

  const labels = ['Weak', 'Fair', 'Good', 'Strong', 'Very Strong']
  const colors = ['bg-red-500', 'bg-orange-500', 'bg-yellow-500', 'bg-blue-500', 'bg-green-500']

  return {
    score: Math.min(score, 4),
    label: labels[Math.min(score, 4)],
    color: colors[Math.min(score, 4)]
  }
}
