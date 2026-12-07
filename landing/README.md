# FarmFlow Landing Page

Static marketing site for Hostinger (or any static host). No build step required.

## Files

- `index.html` — Full landing page structure
- `styles.css` — Premium styling with atmospheric gradients
- `main.js` — Interactions (scroll reveal, tilt, tabs, FAQ, OS detection)
- `assets/` — Brand assets (mark.svg, logo.png, logo.jpg)

## Deploy on Hostinger

**Option A — branch `landing` (files at repo root)**  
Set repository branch to **`landing`** with document root = `/`.

**Option B — branch `main`**  
Point the site document root to **`/landing`**.

## Customize Download URLs

All download buttons currently point to:
```
https://github.com/haikallfikrii/Flow-Workspace/releases/latest
```

Replace each platform `href` in `index.html` with direct asset URLs once you publish:
- Windows: `.exe` from NSIS installer
- macOS: `.dmg` (Universal or separate ARM/Intel)
- Linux: `.AppImage` x64

## Fonts

Uses Google Fonts (Fraunces + Sora). No local font files needed.
