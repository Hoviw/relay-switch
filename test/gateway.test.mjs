import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { makeServer } from '../server.mjs'
import { codexInvocation, liveCodexMode } from '../codex.mjs'

async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  }))
  return `http://127.0.0.1:${server.address().port}`
}

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'relay-switch-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const config = {
    dataDir,
    adminToken: randomBytes(32).toString('hex'),
    relayToken: randomBytes(32).toString('hex'),
    key: randomBytes(32),
    timeout: 1000
  }
  const url = await listen(t, await makeServer(config))
  const login = await fetch(url + '/api/admin/login', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-relay-admin': '1' },
    body: JSON.stringify({ token: config.adminToken })
  })
  assert.equal(login.status, 200)
  await login.json()
  const setCookie = login.headers.get('set-cookie')
  assert.match(setCookie, /HttpOnly; SameSite=Strict/)
  const cookie = setCookie.split(';')[0]

  const admin = async (path, method = 'GET', body) => {
    const response = await fetch(url + '/api/admin' + path, {
      method, headers: { cookie, 'x-relay-admin': '1', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const result = await response.json()
    assert.ok(response.ok, JSON.stringify(result))
    return result
  }
  async function provider(baseUrl, options) {
    const { id } = await admin('/providers', 'POST', {
      name: '测试线路', protocol: 'openai', auth: 'bearer', baseUrl, apiKey: 'test-upstream-key',
      enabled: true, priority: 10, capabilities: ['responses', 'chat'], ...options
    })
    return id
  }
  function relay(path, body, headers) {
    return fetch(url + path, {
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
      headers: { authorization: `Bearer ${config.relayToken}`, 'content-type': 'application/json', ...headers }
    })
  }
  return { url, config, admin, provider, relay }
}

async function jsonBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks))
}

test('管理令牌与网关令牌隔离，上游密钥加密并在服务重启后可用', async t => {
  const { url, config, admin, provider } = await fixture(t)
  const upstream = await listen(t, createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ path: req.url, authenticated: req.headers.authorization === 'Bearer test-upstream-key' }))
  }))
  const id = await provider(upstream + '/prefix/v1/')
  const { status, ok } = await admin(`/providers/${id}/probe`, 'POST')
  assert.equal(status, 200)
  assert.equal(ok, true)
  const { providers } = await admin('/state')
  assert.equal(providers[0].hasKey, true)
  assert.doesNotMatch(JSON.stringify(providers), /test-upstream-key|"secret"/)
  const saved = await readFile(join(config.dataDir, 'settings.json'), 'utf8')
  assert.doesNotMatch(saved, /test-upstream-key/)
  assert.equal((await fetch(url + '/api/admin/state', {
    headers: { authorization: `Bearer ${config.relayToken}` }
  })).status, 401)
  assert.equal((await fetch(url + '/openai/v1/models', {
    headers: { authorization: `Bearer ${config.adminToken}` }
  })).status, 401)

  const restarted = await listen(t, await makeServer(config))
  const response = await fetch(restarted + '/openai/v1/models?limit=5', {
    headers: { 'x-api-key': config.relayToken }
  })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { path: '/prefix/v1/models?limit=5', authenticated: true })
})

test('主线路即时切换，按协议能力、优先级和状态码选择备用', async t => {
  const { admin, provider, relay } = await fixture(t)
  const seen = []
  const a = await listen(t, createServer(async (req, res) => {
    const body = await jsonBody(req)
    seen.push({ line: 'a', model: body.model })
    res.writeHead(body.model === 'bad-request' ? 400 : 429, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ line: 'a' }))
  }))
  const b = await listen(t, createServer(async (req, res) => {
    const body = await jsonBody(req)
    seen.push({ line: 'b', model: body.model, path: req.url })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ line: 'b' }))
  }))
  const primary = await provider(a, { name: '主线路', aliases: 'client=model-a' })
  const chat = await provider(b, { name: '仅 Chat', priority: 1, capabilities: ['chat'], aliases: 'client=chat-only' })
  const backup = await provider(b, { name: '备用线路', priority: 2, capabilities: ['responses'], aliases: 'client=model-b' })

  const path = '/openai/v1/responses'
  assert.equal((await relay(path, { model: 'client' })).status, 429)
  await admin('/routes/openai', 'PUT', { failover: true })
  const response = await relay(path, { model: 'client' })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { line: 'b' })
  assert.deepEqual(seen.splice(0), [
    { line: 'a', model: 'model-a' }, { line: 'a', model: 'model-a' },
    { line: 'b', model: 'model-b', path: '/v1/responses' }
  ])
  assert.equal((await relay(path, { model: 'bad-request' })).status, 400)
  assert.equal((await relay(path, { model: 'client', previous_response_id: 'response-1' })).status, 429)
  assert.equal(seen.splice(0).length, 2)
  await admin(`/providers/${backup}/primary`, 'POST')
  assert.equal((await relay(path, { model: 'client' })).status, 200)
  assert.equal(seen.pop().line, 'b')
  assert.equal((await relay('/openai/v1/chat/completions', { model: 'client' })).status, 200)
  assert.equal(seen.pop().model, 'chat-only')
  await admin(`/providers/${backup}/enabled`, 'PUT', { enabled: false })
  assert.equal((await admin('/state')).routes.openai.primary, chat)
  await admin(`/providers/${primary}`, 'DELETE')
  assert.equal((await relay(path, { model: 'client' })).status, 503)
})

test('Anthropic 原样转发事件流、版本与 beta 请求头', { timeout: 8000 }, async t => {
  const { provider, relay } = await fixture(t)
  let release
  const hold = new Promise(resolve => { release = resolve })
  const upstream = await listen(t, createServer(async (req, res) => {
    const body = await jsonBody(req)
    const metadata = {
      path: req.url, model: body.model,
      version: req.headers['anthropic-version'], beta: req.headers['anthropic-beta'],
      hasKey: req.headers['x-api-key'] === 'test-upstream-key',
      hasBearer: Boolean(req.headers.authorization)
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify(metadata)}\n\n`)
    await hold
    res.end('data: finished\n\n')
  }))
  await provider(upstream + '/relay', {
    protocol: 'anthropic', auth: 'x-api-key', aliases: 'client-name=upstream-name'
  })

  const response = await relay('/anthropic/v1/messages?beta=true', { model: 'client-name', stream: true }, {
    'anthropic-beta': 'test-beta', 'anthropic-version': '2023-06-01'
  })
  try {
    assert.equal(response.headers.get('x-accel-buffering'), 'no')
    assert.equal(response.headers.get('content-type'), 'text/event-stream')
    const reader = response.body.getReader()
    const first = await reader.read()
    const metadata = JSON.parse(Buffer.from(first.value).toString().slice(6))
    assert.deepEqual(metadata, {
      path: '/relay/v1/messages?beta=true', model: 'upstream-name',
      version: '2023-06-01', beta: 'test-beta', hasKey: true, hasBearer: false
    })
    release()
    const second = await reader.read()
    assert.equal(Buffer.from(second.value).toString(), 'data: finished\n\n')
  } finally {
    release()
  }
})

test('导入配置、保存并切换和启用停用线路都改变后续请求实际使用的上游', async t => {
  const { config, url, admin, provider, relay } = await fixture(t)
  const lines = await Promise.all(['first', 'second'].map(name => listen(t, createServer(async (req, res) => {
    const { model } = await jsonBody(req)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ line: name, path: req.url, model, keyed: req.headers.authorization === 'Bearer mock+key' }))
  }))))
  const old = await provider(lines[0], { name: '原线路' })
  const path = '/openai/v1/responses'
  const body = { model: 'sample-model' }
  assert.equal((await (await relay(path, body)).json()).line, 'first')
  const configToml = `model_provider = "custom"
model = "sample-model"

[model_providers.custom]
base_url = "${lines[1]}/relay"
experimental_bearer_token = "mock+key"`
  const link = 'ccswitch://v1/import?' + new URLSearchParams({
    resource: 'provider', app: 'codex', name: '导入的线路', configFormat: 'toml',
    config: Buffer.from(configToml).toString('base64'), usageScript: 'discarded'
  })
  const imported = await admin('/import-link', 'POST', { link })
  assert.equal(imported.model, 'sample-model')
  assert.equal(imported.apiKey, 'mock+key')
  assert.deepEqual(imported.capabilities, ['responses'])
  assert.equal((await admin('/state')).providers.length, 1)
  const { id } = await admin('/providers', 'POST', {
    ...imported, enabled: false, priority: 10, activate: true
  })
  assert.equal((await admin('/state')).routes.openai.primary, id)
  assert.deepEqual(await (await relay(path, body)).json(), {
    line: 'second', path: '/relay/responses', model: 'sample-model', keyed: true
  })
  await admin(`/providers/${old}/enabled`, 'PUT', { enabled: false })
  await admin(`/providers/${old}/primary`, 'POST')
  const current = await admin('/state')
  assert.equal(current.routes.openai.primary, old)
  assert.equal(current.providers.find(item => item.id === old).enabled, true)
  assert.equal((await (await relay(path, body)).json()).line, 'first')

  const options = { app: 'codex', origin: 'https://relay.example.com', model: body.model, enabled: true }
  const unauthorized = await fetch(url + '/api/admin/client-link', {
    method: 'POST', headers: { 'x-relay-admin': '1', 'content-type': 'application/json' },
    body: JSON.stringify(options)
  })
  assert.equal(unauthorized.status, 401)
  assert.ok(!(await unauthorized.text()).includes(config.relayToken))
  for (const app of ['codex', 'claude']) {
    const { link: generated } = await admin('/client-link', 'POST', { ...options, app })
    const parsed = new URL(generated)
    assert.equal(parsed.protocol, 'ccswitch:')
    assert.equal(parsed.searchParams.get('apiKey'), config.relayToken)
    assert.equal(parsed.searchParams.get('enabled'), 'true')
    assert.equal(parsed.searchParams.get('endpoint'),
      'https://relay.example.com' + (app === 'codex' ? '/openai/v1' : '/anthropic'))
  }
})

test('Codex 额度来源独立保存，官方启动不携带网关或 API Key', async t => {
  const { url, admin, config, provider } = await fixture(t)
  const deployment = {
    APP_HOST: '0.0.0.0', APP_PORT: new URL(url).port,
    STORE_KEY: config.key.toString('hex'), RELAY_TOKEN: config.relayToken
  }
  assert.equal((await admin('/state')).codex.mode, 'official')
  assert.equal((await liveCodexMode(deployment)).mode, 'official')
  const id = await provider('http://127.0.0.1:9', {
    capabilities: ['responses'], enabled: false, model: 'relay-model'
  })
  await admin('/codex-mode', 'PUT', { mode: 'relay', providerId: id })
  const state = await admin('/state')
  assert.equal(state.codex.mode, 'relay')
  assert.equal(state.codex.relayModel, 'relay-model')
  assert.equal(state.routes.openai.primary, id)
  const env = { OPENAI_API_KEY: 'fake-api', CODEX_ACCESS_TOKEN: 'fake-access', STORE_KEY: 'fake-store' }
  assert.deepEqual(await liveCodexMode({ ...deployment, DATA_DIR: 'a-different-checkout' }), {
    mode: 'relay', officialModel: '', relayModel: 'relay-model', providerName: '测试线路'
  })
  await assert.rejects(liveCodexMode({ ...deployment, STORE_KEY: '00'.repeat(32) }), /配置不匹配/)
  await assert.rejects(liveCodexMode({ ...deployment, RELAY_TOKEN: 'wrong' }), /RELAY_TOKEN/)
  const relay = codexInvocation(state.codex, deployment, env)
  assert.ok(relay.config.join(' ').includes(url + '/openai/v1'))
  assert.equal(relay.env.RELAY_SWITCH_CODEX_KEY, config.relayToken)
  assert.ok(!relay.config.join(' ').includes(config.relayToken))
  await admin('/codex-mode', 'PUT', { mode: 'official', model: 'official-model', activate: false })
  assert.equal((await admin('/state')).codex.mode, 'relay')
  await admin('/codex-mode', 'PUT', { mode: 'official', model: 'official-model' })
  const switched = await admin('/state')
  assert.equal(switched.codex.mode, 'official')
  assert.equal((await liveCodexMode(deployment)).mode, 'official')
  assert.equal(switched.routes.openai.primary, id)
  const official = codexInvocation(switched.codex, deployment, env)
  assert.match(official.config.join(' '), /chatgpt\.com\/backend-api\/codex/)
  assert.deepEqual(official.env, {})

  const { id: next } = await admin('/providers', 'POST', {
    name: '新线路', protocol: 'openai', auth: 'none', baseUrl: 'https://relay.example.com/v1',
    homepage: 'https://relay.example.com/account', notes: '公司套餐',
    enabled: false, priority: 10, capabilities: ['responses'], model: 'new-model', activateCodex: true
  })
  const activated = await admin('/state')
  assert.equal(activated.codex.mode, 'relay')
  assert.equal(activated.codex.relayModel, 'new-model')
  assert.equal(activated.routes.openai.primary, next)
  assert.equal(activated.providers.find(item => item.id === next).homepage, 'https://relay.example.com/account')
})
