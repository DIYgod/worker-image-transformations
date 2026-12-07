import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

import { ensureCodecsInitialised } from './lib/codec-init'
import { detectImageFormat } from './lib/detect-format'
import { buildUpstreamHeaders, normalizeImageUrl } from './lib/image-fetcher'
import { decodeImage } from './lib/image-processor'
import { passThroughImage } from './lib/pass-through'

const app = new Hono()

const CACHE_TTL_SECONDS = 60 * 60 * 24 * 365

// An upstream error status passes on to the client; anything else is a bad gateway
const toErrorStatus = (status: number): ContentfulStatusCode =>
  (status >= 400 && status < 600 ? status : 502) as ContentfulStatusCode

// Prevent infinite loop when Cloudflare image resizing calls back to worker
const isImageResizingRequest = (request: Request): boolean => {
  const via = request.headers.get('via')
  return via !== null && /image-resizing/.test(via)
}

const parseDimensionParam = (value: string | undefined | null): number | undefined => {
  if (value === undefined || value === null || value === '') {
    return undefined
  }
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return undefined
  }
  return parsed
}

type CfImageFormat = 'avif' | 'webp' | 'jpeg'

const parseTargetFormatParam = (value: string | undefined | null): CfImageFormat | null => {
  if (!value) {
    return null
  }
  const normalised = value.trim().toLowerCase()
  switch (normalised) {
    case 'jpeg':
    case 'jpg':
      return 'jpeg'
    case 'png':
      // PNG output not supported by CF Images, fallback to webp (preserves transparency)
      return 'webp'
    case 'webp':
      return 'webp'
    case 'avif':
      return 'avif'
    default:
      return null
  }
}

app.get('/', async (c) => {
  // Prevent infinite loop
  if (isImageResizingRequest(c.req.raw)) {
    return c.json({ error: 'Recursive image resizing detected' }, 400)
  }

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

  const rawWidth = c.req.query('width')
  const rawHeight = c.req.query('height')
  const widthParam = parseDimensionParam(rawWidth)
  const heightParam = parseDimensionParam(rawHeight)

  if (rawWidth && widthParam === undefined) {
    return c.json({ error: 'Invalid width parameter' }, 400)
  }

  if (rawHeight && heightParam === undefined) {
    return c.json({ error: 'Invalid height parameter' }, 400)
  }

  const formatParam = c.req.query('format')
  const requestedTargetFormat = parseTargetFormatParam(formatParam)
  if (formatParam && !requestedTargetFormat) {
    return c.json({ error: 'Unsupported output format requested' }, 400)
  }

  const headers = buildUpstreamHeaders(parsed)

  // Without a size or a format there is nothing to transform, so the original goes out as it is.
  // The clients ask for this when they only need the proxy to reach a host, and Cloudflare Images
  // would bill such a request as a transformation all the same.
  if (widthParam === undefined && heightParam === undefined && !requestedTargetFormat) {
    try {
      const upstream = await fetch(parsed.toString(), {
        headers,
        redirect: 'follow',
        cf: {
          cacheEverything: true,
          cacheTtl: CACHE_TTL_SECONDS
        }
      })

      if (!upstream.ok) {
        return c.json({ error: `Failed to fetch image: ${upstream.statusText}` }, toErrorStatus(upstream.status))
      }

      const original = await passThroughImage(upstream, `public, max-age=${CACHE_TTL_SECONDS}`)
      if (original) {
        return original
      }
      // Not a raster image: transform it as before, which rejects non-images and sanitises SVG
    } catch (error) {
      console.error('Image pass-through failed:', error)
      return c.json({ error: 'Failed to fetch image' }, 502)
    }
  }

  // Build cf.image options
  const imageOptions: RequestInitCfPropertiesImage = {
    fit: 'cover'
  }

  if (widthParam !== undefined) {
    imageOptions.width = widthParam
  }
  if (heightParam !== undefined) {
    imageOptions.height = heightParam
  }
  if (requestedTargetFormat) {
    imageOptions.format = requestedTargetFormat
  }

  try {
    const response = await fetch(parsed.toString(), {
      headers,
      redirect: 'follow',
      cf: {
        image: imageOptions,
        cacheEverything: true,
        cacheTtl: CACHE_TTL_SECONDS
      }
    })

    if (!response.ok) {
      return c.json({ error: `Failed to fetch/transform image: ${response.statusText}` }, toErrorStatus(response.status))
    }

    const responseHeaders = new Headers()
    const contentType = response.headers.get('content-type')
    if (contentType) {
      responseHeaders.set('Content-Type', contentType)
    }
    responseHeaders.set('Cache-Control', `public, max-age=${CACHE_TTL_SECONDS}`)

    return new Response(response.body, {
      status: 200,
      headers: responseHeaders
    })
  } catch (error) {
    console.error('Image transformation failed:', error)
    return c.json({ error: 'Failed to transform image' }, 502)
  }
})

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
