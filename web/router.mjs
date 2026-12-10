/**
 * router.mjs — a minimal method+path router with :param support. No framework.
 */

import { HttpError, sendJson } from './http-util.mjs';
import { logger } from '../lib/log.mjs';

function compileRoute(path) {
  const paramNames = [];
  const escaped = path
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) {
        paramNames.push(segment.slice(1));
        return '([^/]+)';
      }
      return segment.replace(/[.+*?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { regex: new RegExp(`^${escaped}$`), paramNames };
}

export function createRouter() {
  const routes = []; // { method, path, regex, paramNames, handler }

  function register(method, path, handler) {
    const { regex, paramNames } = compileRoute(path);
    routes.push({ method, path, regex, paramNames, handler });
  }

  const router = {
    get: (path, handler) => register('GET', path, handler),
    post: (path, handler) => register('POST', path, handler),
    put: (path, handler) => register('PUT', path, handler),
    patch: (path, handler) => register('PATCH', path, handler),
    delete: (path, handler) => register('DELETE', path, handler),

    /** Returns true if a route matched and was handled (including error responses); false if
     *  nothing matched at all, so the caller can fall through (e.g. to static file serving). */
    async handle(req, res) {
      const url = new URL(req.url, 'http://localhost');
      const pathMatches = routes.filter((r) => r.regex.test(url.pathname));
      if (pathMatches.length === 0) return false;

      const route = pathMatches.find((r) => r.method === req.method);
      if (!route) {
        sendJson(res, 405, { error: 'method not allowed', allowed: [...new Set(pathMatches.map((r) => r.method))] });
        return true;
      }

      const match = url.pathname.match(route.regex);
      const params = {};
      route.paramNames.forEach((name, i) => { params[name] = decodeURIComponent(match[i + 1]); });
      const query = Object.fromEntries(url.searchParams);

      try {
        await route.handler(req, res, { params, query });
      } catch (err) {
        if (err instanceof HttpError) {
          // Expected refusals (404/400/405) are the API working, not a fault — logged at debug so
          // they are available when chasing a client bug without burying real errors.
          logger.debug('http.refused', { method: req.method, path: url.pathname, status: err.status, message: err.message });
          sendJson(res, err.status, { error: err.message, ...(err.details || {}) });
        } else {
          // The response deliberately says only "internal error"; the log is where the cause lives,
          // so without this the detail existed nowhere retrievable once the process exited.
          logger.error('http.error', { method: req.method, path: url.pathname, error: err });
          sendJson(res, 500, { error: 'internal error' });
        }
      }
      return true;
    },
  };

  return router;
}
