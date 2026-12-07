import type { Request, RequestHandler, Response } from 'express';

const FORWARDED_REQUEST_HEADERS = ['accept', 'content-type', 'cookie', 'origin', 'x-platform-csrf', 'x-request-id'] as const;
const FORWARDED_RESPONSE_HEADERS = ['cache-control', 'content-type', 'etag', 'last-modified', 'location', 'retry-after', 'www-authenticate', 'x-correlation-id'] as const;

export function validateLocalPlatformProxyTarget(rawTarget: string): URL {
  let target: URL;
  try { target = new URL(rawTarget); } catch { throw new Error('PLATFORM_API_PROXY_TARGET debe ser una URL válida.'); }
  if (target.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)
      || target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
    throw new Error('PLATFORM_API_PROXY_TARGET debe apuntar por HTTP a un servicio local de loopback.');
  }
  return target;
}

function sendProxyProblem(res: Response, status: number, code: string, detail: string): void {
  res.status(status).type('application/problem+json').json({
    type: `urn:daniela:problem:${code.toLowerCase()}`, title: code, status, detail
  });
}

function jsonBody(req: Request): string | undefined {
  return req.body === undefined ? undefined : JSON.stringify(req.body);
}

export function createPlatformProxy(targetInput: string | URL, options: { timeoutMs?: number } = {}): RequestHandler {
  const target = validateLocalPlatformProxyTarget(String(targetInput));
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new Error('El timeout del proxy de plataforma debe estar entre 1 y 120000 ms.');
  }

  return async (req, res) => {
    const body = jsonBody(req);
    if (body !== undefined && Buffer.byteLength(body, 'utf8') > 16 * 1024) {
      return sendProxyProblem(res, 413, 'PAYLOAD_TOO_LARGE', 'La solicitud supera el límite de administración de plataforma.');
    }

    const headers = new Headers();
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = req.headers[name];
      if (typeof value === 'string') headers.set(name, value);
    }

    try {
      const upstream = await fetch(new URL(req.originalUrl, target), {
        method: req.method,
        headers,
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs)
      });
      for (const name of FORWARDED_RESPONSE_HEADERS) {
        const value = upstream.headers.get(name);
        if (value) res.setHeader(name, value);
      }
      const cookies = upstream.headers.getSetCookie();
      if (cookies.length) res.setHeader('set-cookie', cookies);
      const payload = req.method === 'HEAD' || upstream.status === 204 || upstream.status === 304
        ? undefined : Buffer.from(await upstream.arrayBuffer());
      res.status(upstream.status);
      return payload ? res.send(payload) : res.end();
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        return sendProxyProblem(res, 504, 'PLATFORM_CONTROL_TIMEOUT', 'El servicio global de administración tardó demasiado en responder.');
      }
      return sendProxyProblem(res, 502, 'PLATFORM_CONTROL_UNAVAILABLE', 'El servicio global de administración no está disponible.');
    }
  };
}
