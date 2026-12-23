// The few HTTP helpers both servers need. JSON only, loopback only.
import { createServer } from 'node:http';

const MAX_BODY = 1 << 20;

/** JSON with bigints as strings: chain amounts do not fit a JSON number. */
export const toJson = (value) => JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v));

export class HttpError extends Error {
  constructor(status, message, detail = {}) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

export async function request(url, { method = 'GET', body, headers = {}, timeout = 600_000 } = {}) {
  const response = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : toJson(body),
    signal: AbortSignal.timeout(timeout),
  });
  const data = await response.json();
  if (!response.ok) throw new HttpError(response.status, data.error ?? response.statusText, data);
  return data;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'body too large');
    chunks.push(chunk);
  }
  try {
    return size ? JSON.parse(Buffer.concat(chunks)) : {};
  } catch {
    throw new HttpError(400, 'body is not JSON');
  }
}

/**
 * Serves `handler({method, path, body, headers})` on 127.0.0.1. The handler returns a value to send
 * as JSON, or {file: {type, data}}; it throws HttpError to refuse.
 */
export function serve(port, handler) {
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      const result = await handler({ method: req.method, path, body, headers: req.headers });
      if (result?.file) {
        res.writeHead(200, { 'content-type': result.file.type }).end(result.file.data);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }).end(toJson(result ?? {}));
      }
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      res.writeHead(status, { 'content-type': 'application/json' })
        .end(toJson({ error: error.message, ...error.detail }));
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}
