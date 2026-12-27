import { Inject, Injectable } from '@nestjs/common';
import { SupabaseClient, createClient, type JwtPayload } from '@supabase/supabase-js';
import { APP_CONFIG } from '../../common/tokens';
import { AppConfig } from '../../config/app-config';
import { isAdminEmail } from './admin-emails';
import { AuthPrincipal, PlatformRole, isPlatformRole } from './roles';

@Injectable()
export class SupabaseAuthService {
  private client: SupabaseClient | null = null;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  isConfigured(): boolean {
    return Boolean(
      this.config.supabase.url &&
        (this.config.supabase.publicKey || this.config.supabase.apiKey),
    );
  }

  async verifyAccessToken(token: string): Promise<AuthPrincipal | null> {
    if (!this.isConfigured()) {
      return null;
    }

    // Supabase manages the JWKS cache and the Auth fallback for symmetric tokens.
    const { data, error } = await this.getClient().auth.getClaims(token);
    if (error || !data?.claims.sub || data.claims.role !== 'authenticated') return null;
    return this.toPrincipal(data.claims);
  }

  private getClient(): SupabaseClient {
    if (this.client) {
      return this.client;
    }

    this.client = createClient(
      this.config.supabase.url!,
      this.config.supabase.publicKey || this.config.supabase.apiKey!,
      {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
          detectSessionInUrl: false,
        },
      },
    );
    return this.client;
  }

  private toPrincipal(identity: JwtPayload): AuthPrincipal {
    const isAnonymous = Boolean(identity.is_anonymous);

    const roles: unknown = identity.app_metadata?.roles;
    const hasRole = (name: string) => !isAnonymous && Array.isArray(roles) && roles.includes(name);
    return {
      userId: identity.sub,
      sessionId: typeof identity.session_id === 'string' ? identity.session_id : undefined,
      eduEditor: hasRole('edu_editor'),
      eduReviewer: hasRole('edu_reviewer'),
      // A Supabase anonymous identity is stable enough for auth.uid()/RLS, but
      // it must not inherit viewer/editor/admin authorization from metadata.
      role: isAnonymous ? 'anonymous' : this.extractRole(identity),
      tier: isAnonymous ? 'anon' : 'user',
      source: 'supabase',
      email: identity.email,
      name: this.extractDisplayName(identity),
      avatarUrl: this.extractAvatarUrl(identity),
    };
  }

  /** Authorization only trusts server-controlled app_metadata. */
  private extractRole(identity: JwtPayload): PlatformRole {
    if (isAdminEmail(identity.email, this.config.auth.adminEmails)) {
      return 'admin';
    }

    const appMetadata = identity.app_metadata || {};
    const direct = appMetadata.platform_role || appMetadata.role;
    if (isPlatformRole(direct) && direct !== 'anonymous') {
      return direct;
    }

    const roles = appMetadata.roles;
    if (Array.isArray(roles)) {
      for (const candidate of roles) {
        if (isPlatformRole(candidate) && candidate !== 'anonymous') {
          return candidate;
        }
      }
    }

    return 'viewer';
  }

  private extractDisplayName(identity: JwtPayload): string | undefined {
    const metadata = identity.user_metadata || {};
    const value =
      metadata.display_name ||
      metadata.name ||
      metadata.full_name ||
      metadata.user_name ||
      metadata.preferred_username;
    return typeof value === 'string' && value.trim()
      ? value.trim()
      : identity.email;
  }

  private extractAvatarUrl(identity: JwtPayload): string | undefined {
    const metadata = identity.user_metadata || {};
    const value =
      metadata.avatar_url || metadata.picture || metadata.avatar || metadata.profile_image;
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }
}
