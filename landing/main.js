/**
 * FarmFlow landing — OpenFilm-style behaviours + OS download picker.
 */
(() => {
  const root = document.documentElement
  const VERSION = '1.0.3'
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

  // Official OS marks (Apple logo, Windows 4-pane, Tux)
  const ICONS = {
    mac: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M13 3.5c.73-.83 1.94-1.46 2.94-1.5.13 1.17-.34 2.35-1.04 3.19-.69.85-1.83 1.51-2.95 1.42-.15-1.15.41-2.35 1.05-3.11z"/></svg>`,
    win: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 5.457 10.906 4.4v7.202H3zm9.094-1.306L21 2.75v8.852h-8.906zM3 12.341h7.906V19.6L3 18.547zm9.094 0H21v8.909l-8.906-1.247z"/></svg>`,
    linux: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12.504 0c-.155 0-.315.008-.48.021-4.226.333-3.105 4.807-3.17 6.298-.076 1.092-.3 1.953-1.05 3.02-.885 1.051-2.127 2.75-2.716 4.521-.278.7-.53 1.447-.688 2.187-.16.74-.24 1.482-.233 2.19.022 1.56.45 2.95 1.46 3.99.91.94 2.16 1.48 3.54 1.59.66.05 1.33-.01 1.97-.18.51-.13.99-.35 1.43-.64.36.255.77.46 1.21.61.56.2 1.15.3 1.74.31 1.38.02 2.67-.5 3.61-1.41.95-.9 1.47-2.2 1.55-3.76.05-.8-.02-1.6-.2-2.37-.22-.9-.58-1.78-1.02-2.6-.55-1.05-1.14-2.01-1.61-2.79-.36-.59-.66-1.15-.84-1.64-.18-.49-.24-.97-.2-1.46.1-1.13.5-2.1.9-3.05.41-.98.87-1.93.9-3.06.02-.56-.1-1.1-.4-1.55-.3-.45-.75-.75-1.27-.88-.26-.06-.53-.09-.8-.09zm-1.69 7.32c.35 0 .64.28.64.63 0 .35-.29.63-.64.63-.36 0-.64-.28-.64-.63 0-.35.28-.63.64-.63zm3.4 0c.35 0 .63.28.63.63 0 .35-.28.63-.63.63-.35 0-.64-.28-.64-.63 0-.35.29-.63.64-.63zM12.5 9.9c.7 0 1.35.2 1.9.55.2.13.27.4.14.6-.13.2-.4.27-.6.14-.4-.25-.87-.39-1.44-.39-.56 0-1.04.14-1.44.39-.2.13-.47.06-.6-.14-.13-.2-.06-.47.14-.6.55-.35 1.2-.55 1.9-.55zm-3.55 2.55c.9.35 1.9.55 2.95.55 1.1 0 2.15-.2 3.1-.6.35 1.05.9 2 1.4 2.9.5.85.95 1.65 1.2 2.4.3.9.4 1.7.35 2.4-.05 1-.4 1.8-.95 2.35-.55.55-1.35.85-2.3.85-.55 0-1.05-.1-1.5-.3-.35-.15-.65-.35-.9-.6-.35.35-.8.6-1.3.75-.5.15-1.05.2-1.55.15-.95-.1-1.75-.5-2.3-1.15-.55-.65-.85-1.55-.85-2.65 0-.55.1-1.15.3-1.8.2-.7.5-1.4.9-2.15.55-1.05 1.35-2.2 2.05-3.05.2-.25.35-.4.4-.55zm.4 1.85c-.55.7-1.2 1.65-1.65 2.55-.35.7-.6 1.3-.75 1.85-.15.55-.2 1-.2 1.4 0 .8.2 1.4.55 1.8.35.4.9.65 1.6.7.4.05.8 0 1.15-.15.35-.1.65-.3.9-.55.15.2.35.35.55.45.35.15.75.25 1.15.25.7 0 1.25-.2 1.6-.55.35-.35.6-.9.65-1.6.05-.55 0-1.15-.2-1.8-.2-.65-.55-1.35-.9-2-.5-.9-.95-1.7-1.3-2.5-.7.3-1.5.45-2.35.45-.85 0-1.65-.15-2.4-.45z"/></svg>`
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
      link.removeAttribute('download') // cross-origin; GitHub serves Content-Disposition
      link.dataset.platform = id
      link.setAttribute('aria-label', meta.button)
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
