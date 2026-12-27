import { capabilities } from './capabilities';
import {
  Inject,
  Injectable,
  NotImplementedException,
  UnauthorizedException,
} from '@nestjs/common';
import { APP_CONFIG } from '../../common/tokens';
import { AppConfig } from '../../config/app-config';
import { AccessTokenService } from './access-token.service';
import { AdminSessionService } from './admin-session.service';
import { AuthUsersService } from './auth-users.service';
import { LoginDto } from './dto/login.dto';
import type { Request } from 'express';
import { appLogger } from '../../common/app-logger';
import { SupabaseRequestClientService } from './supabase-request-client.service';
import { extractAccessToken } from './bearer-token';
import { resolveUserInfo, type ProfileRow } from '../user/user-info';
import { AuthPrincipal } from './roles';

@Injectable()
export class AuthService {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly adminSession: AdminSessionService,
    private readonly users: AuthUsersService,
    private readonly supabaseClients: SupabaseRequestClientService,
    private readonly accessTokens: AccessTokenService,
  ) {}

  /**
   * Browser-safe Supabase publishable config. Never includes service_role.
   * Chat/Portal fetch this when NEXT_PUBLIC_SUPABASE_* was not baked at build.
   */
  publicConfig() {
    const supabaseUrl = this.config.supabase.url?.trim() || null;
    const supabaseAnonKey = this.config.supabase.publicKey?.trim() || null;
    return {
      supabaseUrl,
      supabaseAnonKey,
      configured: Boolean(supabaseUrl && supabaseAnonKey),
    };
  }

  mode() {
    const adminConfigured = this.adminSession.isConfigured();
    const oauth = this.config.auth.oauth;
    return {
      authMode: adminConfigured ? 'jwt' : this.config.auth.mode,
      adminLoginConfigured: adminConfigured,
      localLoginEnabled: Boolean(this.config.auth.jwtSecret) && this.config.auth.mode !== 'external',
      registrationOpen: false,
      supabaseJwtConfigured: Boolean(this.config.supabase.url && (this.config.supabase.publicKey || this.config.supabase.apiKey)),
      oauthConfigured: {
        github: Boolean(this.config.auth.jwtSecret && oauth.githubClientId && oauth.githubClientSecret),
        google: Boolean(this.config.auth.jwtSecret && oauth.googleClientId && oauth.googleClientSecret),
      },
      roles: ['anonymous', 'viewer', 'editor', 'admin'],
      tiers: ['anon', 'user'],
      note:
        'Password login: admin env credentials or seeded local users (registration is closed). OAuth: GET /api/auth/oauth/providers. Supabase JWT uses app_metadata.role; AUTH_ADMIN_EMAILS grants admin.',
      adminEmailsConfigured: this.config.auth.adminEmails.length > 0,
    };
  }

  async login(dto: LoginDto) {
    if (this.config.auth.mode === 'external') {
      throw new NotImplementedException(
        'AUTH_MODE=external should use OAuth (/api/auth/oauth/...) or your identity provider.',
      );
    }

    const identifier = (dto.email || dto.username || '').trim();
    const password = dto.password || '';

    if (
      this.adminSession.isConfigured() &&
      this.adminSession.validateCredentials(identifier, password)
    ) {
      return this.adminSession.login(identifier, password);
    }

    if (identifier && password) {
      const user = await this.users.authenticateLocal(identifier, password);
      if (user) {
        return this.accessTokens.issueForUser(user);
      }
    }

    if (this.adminSession.isConfigured() || identifier) {
      throw new UnauthorizedException('Invalid username or password.');
    }

    const user = {
      id: dto.username || 'anonymous',
      name: dto.username || 'Anonymous',
      roles: this.config.auth.mode === 'none' ? ['anonymous'] : ['user'],
      role: this.config.auth.mode === 'none' ? 'anonymous' : 'viewer',
      tier: this.config.auth.mode === 'none' ? 'anon' : 'user',
    };

    if (this.config.auth.mode === 'none') {
      return { authMode: 'none', user };
    }

    throw new UnauthorizedException(
      'Login requires a seeded local account, AUTH_ADMIN_* credentials, or OAuth.',
    );
  }

  principalResponse(principal: AuthPrincipal) {
    const authenticated = principal.tier === 'user';
    return {
      authenticated,
      role: principal.role,
      tier: principal.tier,
      source: principal.source,
      user: authenticated
        ? {
            id: principal.userId,
            name: principal.name,
            email: principal.email,
            role: principal.role,
            roles: [principal.role],
            tier: principal.tier,
          }
        : {
            id: null,
            name: 'Anonymous',
            role: 'anonymous',
            roles: ['anonymous'],
            tier: 'anon',
          },
    };
  }

  /**
   * Keycloak-like session check. Email and OAuth both resolve through the
   * same principal (cookie or Bearer). Does not require public-config.
   */
  async sessionResponse(request: Request, principal: AuthPrincipal) {
    const accessToken = extractAccessToken(request);
    const publicConfig = this.publicConfig();
    const authenticated = principal.tier === 'user' && Boolean(principal.userId);
    // __CUSTOM__TAG__ 应用资料优先于 OAuth 原始字段，资料读取异常不改变登录状态。
    type DisplayProfile = Pick<ProfileRow, 'display_name' | 'avatar_url'>;
    let profile: DisplayProfile | null = null;
    if (authenticated && principal.source === 'supabase' && principal.userId) {
      const { data, error } = await this.supabaseClients.create(request)
        .from('profiles')
        .select('display_name, avatar_url')
        .eq('id', principal.userId)
        .abortSignal(AbortSignal.timeout(1200))
        .maybeSingle<DisplayProfile>();
      if (error) appLogger.warn({ event: 'auth.session.profile.unavailable' });
      else profile = data;
    }
    const userInfo =
      principal.userId && principal.source === 'supabase'
        ? resolveUserInfo(principal, profile)
        : null;

    return {
      authenticated,
      capabilities: capabilities(principal),
      configured: publicConfig.configured,
      isAnonymous: principal.tier === 'anon' && Boolean(principal.userId),
      user: principal.userId
        ? {
            id: principal.userId,
            email: principal.email ?? null,
            name: profile?.display_name?.trim() || principal.name || null,
            avatarUrl: profile?.avatar_url?.trim() || principal.avatarUrl || null,
          }
        : null,
      userInfo,
      accessToken: accessToken ?? null,
    };
  }

  /** OIDC-style userinfo: same identity for email and third-party login. */
  userInfoResponse(principal: AuthPrincipal) {
    if (!principal.userId) {
      throw new UnauthorizedException({
        code: 'AUTH_REQUIRED',
        message: 'Missing Supabase access token.',
      });
    }
    return {
      sub: principal.userId,
      email: principal.email ?? null,
      name: principal.name ?? null,
      picture: principal.avatarUrl ?? null,
      userInfo: resolveUserInfo(principal, null),
    };
  }
}
