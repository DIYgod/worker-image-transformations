import { Hono } from 'hono'

import { ensureCodecsInitialised } from './lib/codec-init'
import { detectImageFormat } from './lib/detect-format'
import { buildUpstreamHeaders, normalizeImageUrl } from './lib/image-fetcher'
import { decodeImage } from './lib/image-processor'
import type { ResizeEnv } from './lib/resize-backend'
import { CACHE_TTL_SECONDS, createResizeRoutes, toErrorStatus } from './lib/resize-routes'

const app = new Hono<{ Bindings: ResizeEnv }>()

app.route('/', createResizeRoutes())

app.get('/meta/', async (c) => {
  const url = c.req.query('url')
  if (!url) {
    return c.json({ error: 'Missing url parameter' }, 400)
  }

  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return c.json({ error: 'Invalid image url' }, 400)
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return c.json({ error: 'Only http and https protocols are supported' }, 400)
  }
  parsed = normalizeImageUrl(parsed)

  const headers = buildUpstreamHeaders(parsed)

  try {
    const response = await fetch(parsed.toString(), {
      headers,
      redirect: 'follow'
    })

    if (!response.ok) {
      return c.json({ error: `Failed to fetch image: ${response.statusText}` }, toErrorStatus(response.status))
    }

    const buffer = await response.arrayBuffer()
    const bytes = new Uint8Array(buffer)
    const contentType = response.headers.get('content-type')
    const format = detectImageFormat(bytes, contentType)

    if (!format) {
      return c.json({ error: 'Unsupported image format' }, 422)
    }

    await ensureCodecsInitialised()
    const decoded = await decodeImage(buffer, format)

    c.header('Cache-Control', `public, max-age=${CACHE_TTL_SECONDS}`)
    return c.json({
      width: decoded.width,
      height: decoded.height
    })
  } catch (error) {
    console.error('Failed to get image metadata:', error)
    return c.json({ error: 'Failed to get image metadata' }, 502)
  }
})

export default app
