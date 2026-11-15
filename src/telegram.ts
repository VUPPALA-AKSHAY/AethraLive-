export class TelegramError extends Error {
  constructor(public code: number, public retryAfter = 1) { super(`Telegram rejected the request (${code}).`); }
}
export interface TelegramApi { call(method: string, data: Record<string, unknown>, signal?: AbortSignal): Promise<any> }
export class Telegram implements TelegramApi {
  constructor(private token: string, private fetcher: typeof fetch = fetch) {}
  async call(method: string, data: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    let body: string | FormData;
    let headers: Record<string, string> = {};
    if (method === 'sendDocument') {
      const form = new FormData();
      form.set('chat_id', String(data.chat_id));
      form.set('document', new Blob([Buffer.from(String(data.base64), 'base64')]), String(data.filename));
      body = form;
    } else { body = JSON.stringify(data); headers = { 'content-type': 'application/json' }; }
    let response: Response;
    try {
      response = await this.fetcher(`https://api.telegram.org/bot${this.token}/${method}`, { method: 'POST', headers, body, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000) });
    } catch { throw new Error('Telegram connection failed.'); } // Never expose token-bearing URLs.
    const result = await response.json() as any;
    if (!result.ok) {
      if (method === 'editMessageText' && result.error_code === 400 && result.description?.includes('message is not modified')) return {};
      throw new TelegramError(result.error_code ?? response.status, result.parameters?.retry_after ?? 1);
    }
    return result.result;
  }
}
