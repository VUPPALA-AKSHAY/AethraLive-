export class ApiError extends Error { constructor(public status: number, message: string, public retryAfter = 1) { super(message); } }
export function secureRelay(value: string) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Relay must be an origin URL without credentials, query, or path.');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('Remote relays must use HTTPS.');
  return url.origin;
}
export async function request(relay: string, path: string, method = 'GET', credential?: string, body?: unknown, signal?: AbortSignal) {
  const response = await fetch(relay + path, { method, headers: { ...(credential ? { authorization: `Bearer ${credential}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(55_000)]) : AbortSignal.timeout(55_000) }).catch(error => {
      if (signal?.aborted) throw error;
      throw new Error('Cannot reach the AethraLive relay. Check your internet connection and try again. Your saved pairing and session have been kept.');
    });
  const result = await response.json().catch(() => { throw new Error('The relay returned an unexpected response. Try again shortly; your saved pairing has been kept.'); }) as any;
  if (!response.ok) throw new ApiError(response.status, result.error ?? 'Relay request failed.', result.retryAfter ?? 1);
  return result;
}
