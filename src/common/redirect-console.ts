import type { NextFunction, Request, Response } from 'express';

const pages = new Set(['dashboard', 'login', 'debug', 'chat-insights', 'knowledge', 'llm-config', 'users', 'request-logs', 'data', 'education', 'notes']);

/** 仅重定向旧后台页面，不把 OAuth 回调、令牌或任意目标地址交给新域。 */
export const redirectConsole = (req: Request, res: Response, next: NextFunction) => {
  if (!['GET','HEAD'].includes(req.method) || !/^\/(?:fe(?:\/.*)?)?$/.test(req.path)) {
    return next();
  }
  const [, , page, nested] = req.path.split('/');
  const destination = new URL('https://admin.acongm.com/');
  if (pages.has(page)) destination.pathname = '/' + page;
  if (page === 'data') {
    const key = req.query.table ?? nested;
    if (typeof key === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(key))
      destination.searchParams.set('table', key);
  }
  res.setHeader('Cache-Control','private, no-store');
  res.setHeader('Referrer-Policy','no-referrer');
  res.redirect(307, destination.href);
};
