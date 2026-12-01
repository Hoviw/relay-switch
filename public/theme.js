(() => {
  const preferenceKey = 'relay-switch-theme'
  const modes = ['system', 'light', 'dark']
  const systemTheme = matchMedia('(prefers-color-scheme: dark)')
  let preference = 'system'

  function readPreference() {
    try {
      const saved = localStorage.getItem(preferenceKey)
      return modes.includes(saved) ? saved : 'system'
    } catch {
      return 'system'
    }
  }

  function applyTheme() {
    const dark = preference === 'dark' || (preference === 'system' && systemTheme.matches)
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    document.querySelector('meta[name="theme-color"]').content = dark ? '#212125' : '#fafafa'
  }

  preference = readPreference()
  applyTheme()
  systemTheme.addEventListener('change', applyTheme)

  document.addEventListener('DOMContentLoaded', () => {
    const dialog = document.getElementById('appearance-dialog')
    const options = [...dialog.querySelectorAll('input[name="appearance-theme"]')]
    const syncOptions = () => {
      for (const option of options) option.checked = option.value === preference
    }
    syncOptions()
    dialog.addEventListener('change', event => {
      preference = event.target.value
      applyTheme()
      try {
        localStorage.setItem(preferenceKey, preference)
      } catch {
        // The current page can still use the selected theme.
      }
    })
    window.addEventListener('storage', event => {
      if (event.key !== null && event.key !== preferenceKey) return
      preference = readPreference()
      applyTheme()
      syncOptions()
    })
  })
})()
