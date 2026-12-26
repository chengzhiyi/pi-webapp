import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { EnvHttpProxyAgent, WebSocket as UndiciWebSocket, getGlobalDispatcher, setGlobalDispatcher } from 'undici';

const optionsFor = env => ({
  httpProxy: env.http_proxy ?? env.HTTP_PROXY ?? env.all_proxy ?? env.ALL_PROXY ?? '',
  httpsProxy: env.https_proxy ?? env.HTTPS_PROXY ?? env.all_proxy ?? env.ALL_PROXY ?? '',
  wssProxy: env.wss_proxy ?? env.WSS_PROXY ?? '',
  noProxy: env.no_proxy ?? env.NO_PROXY ?? '',
});
function proxyRoute(env, input) {
  const options = optionsFor(env); let url;
  try { url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url); } catch { return false; }
  const isSecure = url.protocol === 'https:' || url.protocol === 'wss:';
  const proxy = url.protocol === 'wss:'
    ? options.wssProxy || options.httpsProxy || options.httpProxy
    : isSecure ? options.httpsProxy || options.httpProxy : options.httpProxy;
  if (!proxy) return false;
  const noProxy = options.noProxy.toLowerCase(); if (noProxy === '*') return false;
  const port = Number(url.port) || (isSecure ? 443 : 80), host = url.hostname.toLowerCase();
  return !noProxy.split(/[,\s]/).filter(Boolean).some(entry => {
    const match = entry.match(/^(.+):(\d+)$/), domain = (match?.[1] ?? entry).replace(/^\*?\./, '');
    return (!match || Number(match[2]) === port) && (host === domain || host.endsWith('.' + domain));
  });
}
function environmentDispatcher(env, { preferWssProxy = false } = {}) {
  const raw = optionsFor(env);
  const options = {
    httpProxy: raw.httpProxy,
    httpsProxy: (preferWssProxy && raw.wssProxy) ? raw.wssProxy : raw.httpsProxy,
    noProxy: raw.noProxy,
  };
  for (const value of [options.httpProxy, options.httpsProxy].filter(Boolean)) {
    try { if (!['http:', 'https:'].includes(new URL(value).protocol)) throw new Error(); }
    catch { throw Object.assign(new Error('HTTP proxy configuration is invalid or unsupported'), { code: 'PROXY_CONFIGURATION_INVALID' }); }
  }
  return new EnvHttpProxyAgent(options);
}
/**
 * A neutral transport seam shared by registry downloads and model adapters.
 * autoClose gives EACH request its own lease, released on body completion,
 * cancellation or failure. Reusing this fetch never reuses an already closed
 * dispatcher. Explicit custom fetches retain ownership of their transport.
 * @param {{ env?: NodeJS.ProcessEnv, onFailure?: (error: any, context: any) => void, fetchRequest?: typeof globalThis.fetch, autoClose?: boolean }} [options]
 */
export function createEnvironmentFetch({ env = process.env, onFailure = () => {}, fetchRequest = globalThis.fetch, autoClose = false } = {}) {
  let shared; const leases = new Set(), managed = fetchRequest === globalThis.fetch;
  const emit = (error, context) => { try { onFailure(error, context); } catch { /* Diagnostics cannot break transport. */ } };
  const release = dispatcher => {
    if (!dispatcher) return Promise.resolve();
    return dispatcher.close().finally(() => leases.delete(dispatcher));
  };
  const fetch = async (input, init) => {
    const context = { requestId: randomUUID(), phase: 'headers', proxied: managed && proxyRoute(env, input) };
    let dispatcher = autoClose ? undefined : shared, settled = false;
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const aborted = () => settle();
    const settle = () => {
      signal?.removeEventListener('abort', aborted);
      if (!settled && autoClose) { settled = true; void release(dispatcher).catch(() => {}); }
    };
    let response;
    try {
      if (managed) {
        dispatcher ??= environmentDispatcher(env); leases.add(dispatcher); if (!autoClose) shared = dispatcher;
        response = await fetchRequest(input, { ...init, dispatcher });
      } else response = await fetchRequest(input, init);
    } catch (error) { emit(error, context); settle(); throw error; }
    if (!response.ok) emit(undefined, { ...context, status: response.status });
    if (!response.body) { settle(); return response; }
    const reader = response.body.getReader();
    // Abort owns lease cleanup even when the consumer has paused body reads.
    // Native fetch keeps its original AbortError semantics; we do not substitute
    // a clean EOF or manufacture a successful partial download.
    signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) settle();
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const item = await reader.read();
          if (item.done) { controller.close(); reader.releaseLock(); settle(); } else controller.enqueue(item.value);
        } catch (error) {
          emit(error, { ...context, phase: 'body' }); controller.error(error); reader.releaseLock(); settle();
        }
      },
      async cancel(reason) { try { await reader.cancel(reason); } finally { reader.releaseLock(); settle(); } },
    });
    const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    Object.defineProperties(wrapped, { url: { value: response.url }, redirected: { value: response.redirected }, type: { value: response.type } });
    return wrapped;
  };
  return { fetch, close: async () => { await Promise.all([...leases].map(release)); } };
}
/** Production one-shot requests: no installer lifetime/close protocol and no
 * process-global mutation. The response body owns the transport lease. */
export const environmentFetch = (input, init) => createEnvironmentFetch({ autoClose: true }).fetch(input, init);

/**
 * Opt-in process scope for an owned launcher child only. Callers decide how to
 * report failures; this transport knows nothing about models or plugins.
 * @param {{ env?: NodeJS.ProcessEnv, onFailure?: (error: any, context: any) => void }} [options]
 */
export function configureEnvironmentProxy({ env = process.env, onFailure = () => {} } = {}) {
  const previous = getGlobalDispatcher(); let dispatcher;
  try { dispatcher = environmentDispatcher(env); }
  catch (error) { onFailure(error, { requestId: randomUUID(), phase: 'headers', proxied: true }); return async () => {}; }
  setGlobalDispatcher(dispatcher);
  const errors = channel('undici:request:error');
  const receive = ({ error, request }) => { try { onFailure(error, { requestId: randomUUID(), phase: 'headers', proxied: proxyRoute(env, request?.origin) }); } catch {} };
  errors.subscribe(receive);
  return async () => { errors.unsubscribe(receive); if (getGlobalDispatcher() === dispatcher) setGlobalDispatcher(previous); await dispatcher.close(); };
}

/**
 * Creates a WebSocket that honors HTTP_PROXY / HTTPS_PROXY / WSS_PROXY / ALL_PROXY / NO_PROXY
 * without requiring NODE_USE_ENV_PROXY=1 or process-global dispatcher mutation.
 * @param {string | URL} url
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 */
export function createEnvironmentWebSocket(url, { env = process.env } = {}) {
  const targetUrl = typeof url === 'string' ? url : url.toString();
  if (!proxyRoute(env, targetUrl)) {
    return new UndiciWebSocket(targetUrl);
  }
  const dispatcher = environmentDispatcher(env, { preferWssProxy: targetUrl.startsWith('wss:') });
  let closed = false;
  const release = () => {
    if (closed) return;
    closed = true;
    void dispatcher.close().catch(() => {});
  };
  const ws = new UndiciWebSocket(targetUrl, { dispatcher });
  ws.addEventListener('close', release, { once: true });
  ws.addEventListener('error', release, { once: true });
  return ws;
}
