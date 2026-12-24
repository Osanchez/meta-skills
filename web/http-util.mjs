/**
 * http-util.mjs — small helpers shared by the router, static server, and route handlers.
 * No framework, no dependency — node:http primitives only.
 */

export class HttpError extends Error {
  /** `details` is merged into the JSON body beside `error`. Use it for a refusal the CLIENT has to
   *  act on structurally — e.g. which pre-author gates blocked, so the UI can render them next to
   *  the evidence instead of dumping a message string. Never put internals in it: it is sent. */
  constructor(status, message, details = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.details = details;
  }
}

export function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

export function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

/** Read and JSON-parse a request body, capped at maxBytes to bound memory on a bad request. */
export function readJsonBody(req, { maxBytes = 1_000_000 } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let overLimit = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (overLimit) return; // keep draining so the connection can close cleanly — no req.destroy(),
      size += chunk.length;   // which would reset the socket before the 413 response gets written.
      if (size > maxBytes) {
        overLimit = true;
        reject(new HttpError(413, `request body exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (overLimit) return; // already rejected
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, 'invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

/** DNS-rebinding defence for a loopback-only server: reject any request whose Host header
 *  isn't localhost/127.0.0.1/[::1] (with or without the configured port). */
export function isAllowedHost(hostHeader, port) {
  if (!hostHeader) return false;
  const host = hostHeader.split(':')[0];
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === `[::1]`;
}

/**
 * Why a request may not change state, as {status, error}, or null. The Host check alone does not stop
 * another web page: a browser sends its POST here with a good Host, and the page need not read the reply.
 *  - A browser always names the page's origin on such a request, so any origin but this hub's own is
 *    refused. `Origin: null` (a sandboxed page or a file) is not ours either. curl and scripts send none.
 *  - A body must say it is JSON, which another page cannot do without a preflight, and that is refused.
 */
export function writeRefusal(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return null;
  const { origin, host } = req.headers;
  if (origin !== undefined && origin !== `http://${host}`) return { status: 403, error: 'requests from another web page are not allowed' };
  const hasBody = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0;
  if (hasBody && !/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) return { status: 415, error: 'send the body as application/json' };
  return null;
}

export function isAuthorized(req, authToken) {
  if (!authToken) return true; // no token configured — loopback bind + Host allowlist only
  const header = req.headers.authorization || '';
  return header === `Bearer ${authToken}`;
}
