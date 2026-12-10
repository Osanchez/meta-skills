/**
 * static.mjs — serve web/static/ with correct MIME types, no path traversal, no dotfiles,
 * SPA-style fallback to index.html for unknown non-API paths, so real routes like /review can be
 * opened directly (the frontend uses the History API, not hash fragments).
 *
 * CACHING: index.html must always be revalidated and the hashed assets it names never need to be.
 * Nothing sent a Cache-Control header at all, which left it to browser heuristics — and a browser
 * holding a stale index.html loads the PREVIOUS build's chunk filenames, so a shipped change is
 * invisible until a hard reload. That is indistinguishable from the change not having been made,
 * and it wasted a round of "did you actually add it?". Vite fingerprints every asset, so they are
 * safe to cache immutably; index.html is the one file whose content changes under a fixed URL.
 */

import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, extname, resolve, sep } from 'node:path';
import { sendText } from './http-util.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** Resolve `urlPath` under `rootDir`, refusing anything that escapes it (traversal) or names
 *  a dotfile anywhere in the path. Returns the absolute path, or null if disallowed/missing. */
function resolveSafe(rootDir, urlPath) {
  const decoded = decodeURIComponent(urlPath);
  if (decoded.split('/').some((seg) => seg.startsWith('.') && seg !== '')) return null;
  const target = resolve(join(rootDir, decoded));
  if (!target.startsWith(resolve(rootDir) + sep) && target !== resolve(rootDir)) return null;
  return target;
}

export function createStaticHandler(rootDir) {
  return function serveStatic(req, res) {
    const url = new URL(req.url, 'http://localhost');
    let target = resolveSafe(rootDir, url.pathname === '/' ? '/index.html' : url.pathname);

    if (!target || !existsSync(target) || !statSync(target).isFile()) {
      // SPA fallback: any unmatched, non-file path serves index.html so the client router can
      // take over client-side. API routes never reach here — the router claims /api/* first.
      target = join(rootDir, 'index.html');
      if (!existsSync(target)) {
        sendText(res, 404, 'not found');
        return;
      }
    }

    const mime = MIME[extname(target)] || 'application/octet-stream';
    const body = readFileSync(target);
    // A fingerprinted asset (index-BiObjIGH.js) can never change under its own URL; index.html can
    // and does, on every build.
    const fingerprinted = /-[A-Za-z0-9_-]{8,}\.(?:js|css)$/.test(target);
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': body.length,
      'Cache-Control': fingerprinted ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(body);
  };
}
