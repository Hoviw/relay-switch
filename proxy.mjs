import http from 'node:http'
import https from 'node:https'
import { pipeline } from 'node:stream/promises'
import { RequestError } from './store.mjs'

const endpoints = {
  '/openai/v1/models': ['openai', 'GET', '/models'],
  '/openai/v1/responses': ['openai', 'POST', '/responses', 'responses'],
  '/openai/v1/responses/compact': ['openai', 'POST', '/responses/compact', 'responses'],
  '/openai/v1/chat/completions': ['openai', 'POST', '/chat/completions', 'chat'],
  '/anthropic/v1/models': ['anthropic', 'GET', '/models'],
  '/anthropic/v1/messages': ['anthropic', 'POST', '/messages'],
  '/anthropic/v1/messages/count_tokens': ['anthropic', 'POST', '/messages/count_tokens']
}

const copiedRequestHeaders = [
  'accept', 'content-type', 'content-encoding', 'user-agent', 'anthropic-version',
  'anthropic-beta', 'openai-beta', 'idempotency-key'
]
const copiedResponseHeaders = [
  'content-type', 'content-length', 'content-encoding', 'retry-after',
  'request-id', 'x-request-id', 'openai-processing-ms'
]

export function getEndpoint(path) {
  return Object.hasOwn(endpoints, path) ? endpoints[path] : null
}

export async function readBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) {
    throw new RequestError(413, '请求体超过网关大小限制。')
  }
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) throw new RequestError(413, '请求体超过网关大小限制。')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

function requestUpstream({ provider, key, path, search, method, headers, body, signal, timeout }) {
  const target = new URL(provider.baseUrl)
  const root = target.pathname.replace(/\/$/, '')
  const addVersion = provider.appendVersion !== false && !root.endsWith('/v1')
  target.pathname = (addVersion ? root + '/v1' : root) + path
  target.search = search
  const forwarded = { 'accept-encoding': 'identity' }
  for (const name of copiedRequestHeaders) {
    if (headers[name] !== undefined) forwarded[name] = headers[name]
  }
  if (provider.protocol === 'anthropic') forwarded['anthropic-version'] ??= '2023-06-01'
  if (provider.auth === 'bearer') forwarded.authorization = `Bearer ${key}`
  if (provider.auth === 'x-api-key') forwarded['x-api-key'] = key
  if (body) forwarded['content-length'] = body.length

  return new Promise((resolve, reject) => {
    const transport = target.protocol === 'https:' ? https : http
    const upstream = transport.request(target, { method, headers: forwarded, signal }, response => {
      clearTimeout(timer)
      resolve(response)
    })
    const timer = setTimeout(() => {
      upstream.destroy(Object.assign(new Error('Upstream header timeout'), { code: 'ETIMEDOUT' }))
    }, timeout)
    upstream.setTimeout(120_000, () => upstream.destroy(new Error('Upstream idle timeout')))
    upstream.on('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    upstream.end(body ?? undefined)
  })
}

export async function probeProvider(store, id, signal) {
  const provider = store.getProvider(id)
  const start = Date.now()
  try {
    const response = await requestUpstream({
      provider, key: store.getKey(provider), path: '/models', search: '',
      method: 'GET', headers: { accept: 'application/json' }, signal, timeout: 12_000
    })
    response.destroy()
    const ok = response.statusCode >= 200 && response.statusCode < 300 &&
      /(?:\/json|\+json)\b/i.test(response.headers['content-type'] ?? '')
    return { status: response.statusCode, ok, ms: Date.now() - start }
  } catch {
    return { status: null, ok: false, ms: Date.now() - start }
  }
}

export async function relayRequest({ req, res, store, endpoint, search, timeout, signal, activity }) {
  const [protocol, method, path, capability] = endpoint
  if (req.method !== method) {
    res.setHeader('Allow', method)
    throw new RequestError(405, '该入口不支持此请求方法。')
  }
  const started = Date.now()
  const providers = store.candidates(protocol, capability)
  if (!providers.length) throw new RequestError(503, '当前没有匹配该接口的可用中转站。')
  const original = method === 'POST' ? await readBody(req, 32 * 1024 * 1024) : null
  const encoding = req.headers['content-encoding']
  const uncompressed = !encoding || encoding === 'identity'
  let payload
  if (original && uncompressed && (capability === 'responses' || providers.some(provider => provider.aliases.length))) {
    try {
      payload = JSON.parse(original.toString('utf8'))
    } catch {
      // Upstream remains responsible for validating the request format.
    }
  }

  // Responses state identifiers belong to the upstream that issued them.
  const stateful = capability === 'responses' &&
    (!uncompressed || payload?.previous_response_id || payload?.conversation)
  const queue = stateful ? providers.slice(0, 1) : providers
  let fallback = 0
  for (const [index, provider] of queue.entries()) {
    if (signal.aborted) return
    const hasNext = index + 1 < queue.length
    const mapped = typeof payload?.model === 'string'
      ? provider.aliases.find(([from]) => from === payload.model)?.[1]
      : undefined
    const body = mapped ? Buffer.from(JSON.stringify({ ...payload, model: mapped })) : original
    let response
    try {
      response = await requestUpstream({
        provider, key: store.getKey(provider), path, search, method,
        headers: req.headers, body, signal, timeout
      })
    } catch (error) {
      if (signal.aborted) return
      const status = error.code === 'ETIMEDOUT' ? 504 : 502
      if (hasNext) {
        fallback++
        continue
      }
      activity({ protocol, path, provider: provider.name, status, fallback, ms: Date.now() - started })
      throw new RequestError(status, status === 504 ? '等待上游响应超时。' : '无法连接到上游中转站。')
    }

    const status = response.statusCode
    if (hasNext && ([408, 429].includes(status) || status >= 500)) {
      response.destroy()
      fallback++
      continue
    }

    if (status >= 300 && status < 400 && response.headers.location) {
      response.destroy()
      activity({ protocol, path, provider: provider.name, status: 502, fallback, ms: Date.now() - started })
      throw new RequestError(502, '上游返回重定向，请填写实际的 Base URL。')
    }

    const headers = { 'cache-control': 'no-store', 'x-accel-buffering': 'no' }
    for (const name of copiedResponseHeaders) {
      if (response.headers[name] !== undefined) headers[name] = response.headers[name]
    }
    res.writeHead(status, headers)
    res.flushHeaders()
    let upstreamFailed = false
    response.once('aborted', () => { upstreamFailed = !signal.aborted })
    let result = status
    try {
      await pipeline(response, res, { signal })
    } catch {
      result = signal.aborted && !upstreamFailed ? 499 : 502
    }
    activity({ protocol, path, provider: provider.name, status: result, fallback, ms: Date.now() - started })
    return
  }
}
