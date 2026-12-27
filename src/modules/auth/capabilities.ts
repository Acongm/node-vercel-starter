import type { AuthPrincipal } from './roles';

/** 平台管理和教研是独立授权，前端入口和 API 守卫共用相同判断。 */
export const capabilities = (principal?: AuthPrincipal) => {
  const authenticated = principal?.tier === 'user' && Boolean(principal.userId);
  const teaching = authenticated && principal?.source === 'supabase';
  return {
    admin: authenticated && principal?.role === 'admin',
    eduEditor: teaching && principal?.eduEditor === true,
    eduReviewer: teaching && principal?.eduReviewer === true,
  };
};
