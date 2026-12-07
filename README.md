# FarmFlow landing page

Static download site for Hostinger (or any static host).

## Deploy on Hostinger

**Option A — use branch `landing` (files at repo root)**  
In Hostinger Git / website settings, pick this repository and branch **`landing`**. Document root = `/` (or public_html).

**Option B — use branch `main`**  
Point the site document root / public folder to **`/landing`**.

## Customize download URLs

Edit `index.html` and replace each platform `href` with your real release assets after you publish Windows `.exe`, macOS `.dmg`, and Linux `.AppImage` builds.
