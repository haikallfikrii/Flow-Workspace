/**
 * FarmFlow landing — OpenFilm-style behaviours + OS download picker.
 */
(() => {
  const root = document.documentElement
  const VERSION = '1.0.0'
  const RELEASE_BASE = `https://github.com/haikallfikrii/Flow-Workspace/releases/download/v${VERSION}`

  const PLATFORMS = {
    mac: {
      id: 'mac',
      label: 'macOS',
      button: 'Download for Mac',
      file: `FarmFlow-${VERSION}-arm64.dmg`,
      detail: 'Apple Silicon · .dmg'
    },
    win: {
      id: 'win',
      label: 'Windows',
      button: 'Download for Windows',
      file: `FarmFlow-Setup-${VERSION}.exe`,
      detail: 'x64 installer · .exe'
    },
    linux: {
      id: 'linux',
      label: 'Linux',
      button: 'Download for Linux',
      file: `FarmFlow-${VERSION}.AppImage`,
      detail: 'x64 · .AppImage'
    }
  }

  // Official-looking OS marks (Apple / Windows / Tux)
  const ICONS = {
    mac: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.37 12.6c-.02-2.3 1.88-3.4 1.97-3.46-1.07-1.57-2.74-1.79-3.33-1.81-1.42-.14-2.77.84-3.49.84-.72 0-1.83-.82-3.01-.8-1.55.02-2.98.9-3.78 2.29-1.61 2.8-.41 6.94 1.16 9.2.77 1.11 1.68 2.36 2.88 2.31 1.16-.05 1.59-.75 2.99-.75 1.39 0 1.79.75 3.01.72 1.24-.02 2.03-1.13 2.79-2.25.88-1.29 1.24-2.54 1.26-2.6-.03-.01-2.42-.93-2.45-3.69ZM14.07 5.85c.64-.77 1.07-1.85.95-2.92-.92.04-2.03.61-2.69 1.38-.59.68-1.11 1.78-.97 2.83 1.02.08 2.07-.52 2.71-1.29Z"/></svg>`,
    win: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 5.05 10.52 4v7.18H3Zm8.48-1.25L21 2.4v8.83h-9.52ZM3 12.9h7.52V20.1L3 19Zm8.48 0H21v8.7l-9.52-1.35Z"/></svg>`,
    linux: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12.5 2.1c-.7 0-1.5.3-2.05.95-.5.6-.75 1.4-.7 2.25.05.7.3 1.4.55 2.05-.95.45-2.7 1.55-2.7 4.15 0 2.55 1.55 3.95 3.05 4.65-.15.55-.35 1.35-.35 1.85 0 .95.55 1.55 1.35 1.55.55 0 .95-.3 1.2-.3.25 0 .7.3 1.25.3.8 0 1.35-.6 1.35-1.55 0-.55-.2-1.4-.35-1.9 1.5-.75 3-2.15 3-4.7 0-2.5-1.7-3.65-2.7-4.05.25-.7.55-1.45.55-2.2.05-.85-.25-1.7-.75-2.3C14.05 2.4 13.25 2.1 12.5 2.1Zm-2.35 13.9c-.55-.2-1.45-1-1.45-2.45 0-1.55 1-2.25 1.65-2.55.45 1.35 1.25 2.45 2.2 3.05-.75.4-1.55.9-2.4 1.95Zm5.05 0c-.85-1-1.65-1.5-2.35-1.9.95-.6 1.8-1.75 2.25-3.15.65.3 1.65 1.05 1.65 2.6 0 1.45-.95 2.25-1.55 2.45Z"/></svg>`
  }

  const detectOs = () => {
    const ua = navigator.userAgent || ''
    const platform = navigator.userAgentData?.platform || navigator.platform || ''
    const hay = `${ua} ${platform}`.toLowerCase()
    if (/windows|win32|win64/.test(hay)) return 'win'
    if (/android|linux|cros|x11/.test(hay) && !/mac/.test(hay)) return 'linux'
    return 'mac'
  }

  // Sticky header border
  const top = document.getElementById('topbar')
  const onScroll = () => top?.classList.toggle('scrolled', window.scrollY > 8)
  onScroll()
  window.addEventListener('scroll', onScroll, { passive: true })

  // Theme toggle
  document.querySelector('[data-theme-toggle]')?.addEventListener('click', () => {
    const next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light'
    root.setAttribute('data-theme', next)
    try {
      localStorage.setItem('ff-theme', next)
    } catch (_) {}
  })

  // Command picker + copy
  const cmd = document.querySelector('[data-cmd]')
  if (cmd) {
    const pick = cmd.querySelector('.pick')
    const code = cmd.querySelector('[data-show]')
    const label = cmd.querySelector('[data-label]')
    const menu = cmd.querySelector('.menu')
    const copy = cmd.querySelector('.copy')

    pick?.addEventListener('click', (event) => {
      event.stopPropagation()
      closeDownloadMenu()
      const open = cmd.classList.toggle('open')
      pick.setAttribute('aria-expanded', open ? 'true' : 'false')
    })

    menu?.querySelectorAll('button[data-cmd]').forEach((button) => {
      button.addEventListener('click', () => {
        menu.querySelectorAll('button').forEach((item) => item.setAttribute('aria-checked', 'false'))
        button.setAttribute('aria-checked', 'true')
        if (code) code.textContent = button.getAttribute('data-cmd') || ''
        if (label) label.textContent = button.getAttribute('data-label') || 'Build'
        cmd.classList.remove('open')
        pick?.setAttribute('aria-expanded', 'false')
      })
    })

    copy?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(code?.textContent || '')
        copy.setAttribute('aria-label', 'Copied')
        setTimeout(() => copy.setAttribute('aria-label', 'Copy'), 1200)
      } catch (_) {}
    })
  }

  // Download picker
  const dl = document.querySelector('[data-download-picker]')
  const closeDownloadMenu = () => {
    if (!dl) return
    dl.classList.remove('open')
    dl.querySelector('.dl-pick')?.setAttribute('aria-expanded', 'false')
    const menu = dl.querySelector('.dl-menu')
    if (menu) menu.hidden = true
  }

  const setPlatform = (id, options = {}) => {
    if (!dl || !PLATFORMS[id]) return
    const meta = PLATFORMS[id]
    const url = `${RELEASE_BASE}/${meta.file}`

    const pickIcon = dl.querySelector('[data-dl-icon]')
    const goIcon = dl.querySelector('[data-dl-go-icon]')
    const platformLabel = dl.querySelector('[data-dl-platform]')
    const buttonLabel = dl.querySelector('[data-dl-label]')
    const link = dl.querySelector('[data-dl-link]')

    if (pickIcon) pickIcon.innerHTML = ICONS[id]
    if (goIcon) goIcon.innerHTML = ICONS[id]
    if (platformLabel) platformLabel.textContent = meta.label
    if (buttonLabel) buttonLabel.textContent = meta.button
    if (link) {
      link.href = url
      link.setAttribute('download', meta.file)
      link.dataset.platform = id
    }

    dl.querySelectorAll('.dl-menu [data-platform]').forEach((item) => {
      item.setAttribute('aria-checked', item.getAttribute('data-platform') === id ? 'true' : 'false')
    })

    root.setAttribute('data-os', id)
    try {
      localStorage.setItem('ff-download-os', id)
      if (options.manual) localStorage.setItem('ff-download-manual', '1')
    } catch (_) {}
  }

  if (dl) {
    // Inject menu icons
    const macIcon = dl.querySelector('[data-icon-mac]')
    const winIcon = dl.querySelector('[data-icon-win]')
    const linuxIcon = dl.querySelector('[data-icon-linux]')
    if (macIcon) macIcon.innerHTML = ICONS.mac
    if (winIcon) winIcon.innerHTML = ICONS.win
    if (linuxIcon) linuxIcon.innerHTML = ICONS.linux

    const pick = dl.querySelector('.dl-pick')
    const menu = dl.querySelector('.dl-menu')

    pick?.addEventListener('click', (event) => {
      event.stopPropagation()
      cmd?.classList.remove('open')
      const open = !dl.classList.contains('open')
      dl.classList.toggle('open', open)
      pick.setAttribute('aria-expanded', open ? 'true' : 'false')
      if (menu) menu.hidden = !open
    })

    menu?.querySelectorAll('[data-platform]').forEach((button) => {
      button.addEventListener('click', (event) => {
        event.stopPropagation()
        setPlatform(button.getAttribute('data-platform'), { manual: true })
        closeDownloadMenu()
      })
    })

    let initial = detectOs()
    try {
      if (localStorage.getItem('ff-download-manual') === '1') {
        const saved = localStorage.getItem('ff-download-os')
        if (saved && PLATFORMS[saved]) initial = saved
      }
    } catch (_) {}
    setPlatform(initial)
  }

  document.addEventListener('click', () => {
    cmd?.classList.remove('open')
    cmd?.querySelector('.pick')?.setAttribute('aria-expanded', 'false')
    closeDownloadMenu()
  })

  // Showcase tabs + pager
  const showcase = document.querySelector('[data-showcase]')
  if (showcase) {
    const tabs = [...showcase.querySelectorAll('[role="tab"]')]
    const panels = [...showcase.querySelectorAll('[data-panel]')]
    const count = showcase.querySelector('[data-count]')
    const prev = showcase.querySelector('[data-prev]')
    const next = showcase.querySelector('[data-next]')
    let page = 0
    const pageSize = 6
    const activePanel = () => panels.find((panel) => !panel.hasAttribute('hidden'))

    const renderPage = () => {
      const panel = activePanel()
      if (!panel) return
      const figures = [...panel.querySelectorAll('figure')]
      const pages = Math.max(1, Math.ceil(figures.length / pageSize))
      page = Math.min(page, pages - 1)
      figures.forEach((figure, index) => {
        figure.toggleAttribute('hidden', !(index >= page * pageSize && index < page * pageSize + pageSize))
      })
      if (count) count.textContent = `${page + 1} / ${pages}`
      if (prev) prev.disabled = page <= 0
      if (next) next.disabled = page >= pages - 1
    }

    tabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const name = tab.getAttribute('data-tab')
        tabs.forEach((item) => item.setAttribute('aria-selected', item === tab ? 'true' : 'false'))
        panels.forEach((panel) => panel.toggleAttribute('hidden', panel.getAttribute('data-panel') !== name))
        page = 0
        renderPage()
      })
    })
    prev?.addEventListener('click', () => {
      page -= 1
      renderPage()
    })
    next?.addEventListener('click', () => {
      page += 1
      renderPage()
    })
    renderPage()
  }

  document.querySelector('[data-scroll-features]')?.addEventListener('click', () => {
    document.getElementById('features')?.scrollIntoView({ behavior: 'smooth' })
  })
})()
