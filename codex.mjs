import { spawn, spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseEnv } from 'node:util'
import { openStore } from './store.mjs'

const projectDir = fileURLToPath(new URL('./', import.meta.url))
const relayKey = 'RELAY_SWITCH_CODEX_KEY'
const providerId = 'relay_switch_server'
const officialConfig = [
  ['model_provider', '"openai"'],
  ['chatgpt_base_url', '"https://chatgpt.com/backend-api/"'],
  ['openai_base_url', '"https://chatgpt.com/backend-api/codex"']
]
const excludedEnv = [
  'ADMIN_TOKEN', 'STORE_KEY', 'RELAY_TOKEN', relayKey,
  'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORGANIZATION', 'OPENAI_PROJECT',
  'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'CODEX_USE_WORKLOAD_IDENTITY'
]
const nativeCommands = new Set(['--help', '-h', '--version', '-V', 'completion', 'logout', 'mcp', 'features', 'update'])

function argsForConfig(fields) {
  return fields.flatMap(([key, value]) => ['-c', key + '=' + value])
}

export function codexInvocation(settings, deployment, env) {
  const childEnv = { ...env }
  for (const key of excludedEnv) delete childEnv[key]
  if (settings.mode === 'official') {
    const config = [...officialConfig]
    if (settings.officialModel) config.push(['model', JSON.stringify(settings.officialModel)])
    return { config: argsForConfig(config), env: childEnv }
  }

  const port = Number(deployment.APP_PORT ?? 8787)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('APP_PORT 无效。')
  const bound = deployment.APP_HOST ?? '127.0.0.1'
  const host = bound === '0.0.0.0' ? '127.0.0.1' : bound === '::' ? '::1' : bound
  const address = isIP(host) === 6 ? `[${host}]` : host
  const endpoint = `http://${address}:${port}/openai/v1`
  if (!deployment.RELAY_TOKEN || !settings.relayModel) throw new Error('中转模式缺少网关令牌或模型。')
  childEnv[relayKey] = deployment.RELAY_TOKEN
  const directHosts = [childEnv.NO_PROXY, childEnv.no_proxy, host].filter(Boolean).join(',')
  childEnv.NO_PROXY = directHosts
  childEnv.no_proxy = directHosts
  const provider = [
    'name = "Relay Switch"',
    'base_url = ' + JSON.stringify(endpoint),
    'wire_api = "responses"',
    'env_key = ' + JSON.stringify(relayKey),
    'requires_openai_auth = false',
    'supports_websockets = false'
  ].join(', ')
  const config = [
    ['model_provider', JSON.stringify(providerId)],
    ['model', JSON.stringify(settings.relayModel)],
    ['cli_auth_credentials_store', '"ephemeral"'],
    [`model_providers.${providerId}`, `{ ${provider} }`]
  ]
  return { config: argsForConfig(config), env: childEnv }
}

function run(binary, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { ...options, stdio: 'inherit' })
    child.once('error', reject)
    child.once('close', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)))
  })
}

async function main(args) {
  const binary = process.env.RELAY_CODEX_BINARY ?? (process.platform === 'win32' ? 'codex.exe' : 'codex')
  const cwd = process.env.npm_lifecycle_event === 'codex' ? process.env.INIT_CWD || process.cwd() : process.cwd()
  const official = codexInvocation({ mode: 'official' }, {}, process.env)
  if (nativeCommands.has(args[0])) return run(binary, args, { cwd, env: official.env })
  if (args[0] === 'login') {
    if (!['', 'status', '--device-auth'].includes(args.slice(1).join(' '))) {
      throw new Error('使用 login 登录 ChatGPT，或用 login status 查看官方登录状态。')
    }
    const flags = args[1] === 'status' ? ['status'] : ['--device-auth']
    const config = flags[0] === 'status' ? official.config : [...official.config, '-c', 'forced_login_method="chatgpt"']
    return run(binary, [...config, 'login', ...flags], { cwd, env: official.env })
  }

  let file = {}
  try {
    file = parseEnv(await readFile(new URL('.env', import.meta.url), 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const deployment = { ...file, ...process.env }
  if (!/^[a-f\d]{64}$/i.test(deployment.STORE_KEY ?? '')) {
    throw new Error('缺少 Relay Switch 的 STORE_KEY，请检查项目目录的 .env。')
  }
  const store = await openStore(resolve(projectDir, deployment.DATA_DIR ?? 'data'), Buffer.from(deployment.STORE_KEY, 'hex'))
  const { codex } = store.publicSnapshot()
  let description = 'Codex · ChatGPT 官方额度'
  if (codex.mode === 'relay') {
    const [provider] = store.candidates('openai', 'responses')
    if (!provider) throw new Error('当前没有可用于 Codex 的中转线路，请在网页选一条支持 Responses 的线路。')
    description = `Codex · 中转额度 · ${provider.name} · ${codex.relayModel}`
  }
  if (args[0] === '--relay-status') {
    console.log(description)
    return 0
  }
  const { config, env } = codexInvocation(codex, deployment, process.env)
  const capture = { cwd, env, encoding: 'utf8', timeout: 10_000 }
  const help = spawnSync(binary, ['--help'], capture)
  if (help.error) throw help.error
  const separateSession = help.stdout?.includes('--no-daemon') ? ['--no-daemon'] : []
  if (codex.mode === 'official') {
    const status = spawnSync(binary, [...official.config, 'login', 'status'], capture)
    if (status.error) throw status.error
    if (status.status !== 0 || !/^Logged in using ChatGPT\s*$/m.test(status.stdout + status.stderr)) {
      throw new Error('当前没有 ChatGPT 官方会话。请在 Relay Switch 目录运行 npm run codex -- login。')
    }
    config.push('-c', 'forced_login_method="chatgpt"')
  }
  console.error(description)
  return run(binary, [...separateSession, ...config, ...args], { cwd, env })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    console.error(error.code === 'ENOENT' ? '找不到 Codex CLI，请先安装 Codex 并将它加入 PATH。' : error.message)
    process.exitCode = 1
  }
}
