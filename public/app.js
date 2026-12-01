const el = id => document.getElementById(id)
const admin = '/api/admin'
const protocolNames = { openai: 'OpenAI', anthropic: 'Anthropic' }
const presets = {
  openai: { name: 'OpenAI 官方', protocol: 'openai', auth: 'bearer', baseUrl: 'https://api.openai.com/v1' },
  anthropic: { name: 'Anthropic 官方', protocol: 'anthropic', auth: 'x-api-key', baseUrl: 'https://api.anthropic.com' },
  'deepseek-openai': { name: 'DeepSeek', protocol: 'openai', auth: 'bearer', baseUrl: 'https://api.deepseek.com',
    appendVersion: false, model: 'deepseek-flash' },
  'deepseek-claude': { name: 'DeepSeek', protocol: 'anthropic', auth: 'x-api-key',
    baseUrl: 'https://api.deepseek.com/anthropic', model: 'deepseek-flash' }
}
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })
let state
let selectedProtocol = 'openai'
let editing
let removing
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
  const style = name === 'primary' ? 'primary' : 'secondary'
  return `<button type="button" class="button ${style} ${extra}" data-action="${name}">${label}</button>`
}

function availability(provider, route) {
  if (!provider.enabled) return '<span class="badge">停用</span>'
  if (provider.id === route.primary) return '<span class="badge good">主线路</span>'
  return `<span class="badge">${route.failover ? '备用' : '待切换'}</span>`
}

function renderProviders() {
  const route = state.routes[selectedProtocol]
  const providers = state.providers.filter(item => item.protocol === selectedProtocol)
  providers.sort((a, b) => (a.id !== route.primary) - (b.id !== route.primary) ||
    Number(b.enabled) - Number(a.enabled) || a.priority - b.priority || a.createdAt.localeCompare(b.createdAt))
  const active = providers.find(item => item.id === route.primary)
  el('summary').innerHTML = [
    stat('当前主线路', active?.name ?? '未配置'),
    stat('已配置线路', providers.length),
    stat('已启用线路', providers.filter(item => item.enabled).length)
  ].join('')
  el('failover').checked = route.failover
  for (const tab of document.querySelectorAll('[data-protocol]')) {
    tab.setAttribute('aria-pressed', tab.dataset.protocol === selectedProtocol)
  }
  if (providers.length === 0) {
    el('providers-list').innerHTML = `<div class="empty"><div class="empty-mark" aria-hidden="true">⇄</div>
      <h2>还没有 ${protocolNames[selectedProtocol]} 中转站</h2><p>填写上游 Base URL 和鉴权信息以启用转发。</p>
      <button class="button secondary" data-action="add">添加第一条线路</button></div>`
    return
  }
  const rows = providers.map(item => {
    const capabilities = item.protocol === 'anthropic' ? 'Messages' : item.capabilities
      .map(value => value === 'responses' ? 'Responses' : 'Chat').join(' · ')
    return `<tr data-id="${escapeHtml(item.id)}">
      <td class="provider-name"><strong>${escapeHtml(item.name)}</strong><small>${escapeHtml(item.baseUrl)}</small></td>
      <td>${availability(item, route)}</td><td>${capabilities}</td><td>${item.priority}</td>
      <td><div class="row-actions">
        ${item.id !== route.primary ? action('primary', item.enabled ? '切换到此线路' : '启用并切换') : ''}
        ${action('probe', '测试')}${action('edit', '编辑')}${action('enabled', item.enabled ? '停用' : '启用为备用')}
        ${action('delete', '删除', 'delete')}
      </div></td>
    </tr>`
  }).join('')
  el('providers-list').innerHTML = `<div class="table-wrap"><table><thead><tr>
    <th scope="col">中转站</th><th scope="col">状态</th><th scope="col">接口</th>
    <th scope="col">优先级</th><th scope="col">操作</th></tr></thead><tbody>${rows}</tbody></table></div>`
}

function renderCodexMode() {
  const { codex, providers, routes } = state
  el('codex-mode-current').textContent = codex.mode === 'official' ? '当前 · 官方额度' : '当前 · 中转额度'
  el('codex-official-model').value = codex.officialModel
  const choices = providers.filter(item => item.protocol === 'openai' && item.capabilities.includes('responses'))
  const current = choices.find(item => item.id === routes.openai.primary)
  const select = el('codex-relay-provider')
  select.replaceChildren(...choices.map(item => new Option(item.name, item.id)))
  if (!choices.length) select.add(new Option('先添加支持 Responses 的中转站', ''))
  select.disabled = !choices.length
  if (current) select.value = current.id
  el('codex-use-relay').disabled = !choices.length
  el('codex-relay-model').value = codex.relayModel || current?.model || choices[0]?.model || ''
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
    renderCodexMode()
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
  clearClientLink()
  if (page === 'clients') suggestClientModel()
  if (page === 'activity') refresh().catch(error => notify(error.message, true))
}

function setProtocol(protocol) {
  selectedProtocol = protocol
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

function editProvider(provider, imported) {
  editing = provider
  el('provider-form').reset()
  el('dialog-title').textContent = provider ? '编辑中转站' : imported ? '确认导入中转站' : '添加中转站'
  el('preset-field').hidden = Boolean(provider || imported)
  el('import-note').hidden = !imported
  el('import-note').textContent = imported?.alternativeCount
    ? `已填入主地址。链接里的 ${imported.alternativeCount} 个候选地址可单独添加为备用线路。`
    : '确认上游地址后，可保存并立即切换。'
  fillConnection(provider ?? imported ?? { protocol: selectedProtocol })
  el('aliases').value = provider?.aliases ?? ''
  el('priority').value = provider?.priority ?? 10
  el('enabled').checked = provider?.enabled ?? true
  el('form-error').textContent = ''
  el('provider-dialog').showModal()
  el('name').focus()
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
el('add-provider').addEventListener('click', () => editProvider())
el('codex-relay-provider').addEventListener('change', event => {
  const provider = state.providers.find(item => item.id === event.target.value)
  el('codex-relay-model').value = provider?.model ?? ''
})
el('codex-mode-form').addEventListener('submit', async event => {
  event.preventDefault()
  const button = event.submitter
  const mode = button.name
  el('codex-mode-error').textContent = ''
  button.disabled = true
  try {
    await request('/codex-mode', 'PUT', {
      mode,
      providerId: el('codex-relay-provider').value,
      model: el(mode === 'official' ? 'codex-official-model' : 'codex-relay-model').value.trim()
    })
    await refresh()
    notify('Codex 额度来源已保存，下次启动生效。')
  } catch (error) {
    el('codex-mode-error').textContent = error.message
  } finally {
    if (mode === 'official' || !el('codex-relay-provider').disabled) button.disabled = false
  }
})
el('preset').addEventListener('change', event => {
  const preset = presets[event.target.value]
  if (preset) fillConnection(preset)
  else fillConnection({ protocol: selectedProtocol })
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
    apiKey: el('auth').value === 'none' ? '' : el('api-key').value.trim(),
    aliases: el('aliases').value, priority: el('priority').valueAsNumber, enabled: el('enabled').checked,
    activate, appendVersion: el('append-version').checked, model: el('provider-model').value.trim(),
    capabilities: ['responses', 'chat'].filter(capability => el(capability).checked)
  }
  el('form-error').textContent = ''
  try {
    await request('/providers' + (editing ? '/' + editing.id : ''), editing ? 'PUT' : 'POST', provider)
    el('provider-dialog').close()
    selectedProtocol = protocol
    await refresh()
    notify(activate ? '已保存并切换到此线路。' : '中转站已保存。')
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
  if (action === 'add') return editProvider()
  const id = button.closest('tr')?.dataset.id
  const provider = state.providers.find(item => item.id === id)
  if (!provider) return
  if (action === 'edit') return editProvider(provider)
  if (action === 'delete') {
    removing = provider.id
    el('delete-message').textContent = `删除「${provider.name}」及其上游配置？`
    el('delete-error').textContent = ''
    return el('delete-dialog').showModal()
  }
  const path = '/providers/' + id
  button.disabled = true
  try {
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
