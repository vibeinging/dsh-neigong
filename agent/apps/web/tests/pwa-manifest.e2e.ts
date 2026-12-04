import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { chromium, type Page } from 'playwright'
import {
  APP_ICON_VARIANTS, MASKABLE_ARTWORK_SCALE, MASKABLE_SAFE_RADIUS_RATIO,
  TILE_SOURCE, renderAppIcons, tileDocument,
} from '../scripts/render-app-icons.ts'

const DIST_ROOT = fileURLToPath(new URL('../dist', import.meta.url))

async function pixels(page: Page, url: string, size: number) {
  return page.evaluate(async ({ url, size }) => {
    const image = new Image()
    image.src = url
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = size
    const context = canvas.getContext('2d')!
    context.drawImage(image, 0, 0, size, size)
    const { data } = context.getImageData(0, 0, size, size)
    let radius = 0
    let ink = 0
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const at = (y * size + x) * 4
        // Count the green ribbon independently of its white background.
        if (data[at + 3] === 0 || data[at + 1]! - data[at]! < 35) continue
        ink += 1
        radius = Math.max(radius, Math.hypot(x - (size - 1) / 2, y - (size - 1) / 2))
      }
    }
    return {
      width: image.naturalWidth, height: image.naturalHeight, radius, ink,
      openings: ([[0.28, 0.58], [0.74, 0.50]] as const).map(([x, y]) => {
        const offset = (Math.floor(y * size) * size + Math.floor(x * size)) * 4
        return Array.from(data.slice(offset, offset + 4))
      }),
      corners: [0, size - 1, (size - 1) * size, size * size - 1].map(index => data[index * 4 + 3]),
    }
  }, { url, size })
}

function pngUrl(png: Buffer): string {
  return `data:image/png;base64,${png.toString('base64')}`
}

function svgUrl(svg: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`
}

it('ships install metadata with the built web application', async () => {
  const index = await readFile(join(DIST_ROOT, 'index.html'), 'utf8')
  expect(index).toContain('<meta name="viewport" content="width=device-width, initial-scale=1" />')
  expect(index).toContain('<link rel="manifest" href="./manifest.webmanifest" />')
  expect(index).toContain('<link rel="apple-touch-icon" href="./apple-touch-icon.png" />')
  expect(index).toContain('<meta name="mobile-web-app-capable" content="yes" />')
  expect(index).toContain('<meta name="apple-mobile-web-app-title" content="dsh" />')
  // No `theme-color` here: `ThemePresenter` owns the single metadata node and
  // follows the resolved in-application theme, which a static media query
  // cannot. The manifest's `theme_color` covers the surrounding chrome before
  // the presenter runs, and `settings-chrome.e2e.ts` pins the live contract.

  const manifest: unknown = JSON.parse(await readFile(join(DIST_ROOT, 'manifest.webmanifest'), 'utf8'))
  // No `id`: a browser resolves an explicit `id` against the start URL's origin,
  // so only an absent `id`, which defaults to the resolved `start_url`, gives
  // each mount its own identity. `public-mount.e2e.ts` reads the resolved form.
  expect(manifest).toEqual({
    name: 'dsh',
    short_name: 'dsh',
    start_url: './',
    scope: './',
    // `standalone` keeps the phone's status bar; `fullscreen` hides it and the
    // navigation bar, which strands a chat surface with no clock or battery.
    display: 'standalone',
    background_color: '#ffffff',
    theme_color: '#0d100f',
    icons: [
      { src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  })
})

it('decodes each icon with its full artwork and the correct launcher background', async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    const source = await readFile(TILE_SOURCE, 'utf8')
    const generated = await renderAppIcons(source)
    const manifest = JSON.parse(await readFile(join(DIST_ROOT, 'manifest.webmanifest'), 'utf8')) as {
      icons: readonly { src: string; sizes: string }[]
    }
    const declared = [...manifest.icons, { src: 'apple-touch-icon.png', sizes: '180x180' }]
    expect(generated.map(({ variant }) => [variant.file, `${variant.size}x${variant.size}`]))
      .toEqual(declared.map(icon => [icon.src, icon.sizes]))
    for (const { variant, png } of generated) {
      const reference = await pixels(page, svgUrl(tileDocument(source)), variant.size)
      expect(reference.ink).toBeGreaterThan(0)
      const scale = variant.kind === 'maskable' ? MASKABLE_ARTWORK_SCALE : 1
      for (const bytes of [png, await readFile(join(DIST_ROOT, variant.file))]) {
        const image = await pixels(page, pngUrl(bytes), variant.size)
        expect([image.width, image.height], variant.file).toEqual([variant.size, variant.size])
        expect(image.corners, variant.file).toEqual([255, 255, 255, 255])
        for (const [r, g, b, alpha] of image.openings) {
          expect(alpha, variant.file).toBe(255)
          expect(Math.min(r!, g!, b!), variant.file).toBeGreaterThanOrEqual(250)
        }
        expect(image.ink, variant.file).toBeGreaterThan(0)
        // Two pixels allow rasterizer and downsampling differences without
        // accepting missing or undersized artwork in the published PNG.
        expect(Math.abs(image.radius - reference.radius * scale), variant.file).toBeLessThan(2)
      }
    }
  } finally { await browser.close() }
})

it('ships the same emerald double loop for light and dark browser chrome', async () => {
  const index = await readFile(join(DIST_ROOT, 'index.html'), 'utf8')
  expect(index).toContain('<link rel="icon" type="image/svg+xml" href="./favicon-dark.svg" media="(prefers-color-scheme: dark)" />')
  expect(index).toContain('<link rel="icon" type="image/svg+xml" href="./favicon.svg" media="(prefers-color-scheme: light)" />')
  const light = await readFile(join(DIST_ROOT, 'favicon.svg'), 'utf8')
  const dark = await readFile(join(DIST_ROOT, 'favicon-dark.svg'), 'utf8')
  expect(dark).toBe(light)
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    const icon = await pixels(page, svgUrl(light), 24)
    expect(icon.ink).toBeGreaterThan(30)
    expect(icon.corners).toEqual([0, 0, 0, 0])
    // At 24 px the browser can mix a trace of the antialiased edge into the holes.
    for (const pixel of icon.openings) expect(Math.min(...pixel)).toBeGreaterThanOrEqual(250)
  } finally { await browser.close() }
})

it('preserves the master artwork and its shading in the Apple touch icon', async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    const apple = pngUrl(await readFile(join(DIST_ROOT, 'apple-touch-icon.png')))
    const master = svgUrl(tileDocument(await readFile(TILE_SOURCE, 'utf8')))
    const difference = await page.evaluate(async urls => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 180
      const ctx = canvas.getContext('2d')!
      ctx.imageSmoothingQuality = 'high'
      const rasters = []
      for (const url of urls) {
        const image = new Image()
        image.src = url
        await image.decode()
        ctx.fillStyle = '#fff'
        ctx.fillRect(0, 0, 180, 180)
        ctx.drawImage(image, 0, 0, 180, 180)
        rasters.push(ctx.getImageData(0, 0, 180, 180).data)
      }
      const [actual, expected] = rasters
      return actual!.reduce((sum, value, i) => sum + Math.abs(value - expected![i]!), 0) / actual!.length
    }, [apple, master])
    // Allow minor differences between browser and build-time resampling.
    expect(difference).toBeLessThan(2)
  } finally { await browser.close() }
})

it('keeps the shipped maskable artwork inside its opaque platform safe zone', async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    const maskable = await readFile(join(DIST_ROOT, 'icon-maskable-512.png'))
    const tile = tileDocument(await readFile(TILE_SOURCE, 'utf8'))
    const size = APP_ICON_VARIANTS.find(variant => variant.kind === 'maskable')!.size
    const scaled = await pixels(page, pngUrl(maskable), size)
    const unscaled = await pixels(page, svgUrl(tile), size)
    expect(scaled.radius).toBeLessThanOrEqual(MASKABLE_SAFE_RADIUS_RATIO * size)
    expect(scaled.radius).toBeGreaterThan(unscaled.radius * MASKABLE_ARTWORK_SCALE - 2)
    expect(scaled.corners).toEqual([255, 255, 255, 255])
    expect(scaled.radius).toBeLessThan(unscaled.radius)
  } finally {
    await browser.close()
  }
})
