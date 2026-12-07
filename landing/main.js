/**
 * FarmFlow landing interactions — mirrored from openfilm.dev behaviours:
 * sticky header border, theme toggle, command picker, showcase tabs/pager, OS download.
 */
(() => {
  const root = document.documentElement

  // Sticky header border (OpenFilm .top.scrolled)
  const top = document.getElementById('topbar')
  const onScroll = () => {
    if (!top) return
    top.classList.toggle('scrolled', window.scrollY > 8)
  }
  onScroll()
  window.addEventListener('scroll', onScroll, { passive: true })

  // Theme toggle
  const themeBtn = document.querySelector('[data-theme-toggle]')
  themeBtn?.addEventListener('click', () => {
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
      const text = code?.textContent || ''
      try {
        await navigator.clipboard.writeText(text)
        copy.setAttribute('aria-label', 'Copied')
        setTimeout(() => copy.setAttribute('aria-label', 'Copy'), 1200)
      } catch (_) {}
    })

    document.addEventListener('click', () => {
      cmd.classList.remove('open')
      pick?.setAttribute('aria-expanded', 'false')
    })
  }

  // Showcase tabs + pager (6 visible / page like OpenFilm)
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
        const show = index >= page * pageSize && index < page * pageSize + pageSize
        figure.toggleAttribute('hidden', !show)
      })
      if (count) count.textContent = `${page + 1} / ${pages}`
      if (prev) prev.disabled = page <= 0
      if (next) next.disabled = page >= pages - 1
    }

    tabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const name = tab.getAttribute('data-tab')
        tabs.forEach((item) => item.setAttribute('aria-selected', item === tab ? 'true' : 'false'))
        panels.forEach((panel) => {
          panel.toggleAttribute('hidden', panel.getAttribute('data-panel') !== name)
        })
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

  // Linux download visibility (OpenFilm only toggles mac/win; we add linux)
  const os = root.getAttribute('data-os')
  document.querySelectorAll('[data-os-only]').forEach((el) => {
    const only = el.getAttribute('data-os-only')
    if (only && only !== os) el.style.display = 'none'
  })

  document.querySelector('[data-scroll-features]')?.addEventListener('click', () => {
    document.getElementById('features')?.scrollIntoView({ behavior: 'smooth' })
  })
})()
