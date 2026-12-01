import { parseBaseUrl, RequestError } from './store.mjs'

const formats = new Map([
  ['anthropic', { protocol: 'anthropic', capabilities: [], appendVersion: true }],
  ['openai_responses', { protocol: 'openai', capabilities: ['responses'], appendVersion: false }],
  ['openai_chat', { protocol: 'openai', capabilities: ['chat'], appendVersion: false }]
])

function bad(message) {
  throw new RequestError(400, message)
}

// Read only the bare provider tables and single-line string fields used by CC Switch.
function readCodexConfig(text) {
  const fields = new Map()
  const tables = new Map()
  let current = fields
  for (const line of text.split(/\r?\n/)) {
    if (line.trimStart().startsWith('[')) {
      const id = /^\s*\[model_providers\.([\w-]+)\]\s*(?:#.*)?$/.exec(line)?.[1]
      current = id ? new Map() : null
      if (id) tables.set(id, current)
      continue
    }
    const match = /^\s*(model_provider|model|base_url|experimental_bearer_token)\s*=\s*("([^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/.exec(line)
    if (current && match) {
      const value = match[2].startsWith('"') ? JSON.parse(match[2]) : match[2].slice(1, -1)
      current.set(match[1], value)
    }
  }
  const providerId = fields.get('model_provider')
  const provider = providerId ? tables.get(providerId) : tables.size === 1 ? tables.values().next().value : null
  return {
    endpoint: provider?.get('base_url'),
    apiKey: provider?.get('experimental_bearer_token'),
    model: fields.get('model')
  }
}

function readEmbeddedConfig(params, app) {
  const encoded = params.get('config')
  if (!encoded) return {}
  try {
    const text = Buffer.from(encoded.replaceAll(' ', '+'), 'base64').toString('utf8')
    if (app === 'codex' && params.get('configFormat') === 'toml') return readCodexConfig(text)
    const config = JSON.parse(text)
    if (app === 'claude') {
      const env = config.env ?? {}
      return {
        endpoint: env.ANTHROPIC_BASE_URL,
        apiKey: env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY,
        auth: env.ANTHROPIC_AUTH_TOKEN ? 'bearer' : env.ANTHROPIC_API_KEY ? 'x-api-key' : undefined,
        model: env.ANTHROPIC_MODEL
      }
    }
    if (app === 'codex') {
      return {
        ...(typeof config.config === 'string' ? readCodexConfig(config.config) : {}),
        ...(config.auth?.OPENAI_API_KEY ? { apiKey: config.auth.OPENAI_API_KEY } : {})
      }
    }
    return {}
  } catch {
    bad('配置链接中的内嵌配置无法读取。')
  }
}

export function parseProviderLink(value) {
  let url
  if (typeof value !== 'string' || value.length > 40_000) bad('配置链接为空或过长。')
  try {
    url = new URL(value.trim())
  } catch {
    bad('请输入完整的 CC Switch 配置链接。')
  }
  if (url.protocol !== 'ccswitch:' || url.host !== 'v1' || url.pathname !== '/import' ||
      url.username || url.password || url.hash || url.searchParams.get('resource') !== 'provider') {
    bad('请粘贴 ccswitch://v1/import 格式的供应商链接。')
  }
  const params = url.searchParams
  const app = params.get('app')
  const defaults = new Map([['claude', 'anthropic'], ['codex', 'openai_responses'],
    ['opencode', 'openai_chat'], ['openclaw', 'openai_chat'], ['hermes', 'openai_chat'],
    ['pi', 'openai_chat'], ['grokbuild', 'openai_responses']])
  const format = formats.get(params.get('apiFormat') || defaults.get(app))
  if (!defaults.has(app) || !format) bad('该链接的客户端或接口格式超出网关支持范围。')
  const config = readEmbeddedConfig(params, app)
  const name = params.get('name')?.trim()
  const endpoint = params.get('endpoint') || config.endpoint
  const explicitKey = params.get('apiKey')
  const apiKey = explicitKey?.replaceAll(' ', '+') || config.apiKey
  const model = params.get('model') || config.model || ''
  if (!name || name.length > 80 || typeof endpoint !== 'string' || typeof apiKey !== 'string' || !apiKey) {
    bad('链接需包含供应商名称、上游 Base URL 和 API Key。')
  }
  const [primary, ...alternatives] = endpoint.split(',').map(item => item.trim()).filter(Boolean)
  const baseUrl = parseBaseUrl(primary)
  const defaultAuth = new URL(baseUrl).hostname === 'api.anthropic.com' ? 'x-api-key' : 'bearer'
  return {
    ...format, name, baseUrl, apiKey, model,
    homepage: params.get('homepage') ?? '', notes: params.get('notes') ?? '',
    auth: format.protocol === 'openai' ? 'bearer' : config.auth ?? defaultAuth,
    alternativeCount: alternatives.length
  }
}

export function buildGatewayLink({ app, origin, model = '', enabled }, relayToken) {
  let url
  if (typeof origin !== 'string' || origin.length > 1000) bad('请输入客户端可访问的网关地址。')
  try {
    url = new URL(origin)
  } catch {
    bad('请输入客户端可访问的网关地址。')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.href !== url.origin + '/') {
    bad('网关地址只需包含协议、主机和端口。')
  }
  if (!['codex', 'claude'].includes(app) || typeof enabled !== 'boolean') {
    bad('请选择有效的客户端和导入选项。')
  }
  if (typeof model !== 'string' || model.length > 160 || /[\x00-\x20\x7f]/.test(model) || (app === 'codex' && !model)) {
    bad('请填写上游支持的模型名。')
  }
  const isCodex = app === 'codex'
  const params = new URLSearchParams({
    resource: 'provider', app, name: 'Relay Switch',
    endpoint: url.origin + (isCodex ? '/openai/v1' : '/anthropic'),
    apiFormat: isCodex ? 'openai_responses' : 'anthropic',
    apiKey: relayToken, enabled: String(enabled)
  })
  if (model) params.set('model', model)
  if (isCodex) {
    const config = `model_provider = "relay_switch"

[model_providers.relay_switch]
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
`
    params.set('configFormat', 'toml')
    params.set('config', Buffer.from(config, 'utf8').toString('base64'))
  }
  return 'ccswitch://v1/import?' + params
}
