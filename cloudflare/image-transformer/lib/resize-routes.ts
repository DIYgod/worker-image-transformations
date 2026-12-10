import { Hono } from 'hono'
import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

import { buildUpstreamHeaders, normalizeImageUrl } from './image-fetcher.ts'
import { buildImgproxyUrl, buildSourceUrl, verifySourceSignature } from './imgproxy.ts'
import type { OutputFormat, ResizeTarget } from './imgproxy.ts'
import { passThroughImage } from './pass-through.ts'
import { pickResizeBackend, readSourceKey } from './resize-backend.ts'
import type { ImgproxyConfig, ResizeEnv } from './resize-backend.ts'

type AppEnv = { Bindings: ResizeEnv }
type AppContext = Context<AppEnv>

export const CACHE_TTL_SECONDS = 60 * 60 * 24 * 365
const CACHE_CONTROL = `public, max-age=${CACHE_TTL_SECONDS}`

// An original served in place of a resized image is kept only briefly, so that clients get the
// resized image once imgproxy has it
const FALLBACK_CACHE_CONTROL = 'public, max-age=300'

// How long a resize waits for imgproxy before the original goes out instead. The request to
// imgproxy goes on in the background, so that a slow image still reaches the edge cache.
export const IMGPROXY_WAIT_MS = 5000

// When a request to imgproxy is given up. imgproxy stops after its IMGPROXY_TIMEOUT (10 s on the
// VM), and the Workers runtime ends background work 30 s after the response.
export const IMGPROXY_ABORT_MS = 25_000

// As long as an original served in place of a resized image
const FAILURE_CACHE_TTL_SECONDS = 300

// imgproxy's results are kept a year, like cf.image's. A source that is missing (404, 410), too
// large or not an image (422) is kept five minutes, so that imgproxy does not redo it on every
// request. Not longer: imgproxy also answers 404 when the source cannot be reached (DNS, TLS, a
// reset, too many redirects) and 422 when its body is cut short. Other errors are not cached at
// all, so that refusals by the source (403, 429), overload or a deploy on the VM do not stick.
const IMGPROXY_CACHE: RequestInitCfProperties = {
  cacheEverything: true,
  cacheTtlByStatus: {
    '200-299': CACHE_TTL_SECONDS,
    '404': FAILURE_CACHE_TTL_SECONDS,
    '410': FAILURE_CACHE_TTL_SECONDS,
    '422': FAILURE_CACHE_TTL_SECONDS,
    '400-403': -1,
    '405-409': -1,
    '411-421': -1,
    '423-599': -1
  }
}

// Originals fetched for imgproxy are kept for an hour: long enough for the other sizes of a new
// image to reuse them, and under Cache Reserve's 10-hour minimum TTL, so they are not stored there
const SOURCE_CACHE_TTL_SECONDS = 60 * 60

const ORIGIN_AUTH_HEADER = 'X-Folo-Origin-Auth'

// Set on the originals /source fetches. Should one lead back to this Worker, through its own URL or a
// redirect, that request resizes with cf.image, so that one imgproxy job cannot start another.
export const SOURCE_HOP_HEADER = 'X-Image-Transformer-Hop'

// This Worker's hostnames: its Custom Domains, and its workers.dev and preview URLs
const OWN_HOSTNAMES = new Set(['img.folo.is', 'img.follow.is', 'webp.follow.is', 'image-transformer.rss3.workers.dev'])
const OWN_PREVIEW_SUFFIX = '-image-transformer.rss3.workers.dev'

const hostnameOf = (url: string | undefined): string | null => {
  try {
    return url ? new URL(url).hostname : null
  } catch {
    return null
  }
}

/** Whether a source is this Worker itself, or the imgproxy origin, which must not be fetched through imgproxy. */
export const isOwnSource = (source: URL, requestUrl: string, env: ResizeEnv): boolean => {
  const hostname = source.hostname.toLowerCase().replace(/\.$/, '')
  return (
    OWN_HOSTNAMES.has(hostname) ||
    hostname.endsWith(OWN_PREVIEW_SUFFIX) ||
    [requestUrl, env.IMGPROXY_SOURCE_URL, env.IMGPROXY_URL].some((url) => hostnameOf(url) === hostname)
  )
}

// A client gets this many imgproxy resizes a minute, by IP and per Cloudflare location; beyond it,
// originals. It bounds what one client can queue on the VM.
export const IMGPROXY_RATE_LIMIT_PER_MINUTE = 600

// imgproxy reads the format from the bytes, so /source sends them as opaque bytes that a browser
// neither renders nor runs, should a signed URL ever leak
const SOURCE_RESPONSE_HEADERS = {
  'Content-Type': 'application/octet-stream',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store'
}

// imgproxy sanitises SVG; this also keeps an SVG opened as a page from running anything
const SVG_CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox"

// An upstream error status passes on to the client; anything else is a bad gateway
export const toErrorStatus = (status: number): ContentfulStatusCode =>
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

const parseTargetFormatParam = (value: string | undefined | null): OutputFormat | null => {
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

type RunInBackground = (promise: Promise<unknown>) => void

// Keeps the Worker running for a promise after the response. Outside the Workers runtime, as in
// the tests, there is no execution context and the promise simply runs on.
const backgroundOf =
  (c: AppContext): RunInBackground =>
  (promise) => {
    let executionCtx: { waitUntil(promise: Promise<unknown>): void } | undefined
    try {
      executionCtx = c.executionCtx
    } catch {
      // No ExecutionContext
    }
    executionCtx?.waitUntil(promise)
  }

const fetchOriginal = (source: URL, headers: Headers, cacheTtl: number): Promise<Response> =>
  fetch(source.toString(), {
    headers,
    redirect: 'follow',
    cf: {
      cacheEverything: true,
      cacheTtl
    }
  })

const resizeWithCfImage = async (
  c: AppContext,
  source: URL,
  headers: Headers,
  target: ResizeTarget
): Promise<Response> => {
  const imageOptions: RequestInitCfPropertiesImage = {
    fit: 'cover'
  }

  if (target.width !== undefined) {
    imageOptions.width = target.width
  }
  if (target.height !== undefined) {
    imageOptions.height = target.height
  }
  if (target.format) {
    imageOptions.format = target.format
  }

  try {
    const response = await fetch(source.toString(), {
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
    responseHeaders.set('Cache-Control', CACHE_CONTROL)

    return new Response(response.body, {
      status: 200,
      headers: responseHeaders
    })
  } catch (error) {
    console.error('Image transformation failed:', error)
    return c.json({ error: 'Failed to transform image' }, 502)
  }
}

type ImgproxyResult =
  | { ok: true; response: Response }
  | { ok: false; reason: 'status' | 'content-type' | 'timeout' | 'error'; status?: number; error?: string }

export type ImgproxyTimeouts = { waitMs: number; abortMs: number }

const checkImgproxyResponse = async (response: Response): Promise<ImgproxyResult> => {
  if (response.ok && response.headers.get('content-type')?.startsWith('image/')) {
    return { ok: true, response }
  }
  await response.body?.cancel().catch(() => {})
  return { ok: false, reason: response.ok ? 'content-type' : 'status', status: response.status }
}

// Reads a body to its end, which completes the response's entry in the edge cache
const drain = async (body: ReadableStream<Uint8Array> | null): Promise<number> => {
  if (!body) {
    return 0
  }
  const reader = body.getReader()
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      return bytes
    }
    bytes += value.byteLength
  }
}

/**
 * Asks imgproxy for a resized image through the edge cache. imgproxy sends its response headers
 * once the image is ready, so the wait covers the whole resize and the body follows at once.
 */
export const fetchImgproxy = async (
  url: string,
  originAuthToken: string,
  { waitMs, abortMs }: ImgproxyTimeouts,
  runInBackground: RunInBackground
): Promise<ImgproxyResult> => {
  const startedAt = Date.now()
  const controller = new AbortController()
  const abortTimer = setTimeout(() => controller.abort(), abortMs)
  const pending = fetch(url, {
    headers: new Headers({ [ORIGIN_AUTH_HEADER]: originAuthToken }),
    signal: controller.signal,
    cf: IMGPROXY_CACHE
  })

  let waitTimer: ReturnType<typeof setTimeout> | undefined
  const waited = new Promise<null>((resolve) => {
    waitTimer = setTimeout(() => resolve(null), waitMs)
  })

  let response: Response | null
  try {
    response = await Promise.race([pending, waited])
  } catch (error) {
    clearTimeout(abortTimer)
    return { ok: false, reason: 'error', error: String(error) }
  } finally {
    clearTimeout(waitTimer)
  }

  if (response) {
    clearTimeout(abortTimer)
    return checkImgproxyResponse(response)
  }

  // The original goes out now. The resized image is still read to its end, so that the next
  // request finds it in the edge cache.
  runInBackground(
    pending
      .then(async (late) => {
        const result = await checkImgproxyResponse(late)
        const bytes = result.ok ? await drain(late.body) : 0
        console.log({
          message: 'imgproxy answered after the wait',
          status: late.status,
          bytes,
          elapsedMs: Date.now() - startedAt
        })
      })
      .catch((error) => {
        console.warn({ message: 'imgproxy failed after the wait', error: String(error), elapsedMs: Date.now() - startedAt })
      })
      .finally(() => clearTimeout(abortTimer))
  )
  return { ok: false, reason: 'timeout' }
}

/**
 * In place of a resized image that imgproxy could not deliver: the original, unresized, when it is
 * a raster image, and otherwise cf.image, which sanitises SVG and converts HEIC as it did before.
 */
const serveFallback = async (c: AppContext, source: URL, headers: Headers, target: ResizeTarget): Promise<Response> => {
  try {
    const upstream = await fetchOriginal(source, headers, CACHE_TTL_SECONDS)
    if (!upstream.ok) {
      return c.json({ error: `Failed to fetch image: ${upstream.statusText}` }, toErrorStatus(upstream.status))
    }

    const original = await passThroughImage(upstream, FALLBACK_CACHE_CONTROL)
    if (original) {
      original.headers.set('X-Resize-Backend', 'original')
      return original
    }
  } catch (error) {
    console.error('Original image fetch failed:', error)
    return c.json({ error: 'Failed to fetch image' }, 502)
  }
  return resizeWithCfImage(c, source, headers, target)
}

const resizeWithImgproxy = async (
  c: AppContext,
  source: URL,
  headers: Headers,
  target: ResizeTarget,
  config: ImgproxyConfig,
  timeouts: ImgproxyTimeouts
): Promise<Response> => {
  const startedAt = Date.now()
  const limiter = c.env?.IMGPROXY_RATE_LIMITER
  const clientIp = c.req.header('cf-connecting-ip')
  if (limiter && clientIp) {
    const { success } = await limiter.limit({ key: clientIp }).catch(() => ({ success: true }))
    if (!success) {
      console.warn({ message: 'imgproxy failed, falling back', reason: 'rate-limited', host: source.hostname })
      return serveFallback(c, source, headers, target)
    }
  }

  let result: ImgproxyResult
  try {
    const sourceRoute = config.sourceUrl ?? `${new URL(c.req.url).origin}/source`
    const sourceUrl = await buildSourceUrl(sourceRoute, source.toString(), config.key)
    const imgproxyUrl = await buildImgproxyUrl(config.url, config.key, config.salt, sourceUrl, target)
    result = await fetchImgproxy(imgproxyUrl, config.originAuthToken, timeouts, backgroundOf(c))
  } catch (error) {
    result = { ok: false, reason: 'error', error: String(error) }
  }
  const elapsedMs = Date.now() - startedAt

  if (!result.ok) {
    console.warn({
      message: 'imgproxy failed, falling back',
      reason: result.reason,
      status: result.status,
      error: result.error,
      host: source.hostname,
      elapsedMs
    })
    return serveFallback(c, source, headers, target)
  }

  const { response } = result
  const cacheStatus = response.headers.get('cf-cache-status')
  if (cacheStatus !== 'HIT') {
    // Misses only, for the miss rate and latency; hits would flood the logs
    console.log({ message: 'imgproxy', cache: cacheStatus, status: response.status, elapsedMs })
  }

  const contentType = response.headers.get('content-type') ?? 'application/octet-stream'
  const responseHeaders = new Headers({
    'Content-Type': contentType,
    'Cache-Control': CACHE_CONTROL,
    'X-Content-Type-Options': 'nosniff',
    'X-Resize-Backend': 'imgproxy'
  })
  if (contentType.startsWith('image/svg')) {
    responseHeaders.set('Content-Security-Policy', SVG_CONTENT_SECURITY_POLICY)
  }

  return new Response(response.body, {
    status: 200,
    headers: responseHeaders
  })
}

export type ResizeRoutesOptions = {
  imgproxyWaitMs?: number
  imgproxyAbortMs?: number
}

/** `/` resizes images and passes originals through; `/source` serves originals to imgproxy. */
export const createResizeRoutes = ({
  imgproxyWaitMs = IMGPROXY_WAIT_MS,
  imgproxyAbortMs = IMGPROXY_ABORT_MS
}: ResizeRoutesOptions = {}) => {
  const app = new Hono<AppEnv>()
  const timeouts: ImgproxyTimeouts = { waitMs: imgproxyWaitMs, abortMs: imgproxyAbortMs }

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
        const upstream = await fetchOriginal(parsed, headers, CACHE_TTL_SECONDS)

        if (!upstream.ok) {
          return c.json({ error: `Failed to fetch image: ${upstream.statusText}` }, toErrorStatus(upstream.status))
        }

        const original = await passThroughImage(upstream, CACHE_CONTROL)
        if (original) {
          return original
        }
        // Not a raster image: transform it as before, which rejects non-images and sanitises SVG
      } catch (error) {
        console.error('Image pass-through failed:', error)
        return c.json({ error: 'Failed to fetch image' }, 502)
      }
    }

    const target: ResizeTarget = {
      width: widthParam,
      height: heightParam,
      format: requestedTargetFormat ?? undefined
    }

    const env = c.env ?? {}
    const viaSource = c.req.header(SOURCE_HOP_HEADER) !== undefined
    const backend = viaSource || isOwnSource(parsed, c.req.url, env) ? null : pickResizeBackend(env, parsed.toString())
    if (backend?.name === 'imgproxy') {
      return resizeWithImgproxy(c, parsed, headers, target, backend.config, timeouts)
    }
    return resizeWithCfImage(c, parsed, headers, target)
  })

  // imgproxy fetches originals here, so that they come with the Referer table's headers and
  // through Cloudflare's network and edge cache. Only URLs this Worker signed are served.
  app.get('/source', async (c) => {
    const key = readSourceKey(c.env ?? {})
    if (!key) {
      return c.json({ error: 'Not found' }, 404)
    }

    const url = c.req.query('url')
    const signature = c.req.query('sig')
    if (!url || !signature || !(await verifySourceSignature(url, signature, key))) {
      return c.json({ error: 'Invalid signature' }, 403)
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

    try {
      const upstreamHeaders = buildUpstreamHeaders(parsed)
      upstreamHeaders.set(SOURCE_HOP_HEADER, 'source')
      const upstream = await fetchOriginal(parsed, upstreamHeaders, SOURCE_CACHE_TTL_SECONDS)
      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => {})
        return new Response(null, { status: toErrorStatus(upstream.status) })
      }
      return new Response(upstream.body, { status: 200, headers: SOURCE_RESPONSE_HEADERS })
    } catch (error) {
      console.error('Source fetch for imgproxy failed:', error)
      return c.json({ error: 'Failed to fetch image' }, 502)
    }
  })

  return app
}
