import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openStore, RequestError } from './store.mjs'
import { getEndpoint, probeProvider, readBody, relayRequest } from './proxy.mjs'
import { buildGatewayLink, parseProviderLink } from './ccswitch.mjs'
import { codexControlToken, codexStatePath } from './codex-control.mjs'

const sessionLifetime = 12 * 60 * 60 * 1000
const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/theme.js': ['theme.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8']
}

function equals(value, expected) {
  if (typeof value !== 'string') return false
  const received = Buffer.from(value)
  return received.length === expected.length && timingSafeEqual(received, expected)
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

function sessionId(req) {
  return /(?:^|;\s*)relay_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1]
}

async function readJson(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new RequestError(415, '请使用 application/json。')
  }
  const body = await readBody(req, 48 * 1024)
  try {
    const value = JSON.parse(body.toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
    return value
  } catch {
    throw new RequestError(400, '请求 JSON 无效。')
  }
}

export function configFromEnvironment(env) {
  const adminToken = env.ADMIN_TOKEN
  const relayToken = env.RELAY_TOKEN
  if (![adminToken, relayToken].every(value => /^[\x21-\x7e]{32,256}$/.test(value ?? '')) ||
      adminToken === relayToken) {
    throw new Error('请设置不同的 ADMIN_TOKEN 与 RELAY_TOKEN，每项至少 32 个字符。可运行 npm run init。')
  }
  if (!/^[a-f\d]{64}$/i.test(env.STORE_KEY ?? '')) {
    throw new Error('STORE_KEY 须为 64 个十六进制字符。')
  }
  const port = Number(env.APP_PORT ?? 8787)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('APP_PORT 无效。')
  const seconds = Number(env.UPSTREAM_HEADER_TIMEOUT_SECONDS ?? 90)
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 300) {
    throw new Error('UPSTREAM_HEADER_TIMEOUT_SECONDS 须为 5–300 的整数。')
  }
  return {
    adminToken, relayToken, port, timeout: seconds * 1000, secureCookie: env.SECURE_COOKIE === '1',
    key: Buffer.from(env.STORE_KEY, 'hex'), host: env.APP_HOST ?? '127.0.0.1',
    dataDir: env.DATA_DIR ?? fileURLToPath(new URL('data/', import.meta.url))
  }
}

export async function makeServer(config) {
  const store = await openStore(config.dataDir, config.key)
  const adminToken = Buffer.from(config.adminToken)
  const relayToken = Buffer.from(config.relayToken)
  const controlToken = Buffer.from(codexControlToken(config.key))
  const sessions = new Map()
  const recent = []
  const totals = { calls: 0, success: 0, fallback: 0 }
  const assetFiles = Object.fromEntries(await Promise.all(Object.entries(assets).map(async ([path, [file, type]]) =>
    [path, { type, content: await readFile(new URL(`public/${file}`, import.meta.url)) }]
  )))

  function activity(entry) {
    totals.calls++
    if (entry.status >= 200 && entry.status < 300) totals.success++
    if (entry.fallback) totals.fallback++
    recent.unshift({ at: new Date().toISOString(), ...entry })
    if (recent.length > 100) recent.pop()
  }

  function cookie(req, value, age) {
    const secure = req.socket.encrypted || config.secureCookie
    return `relay_session=${value}; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? '; Secure' : ''}`
  }

  async function admin(req, res, path, signal) {
    if (req.method !== 'GET' && req.headers['x-relay-admin'] !== '1') {
      throw new RequestError(403, '管理请求缺少必要的请求头。')
    }
    if (path === '/api/admin/login' && req.method === 'POST') {
      const { token } = await readJson(req)
      if (!equals(token, adminToken)) throw new RequestError(401, '管理令牌无效。')
      const now = Date.now()
      for (const [id, expires] of sessions) {
        if (expires <= now) sessions.delete(id)
      }
      if (sessions.size >= 128) sessions.delete(sessions.keys().next().value)
      const id = randomBytes(32).toString('hex')
      sessions.set(id, now + sessionLifetime)
      res.setHeader('Set-Cookie', cookie(req, id, sessionLifetime / 1000))
      return sendJson(res, 200, { ok: true })
    }

    const id = sessionId(req)
    if (!(sessions.get(id) > Date.now())) throw new RequestError(401, '请登录管理面板。')
    if (path === '/api/admin/logout' && req.method === 'POST') {
      sessions.delete(id)
      res.setHeader('Set-Cookie', cookie(req, '', 0))
      return sendJson(res, 200, { ok: true })
    }
    if (path === '/api/admin/state' && req.method === 'GET') {
      return sendJson(res, 200, { ...store.publicSnapshot(), totals, recent })
    }
    if (path === '/api/admin/codex-mode' && req.method === 'PUT') {
      await store.setCodexMode(await readJson(req))
      return sendJson(res, 200, { ok: true })
    }
    if (path === '/api/admin/import-link' && req.method === 'POST') {
      const { link } = await readJson(req)
      return sendJson(res, 200, parseProviderLink(link))
    }
    if (path === '/api/admin/client-link' && req.method === 'POST') {
      const link = buildGatewayLink(await readJson(req), config.relayToken)
      return sendJson(res, 200, { link })
    }
    if (path === '/api/admin/providers' && req.method === 'POST') {
      return sendJson(res, 201, { id: await store.save(await readJson(req)) })
    }
    const provider = /^\/api\/admin\/providers\/([a-z0-9-]+)(?:\/(primary|enabled|probe))?$/.exec(path)
    if (provider) {
      const [, providerId, action] = provider
      if (!action && req.method === 'PUT') {
        await store.save(await readJson(req), providerId)
        return sendJson(res, 200, { ok: true })
      }
      if (!action && req.method === 'DELETE') {
        await store.remove(providerId)
        return sendJson(res, 200, { ok: true })
      }
      if (action === 'primary' && req.method === 'POST') {
        await store.setPrimary(providerId)
        return sendJson(res, 200, { ok: true })
      }
      if (action === 'enabled' && req.method === 'PUT') {
        const { enabled } = await readJson(req)
        await store.setEnabled(providerId, enabled)
        return sendJson(res, 200, { ok: true })
      }
      if (action === 'probe' && req.method === 'POST') {
        return sendJson(res, 200, await probeProvider(store, providerId, signal))
      }
    }
    const route = /^\/api\/admin\/routes\/(openai|anthropic)$/.exec(path)
    if (route && req.method === 'PUT') {
      const { failover } = await readJson(req)
      await store.setFailover(route[1], failover)
      return sendJson(res, 200, { ok: true })
    }
    throw new RequestError(404, '管理接口不存在。')
  }

  return createServer({ requestTimeout: 60_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const abort = new AbortController()
    res.on('close', () => { if (!res.writableFinished) abort.abort() })
    let endpoint
    try {
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new RequestError(400, '请求地址无效。')
      const queryIndex = req.url.indexOf('?')
      const path = queryIndex < 0 ? req.url : req.url.slice(0, queryIndex)
      const search = queryIndex < 0 ? '' : req.url.slice(queryIndex)
      if (path === '/healthz' && req.method === 'GET') return sendJson(res, 200, { ok: true })
      if (path === codexStatePath && req.method === 'GET') {
        if (!equals(req.headers['x-relay-codex'], controlToken)) {
          throw new RequestError(401, 'Codex 启动器与当前 Relay Switch 实例的配置不匹配。')
        }
        const codex = store.getCodexMode()
        const provider = codex.mode === 'relay' ? store.candidates('openai', 'responses')[0] : undefined
        const relayReady = equals(req.headers['x-api-key'], relayToken)
        if (codex.mode === 'relay' && !relayReady) {
          throw new RequestError(401, 'Codex 启动器的 RELAY_TOKEN 与当前 Relay Switch 实例不一致。')
        }
        return sendJson(res, 200, { ...codex, providerName: provider?.name ?? null })
      }
      if (path === '/favicon.ico' && req.method === 'GET') {
        res.writeHead(204)
        return res.end()
      }
      if (Object.hasOwn(assetFiles, path) && ['GET', 'HEAD'].includes(req.method)) {
        const { type, content } = assetFiles[path]
        res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
        res.setHeader('Referrer-Policy', 'no-referrer')
        res.writeHead(200, { 'content-type': type, 'content-length': content.length })
        return res.end(req.method === 'HEAD' ? undefined : content)
      }
      if (path.startsWith('/api/admin/')) return await admin(req, res, path, abort.signal)
      endpoint = getEndpoint(path)
      if (!endpoint) throw new RequestError(404, '接口不存在。')
      const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1]
      if (!equals(bearer, relayToken) && !equals(req.headers['x-api-key'], relayToken)) {
        throw new RequestError(401, '网关令牌无效。')
      }
      await relayRequest({ req, res, store, endpoint, search, timeout: config.timeout, signal: abort.signal, activity })
    } catch (error) {
      if (res.headersSent || res.destroyed) return
      const status = error instanceof RequestError ? error.status : 500
      const message = status === 500 ? '服务器处理请求失败。' : error.message
      if (status === 500) console.error('处理请求失败', error.code ?? error.name)
      if (status === 413) {
        req.resume()
        res.setHeader('Connection', 'close')
      }
      if (endpoint?.[0] === 'anthropic') {
        const type = status === 401 ? 'authentication_error' : status < 500 ? 'invalid_request_error' : 'api_error'
        return sendJson(res, status, { type: 'error', error: { type, message } })
      }
      return sendJson(res, status, { error: { message } })
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    try {
      process.loadEnvFile(fileURLToPath(new URL('.env', import.meta.url)))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    const config = configFromEnvironment(process.env)
    const server = await makeServer(config)
    server.on('error', error => {
      console.error('无法监听网关端口', error.code)
      if (process.connected) process.send({ code: error.code })
      process.exitCode = 1
    })
    server.listen(config.port, config.host, () => {
      console.log(`Relay Switch 已监听 http://${config.host}:${config.port}`)
      if (process.connected) process.send({ ready: true })
    })
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => {
        server.close()
        setTimeout(() => server.closeAllConnections(), 10_000).unref()
      })
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
