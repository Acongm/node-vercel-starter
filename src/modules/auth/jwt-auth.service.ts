import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { APP_CONFIG } from '../../common/tokens';
import { AppConfig } from '../../config/app-config';
import { extractAccessToken } from './bearer-token';
import {
  AuthPrincipal,
  createAnonymousPrincipal,
  isPlatformRole,
} from './roles';
import { SupabaseAuthService } from './supabase-auth.service';

interface JwtClaims {
  sub?: string;
  role?: string;
  name?: string;
  email?: string;
  typ?: string;
}

@Injectable()
export class JwtAuthService {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly jwtService: JwtService,
    private readonly supabaseAuth: SupabaseAuthService,
  ) {}

  async resolvePrincipal(request: Request): Promise<AuthPrincipal> {
    const token = extractAccessToken(request);
    if (!token) {
      return createAnonymousPrincipal();
    }

    return this.verifyAccessToken(token);
  }

  async verifyAccessToken(token: string): Promise<AuthPrincipal> {
    const supabasePrincipal = await this.supabaseAuth.verifyAccessToken(token);
    if (supabasePrincipal) {
      return supabasePrincipal;
    }

    // Temporary compatibility path while legacy local/admin sessions are
    // migrated. New callers must use Supabase access tokens.
    const localPrincipal = await this.tryVerifyLocalAccessToken(token);
    if (localPrincipal) {
      return localPrincipal;
    }

    const adminPrincipal = await this.tryVerifyAdminSession(token);
    if (adminPrincipal) {
      return adminPrincipal;
    }

    throw new UnauthorizedException({
      code: 'INVALID_TOKEN',
      message: 'Invalid or expired access token.',
    });
  }

  private async tryVerifyLocalAccessToken(
    token: string,
  ): Promise<AuthPrincipal | null> {
    const secret = this.config.auth.jwtSecret;
    if (!secret) return null;

    try {
      const payload = await this.jwtService.verifyAsync<JwtClaims>(token, {
        secret,
      });
      if (payload.typ !== 'access' || !payload.sub) {
        return null;
      }
      if (!isPlatformRole(payload.role) || payload.role === 'anonymous') {
        return null;
      }

      return {
        userId: payload.sub,
        role: payload.role,
        tier: 'user',
        email: payload.email,
        name: payload.name || payload.email,
        source: 'local',
      };
    } catch {
      return null;
    }
  }

  private async tryVerifyAdminSession(
    token: string,
  ): Promise<AuthPrincipal | null> {
    const { jwtSecret, adminUsername, adminPassword } = this.config.auth;
    if (!jwtSecret || !adminUsername || !adminPassword) {
      return null;
    }

    try {
      const payload = await this.jwtService.verifyAsync<JwtClaims>(token, {
        secret: jwtSecret,
      });

      if (payload.typ || payload.role !== 'admin' || payload.sub !== adminUsername) {
        return null;
      }

      return {
        userId: payload.sub || adminUsername,
        role: 'admin',
        tier: 'user',
        name: payload.name || adminUsername,
        source: 'admin-session',
      };
    } catch {
      return null;
    }
  }
}
