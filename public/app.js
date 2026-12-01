const el = id => document.getElementById(id)
const admin = '/api/admin'
const protocolNames = { openai: 'OpenAI', anthropic: 'Anthropic' }
const appNames = { openai: 'Codex', anthropic: 'Claude Code' }
const presets = {
  openai: { name: 'OpenAI API', protocol: 'openai', auth: 'bearer', baseUrl: 'https://api.openai.com/v1',
    homepage: 'https://platform.openai.com' },
  anthropic: { name: 'Anthropic API', protocol: 'anthropic', auth: 'x-api-key', baseUrl: 'https://api.anthropic.com',
    homepage: 'https://platform.claude.com' },
  'deepseek-openai': { name: 'DeepSeek', protocol: 'openai', auth: 'bearer', baseUrl: 'https://api.deepseek.com',
    homepage: 'https://platform.deepseek.com', appendVersion: false, model: 'deepseek-flash' },
  'deepseek-claude': { name: 'DeepSeek', protocol: 'anthropic', auth: 'x-api-key',
    baseUrl: 'https://api.deepseek.com/anthropic', homepage: 'https://platform.deepseek.com', model: 'deepseek-flash' },
  'kimi-openai': { name: 'Kimi Code', protocol: 'openai', auth: 'bearer',
    baseUrl: 'https://api.kimi.com/coding/v1', homepage: 'https://www.kimi.com/code', model: 'k3' },
  'kimi-claude': { name: 'Kimi Code', protocol: 'anthropic', auth: 'x-api-key',
    baseUrl: 'https://api.kimi.com/coding', homepage: 'https://www.kimi.com/code', model: 'k3' }
}
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })
let state
let selectedProtocol = 'openai'
let providerView = 'suppliers'
let editing
let removing
let codexChoice
let toastTimer

function escapeHtml(value) {
  const replacements = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
  return String(value).replace(/[&<>"']/g, char => replacements[char])
}

async function request(path, method = 'GET', body) {
  const headers = { 'x-relay-admin': '1' }
  if (body !== undefined) headers['content-type'] = 'application/json'
  let response
  try {
    response = await fetch(admin + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body)
    })
  } catch {
    throw new Error('无法连接到网关，请稍后重试。')
  }
  const result = await response.json().catch(() => ({}))
  if (!response.ok) {
    if (response.status === 401 && path !== '/login') showLogin()
    throw new Error(result.error?.message ?? `请求失败（HTTP ${response.status}）。`)
  }
  return result
}

function showLogin() {
  state = undefined
  clearClientLink()
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close()
  closeMenus()
  el('app-view').hidden = true
  el('login-view').hidden = false
}

function notify(message, failed = false) {
  const toast = el('toast')
  toast.textContent = message
  toast.classList.toggle('failed', failed)
  toast.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.hidden = true }, 4500)
}

function stat(label, value) {
  return `<div class="stat"><span>${label}</span><strong>${escapeHtml(value)}</strong></div>`
}

function action(name, label, extra = '') {
  const style = ['primary', 'use-official', 'use-codex'].includes(name) ? 'primary' : 'secondary'
  return `<button type="button" class="button ${style} ${extra}" data-action="${name}">${label}</button>`
}

function closeMenus(except) {
  for (const menu of document.querySelectorAll('details.menu[open]')) {
    if (menu !== except) menu.open = false
  }
}

function matchesSearch(values, search) {
  return values.some(value => value?.toLowerCase().includes(search))
}

function providerLink(value) {
  try {
    const url = new URL(value)
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) {
      return `<a class="provider-link" href="${escapeHtml(url.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(value)}</a>`
    }
  } catch {
    return ''
  }
  return ''
}

function officialCard(isCodex) {
  const name = isCodex ? 'OpenAI Official' : 'Claude Official'
  const website = isCodex ? 'https://chatgpt.com/codex' : 'https://claude.ai'
  const current = isCodex && state.codex.mode === 'official'
  const details = isCodex ? state.codex.officialModel || 'ChatGPT 账号额度' : '通过服务器上的 Claude Code 登录'
  return `<article class="provider-card${current ? ' active' : ''}">
    <div class="provider-emblem ${isCodex ? 'codex-glyph' : 'claude-glyph'}" aria-hidden="true">${isCodex ? '›_' : '✳'}</div>
    <div class="provider-info"><h2>${name} <span class="badge ${current ? 'good' : ''}">${current ? '当前使用' : '官方账号'}</span></h2>
      ${providerLink(website)}<p>${escapeHtml(details)}</p></div>
    <div class="provider-actions">
      ${isCodex && !current ? action('use-official', '启用') : ''}
      ${isCodex ? action('edit-official', '编辑') : ''}
      ${action('official-login', '登录说明')}
    </div></article>`
}

function relayCard(provider, route, current, forCodex) {
  const { id, name, protocol, capabilities, notes, model, enabled, priority } = provider
  const status = current ? (providerView === 'routing' ? '主线路' : '当前使用')
    : !enabled ? '已停用' : route.failover ? '备用' : ''
  const format = protocol === 'anthropic' ? 'Messages' : capabilities.map(value => value === 'responses' ? 'Responses' : 'Chat').join(' · ')
  const detail = [format, model, providerView === 'routing' ? `优先级 ${priority}` : '', notes].filter(Boolean).join(' · ')
  const label = escapeHtml(Array.from(name)[0]?.toLocaleUpperCase() || '↔')
  return `<article class="provider-card${current ? ' active' : ''}" data-id="${escapeHtml(id)}">
    <div class="provider-emblem" aria-hidden="true">${label}</div>
    <div class="provider-info"><h2>${escapeHtml(name)}${status ? ` <span class="badge ${current ? 'good' : ''}">${status}</span>` : ''}</h2>
      ${providerLink(provider.homepage || provider.baseUrl)}<p>${escapeHtml(detail)}</p></div>
    <div class="provider-actions">
      ${current ? '' : action(forCodex ? 'use-codex' : 'primary', providerView === 'routing' ? '设为主线路' : '启用')}
      ${action('probe', '测试')}${action('edit', '编辑')}
      <details class="menu provider-menu">
        <summary class="button icon" aria-label="更多操作" title="更多操作">⋯</summary>
        <div class="menu-panel">
          ${action('enabled', enabled ? '停用' : '启用为备用')}
          ${action('delete', '删除', 'delete')}
        </div>
      </details>
    </div></article>`
}

function renderProviders() {
  const isCodex = selectedProtocol === 'openai'
  const routing = providerView === 'routing'
  const forCodex = isCodex && !routing
  const route = state.routes[selectedProtocol]
  const search = el('provider-search').value.trim().toLowerCase()
  const providers = state.providers.filter(item => item.protocol === selectedProtocol &&
    (!forCodex || item.capabilities.includes('responses')))
  providers.sort((a, b) => (a.id !== route.primary) - (b.id !== route.primary) ||
    Number(b.enabled) - Number(a.enabled) || a.priority - b.priority || a.createdAt.localeCompare(b.createdAt))
  const activeId = forCodex
    ? state.codex.mode === 'relay' ? providers.find(item => item.enabled && (route.failover || item.id === route.primary))?.id : undefined
    : route.primary
  el('provider-page-title').textContent = `${appNames[selectedProtocol]} ${routing ? '网关路由' : '供应商'}`
  el('provider-page-description').innerHTML = routing
    ? '管理固定网关入口使用的主线路和备用线路。'
    : isCodex ? '选择额度来源后，用 <code>npm run codex</code> 启动新会话。'
      : '通过 Anthropic 网关接入的请求使用当前线路。'
  el('routing-controls').hidden = !routing
  el('failover').checked = route.failover
  for (const tab of document.querySelectorAll('[data-protocol]')) {
    tab.setAttribute('aria-pressed', tab.dataset.protocol === selectedProtocol)
  }
  for (const tab of document.querySelectorAll('[data-provider-view]')) {
    tab.setAttribute('aria-pressed', tab.dataset.providerView === providerView)
  }
  const matches = providers.filter(item => matchesSearch([item.name, item.homepage, item.baseUrl, item.notes, item.model], search))
  const cards = matches.map(item => relayCard(item, route, item.id === activeId, forCodex))
  if (!routing && matchesSearch([isCodex ? 'OpenAI Official ChatGPT 官方' : 'Claude Official Anthropic 官方'], search)) {
    cards.unshift(officialCard(isCodex))
  }
  if ((!providers.length && !search) || !cards.length) {
    cards.push(search
      ? '<div class="empty card"><h2>没有匹配的供应商</h2></div>'
      : `<div class="empty card"><h2>还没有中转供应商</h2>${action('add', '添加供应商')}</div>`)
  }
  el('providers-list').innerHTML = cards.join('')
}

function renderActivity() {
  el('activity-summary').innerHTML = [
    stat('转发请求', state.totals.calls), stat('成功请求', state.totals.success), stat('触发备用', state.totals.fallback)
  ].join('')
  if (!state.recent.length) {
    el('activity-list').innerHTML = '<div class="empty"><div class="empty-mark" aria-hidden="true">▤</div><h2>暂无转发记录</h2><p>客户端通过网关发起请求后，结果会显示在这里。</p></div>'
    return
  }
  const rows = state.recent.map(entry => `<tr>
    <td>${timeFormat.format(new Date(entry.at))}</td>
    <td>${protocolNames[entry.protocol]} <small>${escapeHtml(entry.path)}</small></td>
    <td>${escapeHtml(entry.provider)}</td><td><span class="badge ${entry.status < 300 ? 'good' : 'bad'}">${entry.status}</span></td>
    <td>${entry.ms} ms</td><td>${entry.fallback || '—'}</td></tr>`).join('')
  el('activity-list').innerHTML = `<div class="table-wrap"><table><thead><tr><th scope="col">时间</th>
    <th scope="col">入口</th><th scope="col">使用线路</th><th scope="col">状态码</th><th scope="col">耗时</th>
    <th scope="col">切换次数</th></tr></thead><tbody>${rows}</tbody></table></div>`
}

function renderClients() {
  let origin
  try {
    const url = new URL(el('client-origin').value)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.href.includes('?') || url.href.includes('#')) throw new Error()
    origin = url.origin
  } catch {
    el('client-origin-error').textContent = '请输入包含协议和主机的地址。'
    el('client-snippets').replaceChildren()
    return
  }
  el('client-origin-error').textContent = ''
  const snippets = [
    {
      title: 'Codex',
      note: '将配置合并到 ~/.codex/config.toml，并在运行 Codex 的终端设置 RELAY_TOKEN 环境变量。',
      code: `model_provider = "relay_switch"
model = "REPLACE_WITH_MODEL"

[model_providers.relay_switch]
name = "Relay Switch"
base_url = "${origin}/openai/v1"
env_key = "RELAY_TOKEN"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false`
    },
    {
      title: 'Claude Code',
      note: '在 Linux 或 macOS 终端执行以下命令，然后启动 Claude Code。',
      code: `export ANTHROPIC_BASE_URL="${origin}/anthropic"
export ANTHROPIC_AUTH_TOKEN="REPLACE_WITH_RELAY_TOKEN"
claude`
    },
    {
      title: 'OpenAI 兼容客户端',
      note: '将网关令牌填入客户端的 API Key 字段，模型名使用上游支持的值或已配置的映射。',
      code: `${origin}/openai/v1`
    }
  ]
  el('client-snippets').innerHTML = snippets.map(({ title, note, code }) => `<article class="card client-card">
    <header><h2>${title}</h2><button class="button secondary" data-copy>复制</button></header>
    <p>${note}</p><pre><code>${escapeHtml(code)}</code></pre></article>`).join('')
}

function renderServerStatus(online) {
  const node = el('server-status')
  node.classList.toggle('offline', !online)
  node.innerHTML = online ? '<i></i>网关在线' : '<i></i>连接中断'
}

function clearClientLink() {
  el('open-client-link').removeAttribute('href')
  el('open-client-link').hidden = true
  el('copy-client-link').hidden = true
  el('client-link-text').value = ''
  el('client-link-text').hidden = true
  el('client-link-error').textContent = ''
}

function suggestClientModel() {
  const protocol = el('link-app').value === 'codex' ? 'openai' : 'anthropic'
  const modelInput = el('link-model')
  modelInput.required = protocol === 'openai'
  const primary = state?.providers.find(provider => provider.id === state.routes[protocol].primary)
  modelInput.value = primary?.model ?? ''
  modelInput.placeholder = protocol === 'openai' ? '填写上游支持的模型名' : '留空则使用 Claude Code 默认模型'
}

async function refresh() {
  try {
    state = await request('/state')
    renderProviders()
    renderActivity()
    el('login-view').hidden = true
    el('app-view').hidden = false
    renderServerStatus(true)
  } catch (error) {
    renderServerStatus(false)
    throw error
  }
}

function setPage(page) {
  for (const item of document.querySelectorAll('[data-page]')) {
    const current = item.dataset.page === page
    item.classList.toggle('current', current)
    if (current) item.setAttribute('aria-current', 'page')
    else item.removeAttribute('aria-current')
    el(item.dataset.page + '-page').hidden = !current
  }
  closeMenus()
  el('add-provider').hidden = page !== 'providers'
  clearClientLink()
  if (page === 'clients') suggestClientModel()
  if (page === 'activity') refresh().catch(error => notify(error.message, true))
}

function setProtocol(protocol) {
  selectedProtocol = protocol
  el('provider-search').value = ''
  setPage('providers')
  renderProviders()
}

function syncFields() {
  const needsKey = el('auth').value !== 'none'
  el('capabilities').hidden = el('protocol').value !== 'openai'
  el('api-key-field').hidden = !needsKey
  el('api-key').required = needsKey && !editing?.hasKey
  el('key-hint').textContent = editing?.hasKey ? '留空会沿用已保存的密钥。' : '密钥加密存储在服务器上。'
}

function fillConnection(connection) {
  el('name').value = connection.name ?? ''
  el('notes').value = connection.notes ?? ''
  el('homepage').value = connection.homepage ?? ''
  el('protocol').value = connection.protocol
  el('auth').value = connection.auth ?? (connection.protocol === 'openai' ? 'bearer' : 'x-api-key')
  el('base-url').value = connection.baseUrl ?? ''
  el('append-version').checked = connection.appendVersion !== false
  el('provider-model').value = connection.model ?? ''
  el('api-key').value = connection.apiKey ?? ''
  const capabilities = connection.capabilities ?? ['responses', 'chat']
  el('responses').checked = capabilities.includes('responses')
  el('chat').checked = capabilities.includes('chat')
  syncFields()
}

function editProvider(provider, imported, preset) {
  editing = provider
  el('provider-form').reset()
  el('dialog-title').textContent = provider ? '编辑供应商' : imported ? '确认导入供应商' : '添加供应商'
  el('preset-field').hidden = Boolean(provider || imported)
  el('chosen-preset').textContent = preset?.name ?? '自定义配置'
  el('import-note').hidden = !imported
  el('import-note').textContent = imported?.alternativeCount
    ? `已填入主地址。链接里的 ${imported.alternativeCount} 个候选地址可单独添加为备用线路。`
    : '核对连接信息后保存。'
  fillConnection(provider ?? imported ?? preset ?? { protocol: selectedProtocol })
  el('aliases').value = provider?.aliases ?? ''
  el('priority').value = provider?.priority ?? 10
  el('enabled').checked = provider?.enabled ?? true
  el('form-error').textContent = ''
  el('provider-dialog').showModal()
  el('name').focus()
}

function renderPresets() {
  const search = el('preset-search').value.trim().toLowerCase()
  const choices = Object.entries(presets).filter(([, preset]) => preset.protocol === selectedProtocol &&
    matchesSearch([preset.name, preset.homepage, preset.baseUrl], search))
  if (matchesSearch(['自定义配置'], search)) choices.unshift(['custom', { name: '自定义配置' }])
  el('preset-list').innerHTML = choices.map(([id, preset]) =>
    `<button class="preset-button" type="button" data-preset="${id}"><strong>${preset.name}</strong>
      ${preset.baseUrl ? `<small>${escapeHtml(new URL(preset.baseUrl).hostname)}</small>` : ''}</button>`
  ).join('') || '<p class="muted">没有匹配的预设</p>'
}

function openPresets() {
  el('preset-title').textContent = `添加 ${appNames[selectedProtocol]} 供应商`
  el('preset-search').value = ''
  renderPresets()
  el('preset-dialog').showModal()
  el('preset-search').focus()
}

async function chooseCodex(options) {
  await request('/codex-mode', 'PUT', options)
  await refresh()
  notify(options.activate === false ? '官方模型已保存。' : '已启用，下一次启动 Codex 时生效。')
}

function editCodexChoice(provider) {
  codexChoice = provider ? { mode: 'relay', providerId: provider.id } : { mode: 'official', activate: false }
  el('codex-choice-title').textContent = provider ? `启用 ${provider.name}` : '编辑 OpenAI Official'
  const model = el('codex-choice-model')
  model.required = Boolean(provider)
  model.value = provider ? provider.model ?? '' : state.codex.officialModel
  model.placeholder = provider ? '填写中转站支持的模型名' : '留空沿用 Codex 的模型配置'
  el('codex-choice-error').textContent = ''
  el('save-codex-choice').textContent = provider ? '保存并启用' : '保存'
  el('codex-choice-dialog').showModal()
  model.focus()
}

function showOfficialLogin() {
  const isCodex = selectedProtocol === 'openai'
  el('official-dialog-title').textContent = isCodex ? 'OpenAI Official 登录' : 'Claude Official 登录'
  el('official-login-copy').textContent = isCodex
    ? '在服务器的 Relay Switch 目录运行下方命令，按终端提示完成 ChatGPT 登录。'
    : '在服务器上用 Claude Code 自带的登录流程。官方直连使用该终端的原生配置。'
  el('official-login-command').textContent = isCodex ? 'npm run codex -- login' : 'claude auth login'
  el('official-dialog').showModal()
}

el('login-form').addEventListener('submit', async event => {
  event.preventDefault()
  const button = event.submitter
  button.disabled = true
  el('login-error').textContent = ''
  try {
    await request('/login', 'POST', { token: el('token').value.trim() })
    el('login-form').reset()
    await refresh()
    setPage('providers')
  } catch (error) {
    el('login-error').textContent = error.message
  } finally {
    button.disabled = false
  }
})

el('open-appearance').addEventListener('click', () => {
  closeMenus()
  const dialog = el('appearance-dialog')
  dialog.showModal()
  dialog.querySelector('input:checked').focus()
})
el('appearance-dialog').addEventListener('close', () => {
  document.querySelector('.settings-menu summary').focus()
})

el('logout').addEventListener('click', async () => {
  try {
    await request('/logout', 'POST')
    showLogin()
  } catch (error) {
    notify(error.message, true)
  }
})

for (const tab of document.querySelectorAll('[data-page]')) {
  tab.addEventListener('click', () => setPage(tab.dataset.page))
}
for (const tab of document.querySelectorAll('[data-protocol]')) {
  tab.addEventListener('click', () => setProtocol(tab.dataset.protocol))
}
for (const id of ['refresh-providers', 'refresh-activity']) {
  el(id).addEventListener('click', () => refresh().catch(error => notify(error.message, true)))
}
el('add-provider').addEventListener('click', openPresets)
el('provider-search').addEventListener('input', renderProviders)
for (const tab of document.querySelectorAll('[data-provider-view]')) {
  tab.addEventListener('click', () => {
    providerView = tab.dataset.providerView
    renderProviders()
  })
}
document.addEventListener('click', event => {
  closeMenus(event.target.closest('details.menu'))
})
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeMenus()
})
el('codex-choice-form').addEventListener('submit', async event => {
  event.preventDefault()
  const button = event.submitter
  el('codex-choice-error').textContent = ''
  button.disabled = true
  try {
    await chooseCodex({ ...codexChoice, model: el('codex-choice-model').value.trim() })
    el('codex-choice-dialog').close()
  } catch (error) {
    el('codex-choice-error').textContent = error.message
  } finally {
    button.disabled = false
  }
})
el('preset-search').addEventListener('input', renderPresets)
el('preset-list').addEventListener('click', event => {
  const choice = event.target.closest('[data-preset]')
  if (!choice) return
  el('preset-dialog').close()
  editProvider(undefined, undefined, presets[choice.dataset.preset])
})
el('change-preset').addEventListener('click', () => {
  el('provider-dialog').close()
  openPresets()
})
el('import-provider').addEventListener('click', () => {
  el('import-form').reset()
  el('import-error').textContent = ''
  el('import-dialog').showModal()
})
el('import-dialog').addEventListener('close', () => el('import-form').reset())
el('import-form').addEventListener('submit', async event => {
  event.preventDefault()
  const button = event.submitter
  const dialog = el('import-dialog')
  button.disabled = true
  el('import-error').textContent = ''
  try {
    const imported = await request('/import-link', 'POST', { link: el('import-link').value })
    if (!dialog.open) return
    dialog.close()
    editProvider(undefined, imported)
  } catch (error) {
    el('import-error').textContent = error.message
  } finally {
    button.disabled = false
  }
})
el('protocol').addEventListener('change', () => {
  el('auth').value = el('protocol').value === 'openai' ? 'bearer' : 'x-api-key'
  syncFields()
})
el('auth').addEventListener('change', syncFields)
for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => el(button.dataset.close).close())
}
el('provider-dialog').addEventListener('close', () => { el('api-key').value = '' })

el('failover').addEventListener('change', async event => {
  const { checked } = event.target
  const protocol = selectedProtocol
  event.target.disabled = true
  try {
    await request('/routes/' + protocol, 'PUT', { failover: checked })
    await refresh()
    notify(checked ? '已开启自动故障切换。' : '已关闭自动故障切换。')
  } catch (error) {
    if (state) renderProviders()
    notify(error.message, true)
  } finally {
    event.target.disabled = false
  }
})

el('provider-form').addEventListener('submit', async event => {
  event.preventDefault()
  const activate = event.submitter?.id === 'save-and-switch'
  const submitButtons = el('provider-form').querySelectorAll('[type="submit"]')
  for (const button of submitButtons) button.disabled = true
  const protocol = el('protocol').value
  const provider = {
    name: el('name').value, protocol, baseUrl: el('base-url').value, auth: el('auth').value,
    homepage: el('homepage').value, notes: el('notes').value,
    apiKey: el('auth').value === 'none' ? '' : el('api-key').value.trim(),
    aliases: el('aliases').value, priority: el('priority').valueAsNumber, enabled: el('enabled').checked,
    activate, appendVersion: el('append-version').checked, model: el('provider-model').value.trim(),
    capabilities: ['responses', 'chat'].filter(capability => el(capability).checked)
  }
  provider.activateCodex = activate && providerView === 'suppliers' && protocol === 'openai' &&
    provider.capabilities.includes('responses')
  el('form-error').textContent = ''
  try {
    await request('/providers' + (editing ? '/' + editing.id : ''), editing ? 'PUT' : 'POST', provider)
    el('provider-dialog').close()
    selectedProtocol = protocol
    if (protocol === 'openai' && !provider.capabilities.includes('responses')) providerView = 'routing'
    el('provider-search').value = ''
    await refresh()
    notify(activate ? '已保存并启用供应商。' : '供应商已保存。')
  } catch (error) {
    if (el('provider-dialog').open) el('form-error').textContent = error.message
    else notify(error.message, true)
  } finally {
    for (const button of submitButtons) button.disabled = false
  }
})

el('providers-list').addEventListener('click', async event => {
  const button = event.target.closest('[data-action]')
  if (!button) return
  const { action } = button.dataset
  closeMenus()
  if (action === 'add') return openPresets()
  if (action === 'official-login') return showOfficialLogin()
  if (action === 'edit-official') return editCodexChoice()
  if (action === 'use-official') {
    button.disabled = true
    try {
      await chooseCodex({ mode: 'official', model: state.codex.officialModel })
    } catch (error) {
      notify(error.message, true)
    } finally {
      button.disabled = false
    }
    return
  }
  const id = button.closest('[data-id]')?.dataset.id
  const provider = state.providers.find(item => item.id === id)
  if (!provider) return
  if (action === 'edit') return editProvider(provider)
  const model = provider.model || (state.routes.openai.primary === id ? state.codex.relayModel : '')
  if (action === 'use-codex' && !model) return editCodexChoice(provider)
  if (action === 'delete') {
    removing = provider.id
    el('delete-message').textContent = `删除「${provider.name}」及其上游配置？`
    el('delete-error').textContent = ''
    return el('delete-dialog').showModal()
  }
  const path = '/providers/' + id
  button.disabled = true
  try {
    if (action === 'use-codex') return await chooseCodex({ mode: 'relay', providerId: id, model })
    if (action === 'probe') {
      const probe = await request(path + '/probe', 'POST')
      const result = probe.status ? `HTTP ${probe.status}` : '连接失败或超时'
      return notify(`模型列表测试${probe.ok ? '通过' : '未通过'} · ${result} · ${probe.ms} ms`, !probe.ok)
    }
    if (action === 'primary') await request(path + '/primary', 'POST')
    if (action === 'enabled') await request(path + '/enabled', 'PUT', { enabled: !provider.enabled })
    await refresh()
    notify(action === 'primary' ? `已切换到「${provider.name}」。` : '线路状态已更新。')
  } catch (error) {
    notify(error.message, true)
  } finally {
    button.disabled = false
  }
})

el('delete-form').addEventListener('submit', async event => {
  event.preventDefault()
  const button = event.submitter
  button.disabled = true
  try {
    await request('/providers/' + removing, 'DELETE')
    el('delete-dialog').close()
    await refresh()
    notify('中转站已删除。')
  } catch (error) {
    if (el('delete-dialog').open) el('delete-error').textContent = error.message
    else notify(error.message, true)
  } finally {
    button.disabled = false
  }
})

el('client-origin').value = location.origin
el('client-origin').addEventListener('input', () => {
  clearClientLink()
  renderClients()
})
el('link-app').addEventListener('change', () => {
  clearClientLink()
  suggestClientModel()
})
el('link-model').addEventListener('input', clearClientLink)
el('link-enabled').addEventListener('change', clearClientLink)
el('client-link-form').addEventListener('submit', async event => {
  event.preventDefault()
  clearClientLink()
  const button = event.submitter
  const options = {
    app: el('link-app').value, model: el('link-model').value.trim(),
    origin: el('client-origin').value.trim(), enabled: el('link-enabled').checked
  }
  button.disabled = true
  try {
    const { link } = await request('/client-link', 'POST', options)
    if (el('clients-page').hidden || el('app-view').hidden ||
        options.app !== el('link-app').value || options.model !== el('link-model').value.trim() ||
        options.origin !== el('client-origin').value.trim() || options.enabled !== el('link-enabled').checked) return
    el('open-client-link').href = link
    el('open-client-link').hidden = false
    el('copy-client-link').hidden = false
  } catch (error) {
    el('client-link-error').textContent = error.message
  } finally {
    button.disabled = false
  }
})
el('copy-client-link').addEventListener('click', async () => {
  const link = el('open-client-link').getAttribute('href')
  if (!link) return
  try {
    await navigator.clipboard.writeText(link)
    notify('已复制配置链接。')
  } catch {
    const field = el('client-link-text')
    field.value = link
    field.hidden = false
    field.select()
    notify('已选中链接，请使用系统的复制快捷键。')
  }
})
el('client-snippets').addEventListener('click', async event => {
  const button = event.target.closest('[data-copy]')
  if (!button) return
  const code = button.closest('article').querySelector('code')
  try {
    await navigator.clipboard.writeText(code.textContent)
    notify('已复制。')
  } catch {
    const selection = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(code)
    selection.removeAllRanges()
    selection.addRange(range)
    notify('已选中配置，请使用系统的复制快捷键。')
  }
})
renderClients()
refresh().catch(() => {})
