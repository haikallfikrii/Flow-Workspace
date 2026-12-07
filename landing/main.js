/**
 * FarmFlow Landing — Interactive Features
 * - Scroll reveal animations
 * - Atmospheric parallax
 * - Product mock tilt
 * - Use-case tab switching
 * - FAQ accordion (native <details>)
 * - OS-based download highlight
 */

;(() => {
  'use strict'

  const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches

  // =========================================
  // Scroll Reveal
  // =========================================
  const reveals = document.querySelectorAll('.reveal')

  if (prefersReducedMotion) {
    reveals.forEach((el) => el.classList.add('in'))
  } else if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add('in')
            observer.unobserve(entry.target)
          }
        })
      },
      {
        threshold: 0.15,
        rootMargin: '0px 0px -10% 0px',
      }
    )
    reveals.forEach((el) => observer.observe(el))
  } else {
    reveals.forEach((el) => el.classList.add('in'))
  }

  // =========================================
  // Atmospheric Parallax (glow orbs)
  // =========================================
  if (!prefersReducedMotion) {
    const glows = document.querySelectorAll('.glow')
    let targetX = 0
    let targetY = 0
    let currentX = 0
    let currentY = 0

    document.addEventListener(
      'pointermove',
      (e) => {
        targetX = (e.clientX / window.innerWidth - 0.5) * 2
        targetY = (e.clientY / window.innerHeight - 0.5) * 2
      },
      { passive: true }
    )

    const parallaxTick = () => {
      currentX += (targetX - currentX) * 0.04
      currentY += (targetY - currentY) * 0.04

      glows.forEach((glow, i) => {
        const depth = 0.03 + i * 0.02
        const x = currentX * depth * 100
        const y = currentY * depth * 60
        glow.style.transform = `translate3d(${x}px, ${y}px, 0)`
      })

      requestAnimationFrame(parallaxTick)
    }

    requestAnimationFrame(parallaxTick)
  }

  // =========================================
  // Product Mock Tilt
  // =========================================
  const tiltEl = document.querySelector('[data-tilt]')

  if (tiltEl && !prefersReducedMotion) {
    let isHovering = false

    tiltEl.addEventListener('pointerenter', () => {
      isHovering = true
    })

    tiltEl.addEventListener('pointermove', (e) => {
      if (!isHovering) return
      const rect = tiltEl.getBoundingClientRect()
      const x = (e.clientX - rect.left) / rect.width - 0.5
      const y = (e.clientY - rect.top) / rect.height - 0.5
      tiltEl.style.transform = `perspective(1000px) rotateY(${x * 6}deg) rotateX(${-y * 5}deg)`
    })

    tiltEl.addEventListener('pointerleave', () => {
      isHovering = false
      tiltEl.style.transform = ''
    })
  }

  // =========================================
  // Use-Case Tab Switching
  // =========================================
  const tabs = document.querySelectorAll('.tab[role="tab"]')
  const panels = document.querySelectorAll('.use-panel[role="tabpanel"]')

  const switchTab = (newTab) => {
    tabs.forEach((t) => {
      t.classList.remove('active')
      t.setAttribute('aria-selected', 'false')
    })

    panels.forEach((p) => {
      p.classList.remove('active')
      p.hidden = true
    })

    newTab.classList.add('active')
    newTab.setAttribute('aria-selected', 'true')

    const panelId = newTab.getAttribute('aria-controls')
    const panel = document.getElementById(panelId)
    if (panel) {
      panel.classList.add('active')
      panel.hidden = false
    }
  }

  tabs.forEach((tab) => {
    tab.addEventListener('click', () => switchTab(tab))

    tab.addEventListener('keydown', (e) => {
      const idx = Array.from(tabs).indexOf(tab)
      let newIdx = idx

      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault()
        newIdx = (idx + 1) % tabs.length
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault()
        newIdx = (idx - 1 + tabs.length) % tabs.length
      } else if (e.key === 'Home') {
        e.preventDefault()
        newIdx = 0
      } else if (e.key === 'End') {
        e.preventDefault()
        newIdx = tabs.length - 1
      }

      if (newIdx !== idx) {
        switchTab(tabs[newIdx])
        tabs[newIdx].focus()
      }
    })
  })

  // =========================================
  // FAQ Accordion ARIA
  // =========================================
  const faqItems = document.querySelectorAll('.faq-item')

  faqItems.forEach((item) => {
    const summary = item.querySelector('summary')
    if (summary) {
      summary.setAttribute('aria-expanded', item.open ? 'true' : 'false')

      item.addEventListener('toggle', () => {
        summary.setAttribute('aria-expanded', item.open ? 'true' : 'false')
      })
    }
  })

  // =========================================
  // OS Detection & Download Highlight
  // =========================================
  const detectOS = () => {
    const ua = navigator.userAgent.toLowerCase()
    const platform = navigator.platform?.toLowerCase() || ''

    if (/mac|iphone|ipad|ipod/.test(ua) || platform.startsWith('mac')) {
      return 'mac'
    }
    if (/linux|android/.test(ua) && !/android/.test(ua)) {
      return 'linux'
    }
    if (/android/.test(ua)) {
      return 'linux' // close enough for desktop
    }
    return 'windows'
  }

  const userOS = detectOS()
  const downloadBtns = document.querySelectorAll('.btn-download[data-os]')

  downloadBtns.forEach((btn) => {
    if (btn.dataset.os === userOS) {
      btn.classList.add('is-detected')
    }
  })

  // =========================================
  // Smooth Header Fade on Scroll
  // =========================================
  const header = document.querySelector('.site-header')

  if (header) {
    let lastScroll = 0
    let ticking = false

    window.addEventListener(
      'scroll',
      () => {
        lastScroll = window.scrollY
        if (!ticking) {
          requestAnimationFrame(() => {
            if (lastScroll > 100) {
              header.style.background =
                'linear-gradient(to bottom, rgba(12, 16, 10, 0.95) 0%, rgba(12, 16, 10, 0.8) 100%)'
              header.style.backdropFilter = 'blur(12px)'
              header.style.webkitBackdropFilter = 'blur(12px)'
            } else {
              header.style.background = ''
              header.style.backdropFilter = ''
              header.style.webkitBackdropFilter = ''
            }
            ticking = false
          })
          ticking = true
        }
      },
      { passive: true }
    )
  }
})()
