import { waitUntil } from '@vercel/functions';
import { appLogger } from './app-logger';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { AppConfig } from '../config/app-config';
import type { RouteGroup } from './request-route-meta';

export interface RequestLogEntry {
  requestId?: string;
  method: string;
  path: string;
  statusCode: number;
  durationMs: number;
  userId?: string;
  clientId?: string;
  callSource?: string;
  callerKind?: string;
  routeGroup?: RouteGroup;
  isStream?: boolean;
  origin?: string;
  userAgent?: string;
  errorMessage?: string;
}

let sinkClient: SupabaseClient | null = null;

function buildInsertRow(entry: RequestLogEntry) {
  return {
    request_id: entry.requestId ?? null,
    method: entry.method,
    path: entry.path,
    status_code: entry.statusCode,
    duration_ms: entry.durationMs,
    user_id: entry.userId ?? null,
    client_id: entry.clientId ?? null,
    origin: entry.origin ?? null,
    user_agent: entry.userAgent ?? null,
    error_message: entry.errorMessage ?? null,
    call_source: entry.callSource ?? null,
    caller_kind: entry.callerKind ?? null,
    is_stream: entry.isStream ?? false,
    route_group: entry.routeGroup ?? null,
  };
}

export function initRequestLogSink(config: AppConfig): void {
  const { url, serviceRoleKey, apiKey, requestSecret } = config.supabase;
  const apiKeyForSink = serviceRoleKey || apiKey;

  if (config.requestLogSink !== 'supabase' || !url || !apiKeyForSink) {
    sinkClient = null;
    return;
  }

  sinkClient = createClient(url, apiKeyForSink, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
    global: requestSecret
      ? {
          headers: {
            'x-api-secret': requestSecret,
          },
        }
      : undefined,
  });
}

export function isRequestLogSinkEnabled(): boolean {
  return sinkClient !== null;
}

export function recordRequestLog(entry: RequestLogEntry): void {
  if (!sinkClient) return;
  waitUntil(insertRequestLog(sinkClient, entry));
}

async function insertRequestLog(client: SupabaseClient, entry: RequestLogEntry) {
  try {
    await client.from('api_request_logs').insert(buildInsertRow(entry)).throwOnError();
  } catch {
    appLogger.warn({ event: 'http.log.failed', requestId: entry.requestId });
  }
}
