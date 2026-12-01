import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const protocols = ['openai', 'anthropic']
const authModes = ['bearer', 'x-api-key', 'none']
const openaiCapabilities = ['responses', 'chat']
const defaultCodex = { mode: 'official', officialModel: '', relayModel: '' }

export class RequestError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function invalid(message) {
  throw new RequestError(400, message)
}

export function parseBaseUrl(value) {
  if (typeof value !== 'string' || value.length > 1000) invalid('请输入有效的上游 Base URL。')
  let url
  try {
    url = new URL(value.trim())
  } catch {
    invalid('请输入以 https:// 或 http:// 开头的完整地址。')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.href.includes('?') || url.href.includes('#')) {
    invalid('上游地址应为 HTTP(S) Base URL，且不能含账号、查询参数或片段。')
  }
  const path = url.pathname.replace(/\/+$/, '')
  if (/\/(?:responses|chat\/completions|messages(?:\/count_tokens)?|models)$/.test(path)) {
    invalid('请填写 Base URL，例如 https://relay.example.com/v1。')
  }
  return url.origin + path
}

function parseAliases(input) {
  if (typeof input !== 'string' || input.length > 12000) invalid('模型映射无效或过长。')
  const aliases = new Map()
  for (const line of input.split(/\r?\n/).map(value => value.trim()).filter(Boolean)) {
    const fields = line.split('=').map(value => value.trim())
    if (fields.length !== 2 || fields.some(value => !value || value.length > 160 || /\s/.test(value))) {
      invalid('每行填写一组模型映射，例如 client-model=upstream-model。')
    }
    if (aliases.has(fields[0])) invalid(`模型 ${fields[0]} 的映射重复。`)
    aliases.set(...fields)
  }
  return [...aliases]
}

function parseHomepage(value) {
  if (typeof value !== 'string' || value.length > 1000) invalid('供应商官网地址无效。')
  if (!value.trim()) return ''
  try {
    const url = new URL(value.trim())
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href
  } catch {
    // Show the same validation message for malformed or unsupported URLs.
  }
  invalid('供应商官网应为 HTTP(S) 地址，且不能含登录凭据。')
}

function switchCodexTo(data, provider, model) {
  if (provider.protocol !== 'openai' || !provider.capabilities.includes('responses')) {
    invalid('请为 Codex 选择支持 Responses 的中转站。')
  }
  const relayModel = model || provider.model
  if (!relayModel) invalid('请输入该中转站支持的模型名。')
  provider.enabled = true
  provider.model = relayModel
  data.routes.openai.primary = provider.id
  data.codex = { ...defaultCodex, ...data.codex, mode: 'relay', relayModel }
}

export async function openStore(dir, key) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const filename = join(dir, 'settings.json')
  let state
  try {
    state = JSON.parse(await readFile(filename, 'utf8'))
    if (state.version !== 1 || !Array.isArray(state.providers) || !state.routes) {
      throw new Error('无法读取此版本的 settings.json。')
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    state = {
      version: 1,
      providers: [],
      routes: {
        openai: { primary: null, failover: false },
        anthropic: { primary: null, failover: false }
      }
    }
  }

  function encrypt(value, id) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from(id))
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64')
  }

  function decrypt(provider) {
    if (!provider.secret) return null
    const encoded = Buffer.from(provider.secret, 'base64')
    const decipher = createDecipheriv('aes-256-gcm', key, encoded.subarray(0, 12))
    decipher.setAAD(Buffer.from(provider.id))
    decipher.setAuthTag(encoded.subarray(12, 28))
    return Buffer.concat([decipher.update(encoded.subarray(28)), decipher.final()]).toString('utf8')
  }

  try {
    for (const provider of state.providers) decrypt(provider)
  } catch {
    throw new Error('上游密钥解密失败，请恢复与数据目录配套的 STORE_KEY。')
  }

  let pending = Promise.resolve()
  function update(edit) {
    const operation = pending.then(async () => {
      const next = structuredClone(state)
      edit(next)
      const temp = join(dir, `settings-${randomUUID()}.tmp`)
      try {
        await writeFile(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true })
        await rename(temp, filename)
        state = next
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
    })
    pending = operation.catch(() => {})
    return operation
  }

  function find(providerId, data = state) {
    const provider = data.providers.find(item => item.id === providerId)
    if (!provider) throw new RequestError(404, '中转站不存在。')
    return provider
  }

  function ordered(data, protocol) {
    return data.providers.filter(provider => provider.protocol === protocol && provider.enabled)
      .sort((a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt))
  }

  function repairPrimary(data, protocol) {
    const route = data.routes[protocol]
    const providers = ordered(data, protocol)
    if (!providers.some(provider => provider.id === route.primary)) {
      route.primary = providers[0]?.id ?? null
    }
  }

  function getCodexMode() {
    return state.codex ?? defaultCodex
  }

  return {
    getCodexMode,
    publicSnapshot() {
      const providers = state.providers.map(({ secret, aliases, ...provider }) => ({
        ...provider,
        hasKey: Boolean(secret),
        aliases: aliases.map(([from, to]) => `${from}=${to}`).join('\n')
      }))
      return { providers, routes: state.routes, codex: getCodexMode() }
    },
    getProvider: find,
    getKey: decrypt,
    candidates(protocol, capability) {
      const route = state.routes[protocol]
      const providers = ordered(state, protocol)
      const primary = providers.find(provider => provider.id === route.primary)
      const queue = [primary, ...(route.failover ? providers.filter(provider => provider !== primary) : [])]
      return queue.filter(provider => provider && (!capability || provider.capabilities.includes(capability)))
    },
    async save(input, id) {
      if (!input || typeof input !== 'object') invalid('中转站配置无效。')
      const { protocol, auth, enabled, priority, apiKey = '', aliases = '' } = input
      const { activate = false, activateCodex = false, appendVersion = true, model = '', notes } = input
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      if (!name || name.length > 80) invalid('中转站名称必须为 1–80 个字符。')
      if (!protocols.includes(protocol)) invalid('请选择有效的协议。')
      if (!authModes.includes(auth)) invalid('请选择有效的鉴权方式。')
      if (typeof enabled !== 'boolean') invalid('缺少启用状态。')
      if (typeof activate !== 'boolean' || typeof activateCodex !== 'boolean' ||
          typeof appendVersion !== 'boolean') invalid('路由设置无效。')
      if (typeof model !== 'string' || model.length > 160 || /[\x00-\x20\x7f]/.test(model)) invalid('模型名无效。')
      if (notes !== undefined && (typeof notes !== 'string' || notes.length > 240)) invalid('备注最多 240 个字符。')
      if (!Number.isInteger(priority) || priority < 1 || priority > 999) invalid('优先级必须为 1–999 的整数。')
      if (typeof apiKey !== 'string' || apiKey.length > 4096 || /[^\x21-\x7e]/.test(apiKey)) {
        invalid('上游密钥须为不含空格的可见 ASCII 字符。')
      }
      const capabilities = protocol === 'openai' ? input.capabilities : []
      if (!Array.isArray(capabilities) || (protocol === 'openai' && !capabilities.length) ||
          capabilities.some(value => !openaiCapabilities.includes(value))) {
        invalid('请选择上游支持的 OpenAI 接口。')
      }
      const baseUrl = parseBaseUrl(input.baseUrl)
      const homepage = input.homepage === undefined ? undefined : parseHomepage(input.homepage)
      const mapping = parseAliases(aliases)
      const providerId = id ?? randomUUID()
      await update(next => {
        const previous = id ? find(id, next) : null
        if (!previous && next.providers.length >= 100) invalid('最多可配置 100 个中转站。')
        const secret = auth === 'none' ? null : apiKey
          ? encrypt(apiKey, providerId)
          : previous?.secret
        if (auth !== 'none' && !secret) invalid('请填写上游 API Key。')
        const provider = {
          id: providerId, name, protocol, baseUrl, auth, enabled: enabled || activate, priority, secret,
          appendVersion, model,
          homepage: homepage ?? previous?.homepage ?? '',
          notes: notes?.trim() ?? previous?.notes ?? '',
          aliases: mapping, capabilities: [...new Set(capabilities)],
          createdAt: previous?.createdAt ?? new Date().toISOString()
        }
        next.providers = next.providers.filter(item => item.id !== providerId)
        next.providers.push(provider)
        if (activateCodex) switchCodexTo(next, provider, model)
        else if (activate) next.routes[protocol].primary = providerId
        for (const group of protocols) repairPrimary(next, group)
      })
      return providerId
    },
    remove(id) {
      return update(next => {
        const provider = find(id, next)
        next.providers = next.providers.filter(item => item.id !== id)
        repairPrimary(next, provider.protocol)
      })
    },
    setEnabled(id, enabled) {
      if (typeof enabled !== 'boolean') invalid('缺少启用状态。')
      return update(next => {
        const provider = find(id, next)
        provider.enabled = enabled
        repairPrimary(next, provider.protocol)
      })
    },
    setPrimary(id) {
      return update(next => {
        const provider = find(id, next)
        provider.enabled = true
        next.routes[provider.protocol].primary = id
      })
    },
    setCodexMode({ mode, model = '', providerId, activate = true }) {
      if (!['official', 'relay'].includes(mode) || typeof activate !== 'boolean' || typeof model !== 'string' ||
          model.length > 160 || /[\x00-\x20\x7f]/.test(model)) {
        invalid('Codex 模式或模型名称无效。')
      }
      return update(next => {
        if (mode === 'official') {
          next.codex = { ...defaultCodex, ...next.codex, officialModel: model, ...(activate ? { mode } : {}) }
        } else {
          switchCodexTo(next, find(providerId, next), model)
        }
      })
    },
    setFailover(protocol, failover) {
      if (!protocols.includes(protocol) || typeof failover !== 'boolean') invalid('故障切换设置无效。')
      return update(next => { next.routes[protocol].failover = failover })
    }
  }
}
