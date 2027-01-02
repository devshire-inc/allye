import { ConflictException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import { createClient, SupabaseClient, type SupportedStorage } from '@supabase/supabase-js';
import { withForwardedIp } from '../../common/client-ip/with-forwarded-ip.js';
import { LoggerService } from '../../common/logging/logger.service.js';
import { mapGoTrueError } from './supabase-error.mapper.js';
import { AuthBoundaryError } from '../../common/http/auth-boundary-error.js';
import { getFrontendUrl } from '../../config/environments.js';

/** A failed password sign-in with the status and code Supabase answered, so callers can tell a rejection from an outage. */
export class SupabaseSignInError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly code: string | undefined,
  ) {
    super(message);
    this.name = 'SupabaseSignInError';
  }
}

/** True only when Supabase rejected the credentials themselves (not an outage, rate limit or unconfirmed email). */
export function isCredentialRejection(error: unknown): boolean {
  if (!(error instanceof SupabaseSignInError)) return false;
  if (error.code !== undefined) return error.code === 'invalid_credentials';
  // Fallback for GoTrue versions that send no code.
  return error.status === 400 && /invalid login credentials/i.test(error.message);
}

/** GoTrue rejected the TOTP code itself (a wrong or expired code), as opposed to an outage; carries no provider text. */
export class SupabaseMfaCodeRejectedError extends Error {
  constructor() {
    super('mfa_code_rejected');
    this.name = 'SupabaseMfaCodeRejectedError';
  }
}

/** createPendingUser: the provider already has an account with this address (ALY-94 D-11). */
export class ProviderAddressTakenError extends Error {
  constructor() {
    super('auth.link_target_failed');
    this.name = 'ProviderAddressTakenError';
  }
}

/** A Supabase session held server-side only (ALY-225 BR-04). */
export interface SupabaseSessionTokens {
  accessToken: string;
  refreshToken: string;
}

@Injectable()
export class SupabaseService {
  private static readonly LOOKUP_PAGE_SIZE = 1000;
  private static readonly MAX_LOOKUP_PAGES = 100;
  private adminClient: SupabaseClient;
  private readonly supabaseUrl: string;
  private readonly supabaseAnonKey: string;
  private readonly supabaseServiceKey: string;
  private publicClient: SupabaseClient;

  constructor(private configService: ConfigService) {
    const supabaseUrl = this.configService.get<string>('SUPABASE_URL');
    const supabaseServiceKey = this.configService.get<string>('SUPABASE_SERVICE_ROLE_KEY');
    const supabaseAnonKey = this.configService.get<string>('SUPABASE_ANON_KEY');

    if (!supabaseUrl || !supabaseServiceKey || !supabaseAnonKey) {
      throw new Error('SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and SUPABASE_ANON_KEY are required');
    }

    this.supabaseUrl = supabaseUrl;
    this.supabaseAnonKey = supabaseAnonKey;
    this.supabaseServiceKey = supabaseServiceKey;

    // ✅ Admin Client - Para operações administrativas (update password, etc)
    this.adminClient = createClient(supabaseUrl, supabaseServiceKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
      global: { fetch: withForwardedIp() },
    });

    // ✅ Public Client - Para login, signup, operações públicas
    this.publicClient = createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
      global: { fetch: withForwardedIp() },
    });
  }

  /**
   * A fresh PKCE client for ONE OAuth flow step (ALY-225.9). It owns `storage` (a per-request map, discarded after
   * the call), never touches the shared publicClient and never refreshes. persistSession is true only so that the
   * client uses the given storage (auth-js ignores `storage` otherwise); nothing outlives the request.
   */
  createPkceClient(storage: SupportedStorage): SupabaseClient {
    return createClient(this.supabaseUrl, this.supabaseAnonKey, {
      auth: {
        flowType: 'pkce',
        storage,
        storageKey: 'ob',
        persistSession: true,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      global: { fetch: withForwardedIp() },
    });
  }

  async createUser(email: string, password: string, userData: { name: string }) {
    try {
      // Usando signUp em vez de admin.createUser (que requer service role)
      const { data, error } = await this.publicClient.auth.signUp({
        email,
        password,
        options: {
          data: {
            name: userData.name,
          },
          // the provider adds its session to this address, and only /verify-email removes it from the bar (ALY-94)
          emailRedirectTo: `${getFrontendUrl()}/verify-email`,
        },
      });

      if (error) {
        throw mapGoTrueError(error, 'createUser') ?? new Error(`Supabase Auth error: ${error.message}`);
      }

      // Supabase returns identities: [] (empty) when the email already exists,
      // as a fake-success to prevent email enumeration attacks.
      if (!data.user?.identities || data.user.identities.length === 0) {
        throw new ConflictException('users.email_already_exists');
      }

      return data.user;
    } catch (error) {
      throw error;
    }
  }

  /**
   * Creates (or locates) the user for a link our own mailer sends (ALY-225 BR-02). admin.generateLink is used only to
   * create the user and read its id; the GoTrue action_link and hashed_token are discarded here and never returned,
   * emailed or logged. Errors carry no provider text.
   */
  async createLinkTarget(
    type: 'invite' | 'signup' | 'recovery',
    email: string,
    opts?: { data?: Record<string, unknown>; redirectTo?: string },
  ): Promise<{ userId: string }> {
    const options = { ...(opts?.data && { data: opts.data }), ...(opts?.redirectTo && { redirectTo: opts.redirectTo }) };
    const params =
      type === 'signup'
        ? { type: 'signup' as const, email, password: randomBytes(24).toString('base64url'), options }
        : { type, email, options };
    const { data, error } = await this.adminClient.auth.admin.generateLink(params as any);
    const userId = data?.user?.id;
    if (error || !userId) {
      LoggerService.logError('Failed to create link target', { data: { type, status: (error as any)?.status } });
      throw new Error('auth.link_target_failed');
    }
    return { userId };
  }

  /** Creates the unconfirmed user with a fixed id and sends nothing (our own mailer sends the invite). */
  async createPendingUser(email: string, userData: { name: string }, userId?: string): Promise<{ id: string }> {
    const { data, error } = await this.adminClient.auth.admin.createUser({
      ...(userId && { id: userId }),
      email,
      email_confirm: false,
      user_metadata: { name: userData.name },
    });
    if (error || !data?.user?.id) {
      LoggerService.logError('Failed to create pending user', { data: { status: (error as any)?.status } });
      const code = (error as { code?: string } | null)?.code;
      if (code === 'email_exists' || code === 'user_already_exists') throw new ProviderAddressTakenError();
      throw new Error('auth.link_target_failed');
    }
    return { id: data.user.id };
  }

  /**
   * The account with this id, or null only when the provider says that there is none (ALY-94 D-10, D-11). Any other
   * failure throws: a provider that does not answer is not "missing".
   */
  async findAuthUser(userId: string): Promise<{ createdAt: Date } | null> {
    const { data, error } = await this.adminClient.auth.admin.getUserById(userId);
    if (error) {
      const { status, code } = error as { status?: number; code?: string };
      if (status === 404 || code === 'user_not_found') return null;
      LoggerService.logError('Failed to read user', { data: { status } });
      throw mapGoTrueError(error, 'findAuthUser') ?? new Error('auth.user_lookup_failed');
    }
    if (!data?.user) throw new Error('auth.user_lookup_failed');
    return { createdAt: new Date(data.user.created_at) };
  }

  /**
   * Looks a GoTrue user up by email (exact, case-insensitive) and returns its id, or null when none matches (ALY-243.4).
   * auth-js 2.71 has no email filter on the admin API, so this scans listUsers pages of 1000 until a short page. It does not trust the `nextPage` header
   * (auth-js parses only one digit of it) and stops after MAX_LOOKUP_PAGES pages with an error instead of guessing.
   * Any admin API failure throws: null always means "scanned everything, no such user". Logs carry no email.
   */
  async findUserIdByEmail(email: string): Promise<string | null> {
    const wanted = (email ?? '').trim().toLowerCase();
    if (!wanted) throw new Error('auth.user_lookup_failed');
    for (let page = 1; page <= SupabaseService.MAX_LOOKUP_PAGES; page += 1) {
      const { data, error } = await this.adminClient.auth.admin.listUsers({ page, perPage: SupabaseService.LOOKUP_PAGE_SIZE });
      if (error || !data) {
        LoggerService.logError('Failed to list users', { data: { status: (error as { status?: number } | null)?.status, page } });
        throw new Error('auth.user_lookup_failed');
      }
      const users = data.users ?? [];
      const hit = users.find((u) => typeof u.email === 'string' && u.email.trim().toLowerCase() === wanted);
      if (hit) return hit.id;
      if (users.length < SupabaseService.LOOKUP_PAGE_SIZE) return null;
    }
    LoggerService.logError('User directory larger than the lookup limit', { data: { pages: SupabaseService.MAX_LOOKUP_PAGES } });
    throw new Error('auth.user_lookup_too_large');
  }

  /**
   * Creates a CONFIRMED user with a password (the access link already proved the mailbox) and sends nothing. `id` pins
   * the GoTrue id (D-103 adoption of a legacy local row). The password goes only to GoTrue and is never logged.
   */
  async createConfirmedUser(params: { email: string; password: string; name: string; id?: string }): Promise<{ id: string }> {
    const { data, error } = await this.adminClient.auth.admin.createUser({
      ...(params.id && { id: params.id }),
      email: params.email,
      password: params.password,
      email_confirm: true,
      user_metadata: { name: params.name },
    });
    if (error || !data?.user?.id) {
      LoggerService.logError('Failed to create confirmed user', { data: { status: (error as { status?: number } | null)?.status } });
      throw new Error('auth.user_create_failed');
    }
    return { id: data.user.id };
  }

  /** Whether GoTrue has confirmed the user's email (admin lookup by id); fails closed with no provider text. */
  async isEmailConfirmed(userId: string): Promise<boolean> {
    const { data, error } = await this.adminClient.auth.admin.getUserById(userId);
    if (error || !data?.user) {
      LoggerService.logError('Failed to read user confirmation', { data: { status: (error as any)?.status } });
      throw new Error('auth.user_lookup_failed');
    }
    return !!data.user.email_confirmed_at;
  }

  /**
   * Which sign-in methods the user has in Supabase Auth (ALY-249): a password (`email` identity) and the linked social
   * providers. Returns only these derived values, never tokens or identity data; fails with a code-only error.
   */
  async getAuthMethods(userId: string): Promise<{ hasPassword: boolean; providers: Array<'google' | 'github'> }> {
    const { data, error } = await this.adminClient.auth.admin.getUserById(userId);
    if (error || !data?.user) {
      LoggerService.logError('Failed to read user auth methods', { data: { status: (error as { status?: number } | null)?.status } });
      throw new Error('auth.user_lookup_failed');
    }
    const linked = new Set((data.user.identities ?? []).map((identity) => identity.provider));
    const providers = (['google', 'github'] as const).filter((provider) => linked.has(provider));
    return { hasPassword: linked.has('email'), providers };
  }

  async getUserById(userId: string) {
    try {
      // Usando getUser em vez de admin.getUserById
      const { data: { user }, error } = await this.publicClient.auth.getUser();

      if (error) {
        throw mapGoTrueError(error, 'getUserById') ?? new Error(`Supabase getUser error: ${error.message}`);
      }

      // Verificar se o usuário logado é o mesmo que está sendo consultado
      if (user?.id !== userId) {
        throw new Error('Unauthorized: Can only get current user info');
      }

      return user;
    } catch (error) {
      throw error;
    }
  }

  async signInWithPassword(email: string, password: string) {
    try {
      LoggerService.logInfo('Supabase signInWithPassword initiated', { user: { email } });
      
      const { data, error } = await this.passwordClient().auth.signInWithPassword({
        email,
        password,
      });

      if (error) {
        const rateLimited = mapGoTrueError(error, 'signInWithPassword');
        if (rateLimited) throw rateLimited;
        throw new SupabaseSignInError(
          `Supabase signIn error: ${error.message}`,
          typeof error.status === 'number' ? error.status : undefined,
          typeof error.code === 'string' ? error.code : undefined,
        );
      }

      LoggerService.logInfo('Supabase login successful', { user: { id: data.user?.id } });
      return data;  // Return full data (user + session) instead of just data.user
    } catch (error: any) {
      throw error;
    }
  }

  async resetPasswordForEmail(email: string) {
    try {
      LoggerService.logInfo('Initiating password reset email', { user: { email } });
      
      const { error } = await this.publicClient.auth.resetPasswordForEmail(email, {
        redirectTo: `${getFrontendUrl()}/reset-password`,
      });

      if (error) {
        throw mapGoTrueError(error, 'resetPasswordForEmail') ?? new Error(`Failed to send password reset email: ${error.message}`);
      }

      LoggerService.logInfo('Password reset email sent successfully', { user: { email } });
      return true;
    } catch (error) {
      // Re-throw com contexto adicional
      if (error instanceof AuthBoundaryError) throw error;
      if (error instanceof Error) {
        throw new Error(`SupabaseService.resetPasswordForEmail failed: ${error.message}`);
      }
      throw new Error(`SupabaseService.resetPasswordForEmail failed with unknown error`);
    }
  }

  async verifyPassword(email: string, password: string) {
    try {
      const { error } = await this.passwordClient().auth.signInWithPassword({
        email,
        password,
      });

      // Se não há erro, a senha está correta
      if (!error) {
        return true;
      }

      // Se há erro de autenticação, senha incorreta
      const rateLimited = mapGoTrueError(error, 'verifyPassword');
      if (rateLimited) throw rateLimited;
      return false;
    } catch (error) {
      if (error instanceof AuthBoundaryError) throw error;
      // Em caso de erro na verificação, retorna false (credenciais inválidas)
      LoggerService.logInfo('Password verification failed', { user: { email } });
      return false;
    }
  }

  async updateUserPassword(userId: string, newPassword: string) {
    try {
      LoggerService.logInfo('Updating user password via admin API', { user: { id: userId } });
      
      // ✅ Usar Admin API para atualizar senha de usuário específico
      const { data, error } = await this.adminClient.auth.admin.updateUserById(userId, {
        password: newPassword,
      });

      if (error) {
        throw mapGoTrueError(error, 'updateUserPassword') ?? new Error(`Failed to update user password via admin API: ${error.message}`);
      }

      LoggerService.logInfo('Password update successful via admin API', { user: { id: userId } });
      return true;
    } catch (error) {
      // Re-throw com contexto adicional
      if (error instanceof AuthBoundaryError) throw error;
      if (error instanceof Error) {
        throw new Error(`SupabaseService.updateUserPassword failed: ${error.message}`);
      }
      throw new Error(`SupabaseService.updateUserPassword failed with unknown error for user ${userId}`);
    }
  }

  async confirmUserEmail(userId: string) {
    try {
      LoggerService.logInfo('Confirming user email via admin API', { user: { id: userId } });
      
      // ✅ Usar Admin API para confirmar email do usuário
      const { data, error } = await this.adminClient.auth.admin.updateUserById(userId, {
        email_confirm: true,
      });

      if (error) {
        throw mapGoTrueError(error, 'confirmUserEmail') ?? new Error(`Failed to confirm user email via admin API: ${error.message}`);
      }

      LoggerService.logInfo('Email confirmation successful via admin API', { user: { id: userId } });
      return true;
    } catch (error) {
      // Re-throw com contexto adicional
      if (error instanceof AuthBoundaryError) throw error;
      if (error instanceof Error) {
        throw new Error(`SupabaseService.confirmUserEmail failed: ${error.message}`);
      }
      throw new Error(`SupabaseService.confirmUserEmail failed with unknown error for user ${userId}`);
    }
  }

  /**
   * List MFA factors for a user via admin API
   */
  async listMfaFactors(userId: string) {
    try {
      const { data, error } = await this.adminClient.auth.admin.mfa.listFactors({ userId });
      if (error) {
        throw mapGoTrueError(error, 'listMfaFactors') ?? new Error(`Supabase listMfaFactors error: ${error.message}`);
      }
      return data;
    } catch (error) {
      LoggerService.logError('Failed to list MFA factors', {
        error: error instanceof Error ? error : new Error(String(error)),
        user: { id: userId },
      });
      throw error;
    }
  }

  /**
   * Delete an MFA factor for a user via admin API
   */
  async deleteMfaFactor(userId: string, factorId: string) {
    try {
      const { error } = await this.adminClient.auth.admin.mfa.deleteFactor({ id: factorId, userId });
      if (error) {
        throw mapGoTrueError(error, 'deleteMfaFactor') ?? new Error(`Supabase deleteMfaFactor error: ${error.message}`);
      }
      LoggerService.logInfo('MFA factor deleted', { user: { id: userId }, data: { factorId } });
    } catch (error) {
      LoggerService.logError('Failed to delete MFA factor', {
        error: error instanceof Error ? error : new Error(String(error)),
        user: { id: userId },
      });
      throw error;
    }
  }

  /** Stable, secret-free log line for a failed MFA call: only the op name and the HTTP status (BR-08). */
  private logMfaError(op: string, error: unknown): void {
    const status = (error as { status?: unknown } | null)?.status;
    LoggerService.logWarn(`auth_bridge_event type=mfa_supabase_error op=${op} status=${typeof status === 'number' ? status : 'unknown'}`);
  }

  /**
   * For the sign-in with a password: the provider asks public callers for its own human check, and a caller with the secret key
   * not. A client of its own for each call, because the signed-in session would replace the key of a shared one.
   */
  private passwordClient(): SupabaseClient {
    return this.throwawayClient(this.supabaseServiceKey);
  }

  private throwawayClient(key = this.supabaseAnonKey): SupabaseClient {
    return createClient(this.supabaseUrl, key, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
      global: { fetch: withForwardedIp() },
    });
  }

  /**
   * A throwaway client acting as one user (ALY-225 D-04): the session lives only in this call and is never returned
   * to a browser. Errors carry no provider text, token or code.
   */
  private async clientFor(session: SupabaseSessionTokens): Promise<SupabaseClient> {
    const client = this.throwawayClient();
    const { error } = await client.auth.setSession({ access_token: session.accessToken, refresh_token: session.refreshToken });
    if (error) {
      this.logMfaError('set_session', error);
      throw new Error('auth.mfa_session_unavailable');
    }
    return client;
  }

  /**
   * Exchanges a Supabase refresh token for a fresh session (the token rotates: the caller stores the new one).
   * Runs on its own throwaway client: auth-js keeps one in-flight refresh per client and would hand a concurrent
   * caller another user's result. The session must belong to `expectedUserId`.
   */
  async refreshSupabaseSession(refreshToken: string, expectedUserId: string): Promise<SupabaseSessionTokens> {
    const { data, error } = await this.throwawayClient().auth.refreshSession({ refresh_token: refreshToken });
    const session = data?.session;
    if (error || !session?.access_token || !session.refresh_token) {
      this.logMfaError('refresh', error);
      throw new Error('auth.mfa_session_unavailable');
    }
    if (session.user?.id !== expectedUserId) {
      this.logMfaError('refresh_user_mismatch', null);
      throw new Error('auth.mfa_session_mismatch');
    }
    return { accessToken: session.access_token, refreshToken: session.refresh_token };
  }

  /** Whether the address of this account was ever confirmed; null only when the provider says that there is no such account. */
  async readConfirmation(userId: string): Promise<{ confirmed: boolean } | null> {
    const { data, error } = await this.adminClient.auth.admin.getUserById(userId);
    if (error) {
      const { status, code } = error as { status?: number; code?: string };
      if (status === 404 || code === 'user_not_found') return null;
      LoggerService.logError('Failed to read user confirmation', { data: { status } });
      throw new Error('auth.user_lookup_failed');
    }
    if (!data?.user) throw new Error('auth.user_lookup_failed');
    return { confirmed: !!data.user.email_confirmed_at };
  }

  /**
   * Replaces an account whose address was never confirmed, or that is missing, by a new confirmed one with the same id and a
   * password nobody knows. Whoever prepared the old one loses its password, sessions, factors and identities. Only after the
   * person proved the address. When it fails between the two steps the account is missing, and the next call makes it.
   */
  async replaceUnconfirmedUser(user: { id: string; email: string; name: string }): Promise<void> {
    await this.deleteAuthUser(user.id);
    const created = await this.createConfirmedUser({ ...user, password: randomBytes(32).toString('base64url') });
    if (created.id !== user.id) throw new Error('auth.user_create_failed');
  }

  /**
   * A session for a person our server already authenticated in another way, without mail. Only for a confirmed address, because
   * the one-time token would confirm it, and only when the provider answers with this very account. The link is made for the
   * address the provider has for this id: for an unknown address it would create an account.
   */
  async createSessionFor(userId: string): Promise<{ access_token: string; refresh_token: string }> {
    try {
      const { data: found, error: lookupError } = await this.adminClient.auth.admin.getUserById(userId);
      const email = found?.user?.email;
      if (lookupError || !email) throw new Error('lookup');
      if (!found.user.email_confirmed_at) throw new Error('unconfirmed');
      const { data: link, error: linkError } = await this.adminClient.auth.admin.generateLink({ type: 'magiclink', email });
      const tokenHash = link?.properties?.hashed_token;
      if (linkError || !tokenHash) throw new Error('link');
      const { data: otp, error: otpError } = await this.throwawayClient().auth.verifyOtp({ token_hash: tokenHash, type: 'magiclink' });
      const session = otp?.session;
      if (otpError || !session?.access_token || !session.refresh_token) throw new Error('session');
      if (session.user?.id !== userId) throw new Error('other_user');
      return { access_token: session.access_token, refresh_token: session.refresh_token };
    } catch (error) {
      LoggerService.logError('Failed to create a server session', {
        data: { step: error instanceof Error ? error.message : 'unknown', userId },
      });
      throw new Error('auth.session_create_failed');
    }
  }

  /** Enrolls a TOTP factor for the session's user; returns the factor id and the secret material for the authenticator. */
  async mfaEnrollWithSession(
    session: SupabaseSessionTokens,
  ): Promise<{ factorId: string; qrCode: string; secret: string; uri: string }> {
    const client = await this.clientFor(session);
    const { data, error } = await client.auth.mfa.enroll({ factorType: 'totp' });
    if (error || !data?.id || !data.totp) {
      this.logMfaError('enroll', error);
      throw new Error('auth.mfa_enroll_failed');
    }
    return { factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret, uri: data.totp.uri };
  }

  /**
   * Challenge + verify of a TOTP factor with the session; resolves to the aal2 session. A rejected code throws
   * SupabaseMfaCodeRejectedError (expected traffic, not logged); anything else (outage, rate limit) throws a generic Error.
   */
  async mfaVerifyWithSession(session: SupabaseSessionTokens, factorId: string, code: string): Promise<SupabaseSessionTokens> {
    const client = await this.clientFor(session);
    const { data, error } = await client.auth.mfa.challengeAndVerify({ factorId, code });
    if (error) {
      const status = (error as { status?: number }).status;
      if (status === 400 || status === 401 || status === 403 || status === 422) throw new SupabaseMfaCodeRejectedError();
      this.logMfaError('verify', error);
      throw new Error('auth.mfa_verify_unavailable');
    }
    if (!data?.access_token || !data.refresh_token) {
      this.logMfaError('verify', null);
      throw new Error('auth.mfa_verify_unavailable');
    }
    return { accessToken: data.access_token, refreshToken: data.refresh_token };
  }

  /**
   * Validate a Supabase access token and extract AAL level, plus its `amr` entries when present
   * (`timestamp` in seconds since epoch; sudo-verify checks TOTP freshness with them, ALY-191 BR-02)
   */
  async validateSupabaseTokenAndGetAal(
    accessToken: string,
  ): Promise<{
    userId: string;
    email: string;
    aal: string;
    amr?: Array<{ method: string; timestamp: number }>;
    provider?: string;
    emailConfirmed?: boolean;
  }> {
    try {
      const { data: { user }, error } = await this.adminClient.auth.getUser(accessToken);
      if (error || !user) {
        throw mapGoTrueError(error, 'validateSupabaseTokenAndGetAal') ?? new Error(`Invalid Supabase token: ${error?.message || 'user not found'}`);
      }

      // Decode JWT to extract aal and amr claims (getUser above validated the token)
      const base64Payload = accessToken.split('.')[1];
      const payload = JSON.parse(Buffer.from(base64Payload, 'base64').toString('utf-8'));
      const aal = payload.aal || 'aal1';

      const provider = (user.app_metadata as { provider?: unknown } | undefined)?.provider;
      return {
        userId: user.id,
        email: user.email!,
        aal,
        ...(Array.isArray(payload.amr) && { amr: payload.amr }),
        ...(typeof provider === 'string' && { provider }),
        ...(user.email_confirmed_at !== undefined && { emailConfirmed: !!user.email_confirmed_at }),
      };
    } catch (error) {
      LoggerService.logError('Failed to validate Supabase token for MFA', {
        error: error instanceof Error ? error : new Error(String(error)),
      });
      throw error;
    }
  }

  async updateUserProfile(userId: string, profileData: { name?: string }) {
    try {
      LoggerService.logInfo('Updating user profile via admin API', { user: { id: userId } });
      
      // ✅ Usar Admin API para atualizar perfil de usuário específico
      const { data, error } = await this.adminClient.auth.admin.updateUserById(userId, {
        user_metadata: profileData,
      });

      if (error) {
        throw mapGoTrueError(error, 'updateUserProfile') ?? new Error(`Supabase updateUserProfile error: ${error.message}`);
      }

      LoggerService.logInfo('Profile update successful via admin API', { user: { id: userId } });
      return true;
    } catch (error) {
      // Re-throw com contexto adicional
      if (error instanceof AuthBoundaryError) throw error;
      if (error instanceof Error) {
        throw new Error(`SupabaseService.updateUserProfile failed: ${error.message}`);
      }
      throw new Error(`SupabaseService.updateUserProfile failed with unknown error for user ${userId}`);
    }
  }

  /**
   * Revokes every session and refresh token of a user by id (ALY-225 BR-13, BR-15, AC-24, AC-27).
   * supabase-js 2.57 / auth-js 2.71 expose only admin.signOut(jwt, scope), which needs a JWT, so a server-side session
   * is minted for the user (admin.generateLink magiclink + verifyOtp on the token_hash, never emailed, returned or
   * logged) and signed out with scope 'global'. Run it only after the email is confirmed: verifyOtp on a magiclink
   * confirms an unconfirmed address. Errors carry no provider text, token or email.
   */
  async revokeAllSessions(userId: string): Promise<void> {
    try {
      const { data: found, error: lookupError } = await this.adminClient.auth.admin.getUserById(userId);
      const email = found?.user?.email;
      if (lookupError || !email) throw new Error('lookup');
      const { data: link, error: linkError } = await this.adminClient.auth.admin.generateLink({ type: 'magiclink', email });
      const tokenHash = link?.properties?.hashed_token;
      if (linkError || !tokenHash) throw new Error('link');
      const { data: otp, error: otpError } = await this.publicClient.auth.verifyOtp({ token_hash: tokenHash, type: 'magiclink' });
      const jwt = otp?.session?.access_token;
      if (otpError || !jwt) throw new Error('session');
      const { error: signOutError } = await this.adminClient.auth.admin.signOut(jwt, 'global');
      if (signOutError) throw new Error('signout');
    } catch (error) {
      LoggerService.logError('Failed to revoke user sessions', {
        data: { step: error instanceof Error ? error.message : 'unknown', userId },
      });
      throw new Error('auth.session_revoke_failed');
    }
  }

  /**
   * Account-deletion variant (ALY-245.4, AC-09, AC-11): deletes the Auth user by id and treats "already gone" as
   * success ('not_found'). Any other failure throws a fixed `auth.user_delete_failed` error that carries no provider
   * text (it can embed the e-mail), and nothing here logs the e-mail or the provider message. A 429 keeps its
   * AuthBoundaryError. The admin `deleteUser` above is unchanged.
   */
  async deleteAuthUser(userId: string): Promise<'deleted' | 'not_found'> {
    const isNotFound = (e: unknown): boolean =>
      (e as { status?: number } | null)?.status === 404 || (e as { code?: string } | null)?.code === 'user_not_found';
    try {
      const { error } = await this.adminClient.auth.admin.deleteUser(userId);
      if (!error) return 'deleted';
      if (isNotFound(error)) return 'not_found';
      throw mapGoTrueError(error, 'deleteAuthUser') ?? new Error('auth.user_delete_failed');
    } catch (error) {
      if (error instanceof AuthBoundaryError) throw error;
      if (isNotFound(error)) return 'not_found';
      throw new Error('auth.user_delete_failed');
    }
  }

  async deleteUser(userId: string) {
    try {
      LoggerService.logInfo('Deleting user from Supabase', { user: { id: userId } });
      
      // Debug: verificar URL do frontend
      const frontendUrl = getFrontendUrl();
      LoggerService.logInfo('Frontend URL being used', { 
        user: { id: userId },
        data: { 
          frontendUrl,
          envFrontendUrl: process.env.FRONTEND_URL,
          nodeEnv: process.env.NODE_ENV
        }
      });
      
      // 1. Primeiro verificar se o usuário existe
      const { data: userData, error: getUserError } = await this.adminClient.auth.admin.getUserById(userId);
      
      if (getUserError) {
        const notFound =
          (getUserError as { status?: number }).status === 404 ||
          (getUserError as { code?: string }).code === 'user_not_found';
        if (!notFound) {
          // Network/5xx/auth errors are NOT "already deleted": surface them so the caller can retry.
          throw mapGoTrueError(getUserError, 'deleteUser') ?? new Error(`Failed to look up user in Supabase: ${getUserError.message}`);
        }
        LoggerService.logWarn('User not found in Supabase, considering deletion successful', {
          user: { id: userId },
        });
        return false; // Usuário não existe, consideramos sucesso
      }

      if (!userData.user) {
        LoggerService.logInfo('User not found in Supabase, considering deletion successful', { user: { id: userId } });
        return true;
      }

      LoggerService.logInfo('User found in Supabase, proceeding with deletion', {
        user: { id: userId }
      });
      
      // 2. Deletar o usuário
      const { data, error } = await this.adminClient.auth.admin.deleteUser(userId);

      if (error) {
        throw mapGoTrueError(error, 'deleteUser') ?? new Error(`Failed to delete user from Supabase: ${error.message}`);
      }

      LoggerService.logInfo('User deleted successfully from Supabase', { user: { id: userId } });
      return true;
    } catch (error) {
      // Re-throw com contexto adicional
      if (error instanceof AuthBoundaryError) throw error;
      if (error instanceof Error) {
        throw new Error(`SupabaseService.deleteUser failed: ${error.message}`);
      }
      throw new Error(`SupabaseService.deleteUser failed with unknown error for user ${userId}`);
    }
  }
}
