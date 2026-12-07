(() => {
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches

  // Reveal on scroll / load
  const reveals = document.querySelectorAll('.reveal')
  if (reduceMotion) {
    reveals.forEach((el) => el.classList.add('in'))
  } else if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add('in')
            io.unobserve(entry.target)
          }
        }
      },
      { threshold: 0.18, rootMargin: '0px 0px -8% 0px' }
    )
    reveals.forEach((el) => io.observe(el))
  } else {
    reveals.forEach((el) => el.classList.add('in'))
  }

  // Soft parallax orbs follow the pointer
  if (!reduceMotion) {
    const orbs = [...document.querySelectorAll('[data-parallax]')]
    let mx = 0
    let my = 0
    let cx = 0
    let cy = 0

    window.addEventListener(
      'pointermove',
      (event) => {
        mx = (event.clientX / window.innerWidth - 0.5) * 2
        my = (event.clientY / window.innerHeight - 0.5) * 2
      },
      { passive: true }
    )

    const tick = () => {
      cx += (mx - cx) * 0.06
      cy += (my - cy) * 0.06
      for (const orb of orbs) {
        const depth = Number(orb.getAttribute('data-parallax') || 0.1)
        orb.style.transform = `translate3d(${cx * depth * 70}px, ${cy * depth * 50}px, 0)`
      }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }

  // Gentle tilt on the product stage
  const tilt = document.querySelector('[data-tilt]')
  if (tilt && !reduceMotion) {
    tilt.addEventListener('pointermove', (event) => {
      const rect = tilt.getBoundingClientRect()
      const x = (event.clientX - rect.left) / rect.width - 0.5
      const y = (event.clientY - rect.top) / rect.height - 0.5
      tilt.style.transform = `rotateY(${x * 8}deg) rotateX(${-y * 7}deg)`
    })
    tilt.addEventListener('pointerleave', () => {
      tilt.style.transform = ''
    })
  }

  // Magnetic buttons
  if (!reduceMotion) {
    document.querySelectorAll('.magnet').forEach((button) => {
      button.addEventListener('pointermove', (event) => {
        const rect = button.getBoundingClientRect()
        const x = event.clientX - rect.left - rect.width / 2
        const y = event.clientY - rect.top - rect.height / 2
        button.style.transform = `translate(${x * 0.12}px, ${y * 0.18}px)`
      })
      button.addEventListener('pointerleave', () => {
        button.style.transform = ''
      })
    })
  }

  // Highlight the visitor's OS download card
  const ua = navigator.userAgent.toLowerCase()
  let os = 'windows'
  if (/mac|iphone|ipad|ipod/.test(ua)) os = 'mac'
  else if (/linux|android/.test(ua)) os = 'linux'

  const card = document.querySelector(`.os-card[data-os="${os}"]`)
  const detected = document.getElementById('detected')
  if (card) {
    card.classList.add('is-recommended')
    if (detected) {
      const label = os === 'mac' ? 'macOS' : os === 'linux' ? 'Linux' : 'Windows'
      detected.hidden = false
      detected.textContent = `We detected ${label} — that download is highlighted for you.`
    }
  }
})()
