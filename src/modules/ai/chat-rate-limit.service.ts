import { createHash } from 'node:crypto';
import { SupabaseAdminClientService } from '../admin-insights/supabase-admin-client.service';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { AuthTier } from '../auth/roles';

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: string;
  tier: AuthTier;
}

@Injectable()
export class ChatRateLimitService {
  constructor(private readonly supabase: SupabaseAdminClientService) {}

  async consume(input: {
    tier: AuthTier;
    userId?: string | null;
    clientId?: string;
    serviceId?: string;
    limit: number;
  }): Promise<RateLimitDecision> {
    const identity = input.serviceId
      ? `svc:${input.serviceId}`
      : input.userId
      ? input.tier === 'user'
        ? `user:${input.userId}`
        : `anon-user:${input.userId}`
      : `anon:${input.clientId || 'anonymous'}`;
    const limit = Math.max(0, Math.floor(input.limit));
    const { data: used, error } = await this.supabase.getClient().rpc('consume_chat_quota', {
      p_actor_hash: createHash('sha256').update(identity).digest('hex'),
      p_limit: limit,
    });
    if (error || (used !== null && !Number.isInteger(used))) {
      throw new ServiceUnavailableException('Chat quota is unavailable.');
    }
    const reset = new Date();
    reset.setUTCHours(24, 0, 0, 0);
    return {
      allowed: used !== null,
      limit,
      remaining: used === null ? 0 : Math.max(0, limit - used),
      resetAt: reset.toISOString(),
      tier: input.tier,
    };
  }
}
