import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { appLogger } from '../../common/app-logger';
import type { RequestWithId } from '../../common/request-id.middleware';
import { extractAccessToken, isJwtExpired } from './bearer-token';
import { AuthPrincipal } from './roles';
import { SupabaseAuthService } from './supabase-auth.service';

export type SupabaseAuthenticatedRequest = RequestWithId & {
  auth?: AuthPrincipal;
};

@Injectable()
export class SupabaseAuthGuard implements CanActivate {
  constructor(private readonly supabaseAuth: SupabaseAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context
      .switchToHttp()
      .getRequest<SupabaseAuthenticatedRequest>();
    const token = extractAccessToken(request);

    if (!token) {
      throw new UnauthorizedException({
        code: 'AUTH_REQUIRED',
        message: 'Missing Supabase access token.',
      });
    }

    const startedAt = Date.now();
    const principal = await this.supabaseAuth.verifyAccessToken(token);
    appLogger.info({
      event: 'auth.verify',
      requestId: request.requestId,
      verified: Boolean(principal?.userId),
      durationMs: Date.now() - startedAt,
    });
    if (!principal?.userId) {
      const expired = isJwtExpired(token);
      throw new UnauthorizedException({
        code: expired ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN',
        message: expired
          ? 'Supabase access token has expired.'
          : 'Invalid or expired Supabase access token.',
      });
    }

    request.auth = principal;
    return true;
  }
}
