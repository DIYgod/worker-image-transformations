import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'

import { buildSourceUrl, signImgproxyPath, verifySourceSignature } from './imgproxy.ts'
import { SOURCE_HOP_HEADER, createResizeRoutes, isOwnSource } from './resize-routes.ts'

const KEY = 'ab'.repeat(32)
const SALT = 'cd'.repeat(32)
const YEAR = 60 * 60 * 24 * 365

const IMGPROXY_ENV = {
  RESIZE_BACKEND: 'imgproxy',
  IMGPROXY_PERCENTAGE: '100',
  IMGPROXY_URL: 'https://img-origin.example',
  IMGPROXY_SOURCE_URL: 'https://img.folo.is/source',
  IMGPROXY_KEY: KEY,
  IMGPROXY_SALT: SALT,
  ORIGIN_AUTH_TOKEN: 'origin-token'
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const WEBP = new TextEncoder().encode('RIFF\x00\x00\x00\x00WEBPVP8 resized')
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"></svg>'

const realFetch = globalThis.fetch
let calls = []
let logs = []

// Answers each fetch with the first handler whose prefix starts the URL
const mockFetch = (...handlers) => {
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url
    calls.push({ url, init })
    const match = handlers.find(([prefix]) => url.startsWith(prefix))
    if (!match) {
      throw new Error(`Unexpected fetch: ${url}`)
    }
    return match[1](url, init)
  }
}

// The Workers runtime's execution context, keeping what the Worker leaves running
const executionContext = () => {
  const tasks = []
  return { tasks, waitUntil: (promise) => tasks.push(promise), passThroughOnException() {} }
}

const resizeUrl = (params, host = 'https://img.folo.is') => `${host}/?${new URLSearchParams(params)}`

const bytesOf = async (response) => new Uint8Array(await response.arrayBuffer())

// A body that records whether it was read to its end
const trackedBody = (bytes) => {
  const state = { readToEnd: false }
  let sent = false
  const body = new ReadableStream({
    pull(controller) {
      if (sent) {
        state.readToEnd = true
        controller.close()
        return
      }
      sent = true
      controller.enqueue(bytes)
    }
  })
  return { body, state }
}

// Checks imgproxy's signature and splits the URL into options, extension and the /source URL
const parseImgproxyUrl = async (url) => {
  const [, signature, ...segments] = new URL(url).pathname.split('/')
  assert.equal(signature, await signImgproxyPath(`/${segments.join('/')}`, KEY, SALT))
  const [encoded, extension] = segments.at(-1).split('.')
  return {
    options: segments.slice(0, -1),
    extension,
    source: new URL(Buffer.from(encoded, 'base64url').toString())
  }
}

const logged = (level, message) => logs.find((entry) => entry.level === level && entry.entry?.message === message)?.entry

beforeEach(() => {
  calls = []
  logs = []
  for (const level of ['log', 'warn', 'error']) {
    mock.method(console, level, (entry) => logs.push({ level, entry }))
  }
})

afterEach(() => {
  globalThis.fetch = realFetch
  mock.restoreAll()
})

test('resizes with cf.image by default, as before', async () => {
  mockFetch(['https://example.com/', () => new Response(WEBP, { headers: { 'Content-Type': 'image/webp' } })])

  for (const env of [{}, { ...IMGPROXY_ENV, RESIZE_BACKEND: 'cf-image' }, { ...IMGPROXY_ENV, IMGPROXY_PERCENTAGE: '0' }]) {
    calls = []
    const response = await createResizeRoutes().request(
      resizeUrl({ url: 'https://example.com/a.jpg', width: '160', height: '160' }),
      {},
      env
    )

    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Content-Type'), 'image/webp')
    assert.equal(response.headers.get('Cache-Control'), `public, max-age=${YEAR}`)
    assert.equal(response.headers.get('X-Resize-Backend'), null)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://example.com/a.jpg')
    assert.equal(calls[0].init.headers.get('Referer'), 'https://example.com')
    assert.deepEqual(calls[0].init.cf, {
      image: { fit: 'cover', width: 160, height: 160 },
      cacheEverything: true,
      cacheTtl: YEAR
    })
  }
})

test('resizes with imgproxy through a signed URL and the edge cache', async () => {
  mockFetch([
    'https://img-origin.example/',
    () => new Response(WEBP, { headers: { 'Content-Type': 'image/webp', 'cf-cache-status': 'MISS' } })
  ])

  // A preview hostname: imgproxy still fetches the original from IMGPROXY_SOURCE_URL
  const response = await createResizeRoutes().request(
    resizeUrl({ url: 'https://i.pixiv.re/img/a.png', width: '288', height: '288' }, 'https://preview.example.workers.dev'),
    {},
    IMGPROXY_ENV,
    executionContext()
  )

  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Content-Type'), 'image/webp')
  assert.equal(response.headers.get('Cache-Control'), `public, max-age=${YEAR}`)
  assert.equal(response.headers.get('X-Resize-Backend'), 'imgproxy')
  assert.equal(response.headers.get('Content-Security-Policy'), null)
  assert.deepEqual(await bytesOf(response), WEBP)

  assert.equal(calls.length, 1)
  const { url, init } = calls[0]
  assert.deepEqual(init.cf, {
    cacheEverything: true,
    cacheTtlByStatus: {
      '200-299': YEAR,
      '404': 300,
      '410': 300,
      '422': 300,
      '400-403': -1,
      '405-409': -1,
      '411-421': -1,
      '423-599': -1
    }
  })
  // Every 4xx and 5xx status has exactly one entry
  const statuses = Object.keys(init.cf.cacheTtlByStatus).flatMap((key) => {
    const [from, to = from] = key.split('-').map(Number)
    return Array.from({ length: to - from + 1 }, (_, i) => from + i)
  })
  assert.deepEqual(statuses.filter((status) => status >= 400).sort((a, b) => a - b), Array.from({ length: 200 }, (_, i) => 400 + i))
  assert.equal(init.headers.get('X-Folo-Origin-Auth'), 'origin-token')
  assert.equal(init.signal.aborted, false)

  // The normalized source goes through the /source route, signed
  const { options, extension, source } = await parseImgproxyUrl(url)
  assert.deepEqual(options, ['rs:fill:288:288:1'])
  assert.equal(extension, undefined)
  assert.equal(`${source.origin}${source.pathname}`, 'https://img.folo.is/source')
  assert.equal(source.searchParams.get('url'), 'https://i.pximg.net/img/a.png')
  assert.equal(await verifySourceSignature('https://i.pximg.net/img/a.png', source.searchParams.get('sig'), KEY), true)

  assert.equal(logged('log', 'imgproxy').cache, 'MISS')
})

test('builds the /source URL on the requested hostname when IMGPROXY_SOURCE_URL is unset', async () => {
  mockFetch(['https://img-origin.example/', () => new Response(WEBP, { headers: { 'Content-Type': 'image/webp' } })])

  const env = { ...IMGPROXY_ENV, IMGPROXY_SOURCE_URL: undefined }
  await createResizeRoutes().request(
    resizeUrl({ url: 'https://example.com/a+b.png?x=1 2', width: '96' }, 'http://localhost:8787'),
    {},
    env
  )

  const { source } = await parseImgproxyUrl(calls[0].url)
  assert.equal(`${source.origin}${source.pathname}`, 'http://localhost:8787/source')
  assert.equal(source.searchParams.get('url'), 'https://example.com/a+b.png?x=1%202')
})

test('asks imgproxy for the requested format and logs nothing on a cache hit', async () => {
  mockFetch([
    'https://img-origin.example/',
    () => new Response(WEBP, { headers: { 'Content-Type': 'image/webp', 'cf-cache-status': 'HIT' } })
  ])

  const app = createResizeRoutes()
  const cases = [
    [{ width: '600', format: 'png' }, ['rs:fill:600:0:1'], 'webp'],
    [{ height: '1200', format: 'jpg' }, ['rs:fill:0:1200:1'], 'jpg'],
    [{ width: '9000', height: '3000' }, ['rs:fill:2048:683:1'], undefined],
    [{ format: 'avif' }, [], 'avif']
  ]
  for (const [params, expectedOptions, expectedExtension] of cases) {
    calls = []
    const response = await app.request(resizeUrl({ url: 'https://example.com/a.png', ...params }), {}, IMGPROXY_ENV)
    assert.equal(response.status, 200)
    const { options, extension } = await parseImgproxyUrl(calls[0].url)
    assert.deepEqual(options, expectedOptions)
    assert.equal(extension, expectedExtension)
  }
  assert.deepEqual(logs, [])
})

test('sends a sizeless SVG to imgproxy, which sanitises it', async () => {
  mockFetch(
    ['https://example.com/', () => new Response(SVG, { headers: { 'Content-Type': 'image/svg+xml' } })],
    ['https://img-origin.example/', () => new Response(SVG, { headers: { 'Content-Type': 'image/svg+xml' } })]
  )

  const response = await createResizeRoutes().request(resizeUrl({ url: 'https://example.com/logo.svg' }), {}, IMGPROXY_ENV)

  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Content-Type'), 'image/svg+xml')
  assert.match(response.headers.get('Content-Security-Policy'), /sandbox/)
  assert.equal(calls.length, 2)
  const { options, extension } = await parseImgproxyUrl(calls[1].url)
  assert.deepEqual(options, [])
  assert.equal(extension, undefined)
})

test('passes sizeless raster images through without imgproxy', async () => {
  mockFetch(['https://example.com/', () => new Response(PNG, { headers: { 'Content-Type': 'text/plain' } })])

  const response = await createResizeRoutes().request(resizeUrl({ url: 'https://example.com/a.png' }), {}, IMGPROXY_ENV)

  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Content-Type'), 'image/png')
  assert.equal(response.headers.get('Cache-Control'), `public, max-age=${YEAR}`)
  assert.deepEqual(await bytesOf(response), PNG)
  assert.equal(calls.length, 1)
})

const assertServedOriginal = async (response) => {
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Content-Type'), 'image/png')
  assert.equal(response.headers.get('Cache-Control'), 'public, max-age=300')
  assert.equal(response.headers.get('X-Resize-Backend'), 'original')
  assert.deepEqual(await bytesOf(response), PNG)

  const original = calls.at(-1)
  assert.equal(original.url, 'https://example.com/a.png')
  assert.equal(original.init.headers.get('Referer'), 'https://example.com')
  assert.deepEqual(original.init.cf, { cacheEverything: true, cacheTtl: YEAR })
}

const serveOriginalPng = ['https://example.com/', () => new Response(PNG, { headers: { 'Content-Type': 'image/png' } })]
const fallbackReason = () => logged('warn', 'imgproxy failed, falling back')?.reason

for (const [name, imgproxyResponse, reason] of [
  ['an error status', () => new Response('busy', { status: 429 }), 'status'],
  ['a response that is not an image', () => new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }), 'content-type'],
  [
    'a network error',
    () => {
      throw new TypeError('connection refused')
    },
    'error'
  ]
]) {
  test(`serves the original on ${name} from imgproxy`, async () => {
    mockFetch(['https://img-origin.example/', imgproxyResponse], serveOriginalPng)
    const ctx = executionContext()

    const response = await createResizeRoutes().request(
      resizeUrl({ url: 'https://example.com/a.png', width: '160', height: '160' }),
      {},
      IMGPROXY_ENV,
      ctx
    )

    await assertServedOriginal(response)
    assert.equal(fallbackReason(), reason)
    assert.equal(ctx.tasks.length, 0)
  })
}

test('serves the original after the wait, and still reads the late answer into the cache', async () => {
  const late = trackedBody(WEBP)
  let signal
  mockFetch(
    [
      'https://img-origin.example/',
      (_url, init) => {
        signal = init.signal
        return new Promise((resolve) =>
          setTimeout(() => resolve(new Response(late.body, { headers: { 'Content-Type': 'image/webp' } })), 500)
        )
      }
    ],
    serveOriginalPng
  )
  const ctx = executionContext()

  const startedAt = Date.now()
  const response = await createResizeRoutes({ imgproxyWaitMs: 20, imgproxyAbortMs: 5000 }).request(
    resizeUrl({ url: 'https://example.com/a.png', width: '160', height: '160' }),
    {},
    IMGPROXY_ENV,
    ctx
  )

  await assertServedOriginal(response)
  assert.equal(fallbackReason(), 'timeout')
  assert.ok(Date.now() - startedAt < 400, 'the original went out before imgproxy answered')
  assert.equal(late.state.readToEnd, false)

  assert.equal(ctx.tasks.length, 1)
  await Promise.all(ctx.tasks)
  assert.equal(late.state.readToEnd, true)
  assert.equal(signal.aborted, false)
  const answered = logged('log', 'imgproxy answered after the wait')
  assert.equal(answered.status, 200)
  assert.equal(answered.bytes, WEBP.byteLength)
})

test('gives up on imgproxy in the background after the abort time', async () => {
  let signal
  mockFetch(
    [
      'https://img-origin.example/',
      (_url, init) =>
        new Promise((_resolve, reject) => {
          signal = init.signal
          signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted', 'AbortError')))
        })
    ],
    serveOriginalPng
  )
  const ctx = executionContext()

  const response = await createResizeRoutes({ imgproxyWaitMs: 20, imgproxyAbortMs: 80 }).request(
    resizeUrl({ url: 'https://example.com/a.png', width: '160', height: '160' }),
    {},
    IMGPROXY_ENV,
    ctx
  )

  await assertServedOriginal(response)
  assert.equal(fallbackReason(), 'timeout')
  assert.equal(signal.aborted, false)

  await Promise.all(ctx.tasks)
  assert.equal(signal.aborted, true)
  assert.match(logged('warn', 'imgproxy failed after the wait').error, /AbortError/)
})

test('serves the original when imgproxy is late and there is no execution context', async () => {
  mockFetch(['https://img-origin.example/', () => new Promise(() => {})], serveOriginalPng)

  const response = await createResizeRoutes({ imgproxyWaitMs: 20, imgproxyAbortMs: 40 }).request(
    resizeUrl({ url: 'https://example.com/a.png', width: '160', height: '160' }),
    {},
    IMGPROXY_ENV
  )

  await assertServedOriginal(response)
  assert.equal(fallbackReason(), 'timeout')
})

test('passes the error on when the original cannot be served either', async () => {
  mockFetch(
    ['https://img-origin.example/', () => new Response(null, { status: 502 })],
    ['https://example.com/', () => new Response('missing', { status: 404 })]
  )

  const missing = await createResizeRoutes().request(
    resizeUrl({ url: 'https://example.com/a.png', width: '160' }),
    {},
    IMGPROXY_ENV
  )

  assert.equal(missing.status, 404)
  assert.equal(calls.length, 2)
})

test('falls back to cf.image for an original that is not a raster image', async () => {
  const SANITISED = '<svg xmlns="http://www.w3.org/2000/svg"><!-- sanitised --></svg>'
  mockFetch(
    ['https://img-origin.example/', () => new Response(null, { status: 502 })],
    [
      'https://example.com/',
      (_url, init) =>
        init.cf?.image
          ? new Response(SANITISED, { headers: { 'Content-Type': 'image/svg+xml' } })
          : new Response(SVG, { headers: { 'Content-Type': 'image/svg+xml' } })
    ]
  )

  const response = await createResizeRoutes().request(
    resizeUrl({ url: 'https://example.com/logo.svg', width: '96', height: '96' }),
    {},
    IMGPROXY_ENV
  )

  // An SVG never goes out raw: cf.image sanitises it, as before imgproxy
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Content-Type'), 'image/svg+xml')
  assert.equal(response.headers.get('Cache-Control'), `public, max-age=${YEAR}`)
  assert.equal(await response.text(), SANITISED)
  assert.deepEqual(calls.at(-1).init.cf, {
    image: { fit: 'cover', width: 96, height: 96 },
    cacheEverything: true,
    cacheTtl: YEAR
  })
  assert.equal(fallbackReason(), 'status')
})

test('serves signed sources to imgproxy with the Referer table, given the key alone', async () => {
  mockFetch(['https://i.pximg.net/', () => new Response(PNG, { headers: { 'Content-Type': 'image/png' } })])

  const sourceUrl = await buildSourceUrl('https://img.folo.is/source', 'https://i.pximg.net/img/a.png?x=1+2', KEY)
  const response = await createResizeRoutes().request(sourceUrl, {}, { IMGPROXY_KEY: KEY })

  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Content-Type'), 'application/octet-stream')
  assert.equal(response.headers.get('Content-Security-Policy'), "default-src 'none'; sandbox")
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff')
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(await bytesOf(response), PNG)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://i.pximg.net/img/a.png?x=1+2')
  assert.equal(calls[0].init.headers.get('Referer'), 'https://www.pixiv.net')
  assert.deepEqual(calls[0].init.cf, { cacheEverything: true, cacheTtl: 60 * 60 })
})

test('passes the status of a failed source on to imgproxy', async () => {
  mockFetch(['https://example.com/', () => new Response('missing', { status: 404 })])

  const sourceUrl = await buildSourceUrl('https://img.folo.is/source', 'https://example.com/a.png', KEY)
  const response = await createResizeRoutes().request(sourceUrl, {}, IMGPROXY_ENV)

  assert.equal(response.status, 404)
})

test('refuses source requests it did not sign', async () => {
  mockFetch()
  const app = createResizeRoutes()
  const sourceUrl = await buildSourceUrl('https://img.folo.is/source', 'https://example.com/a.png', KEY)

  const tampered = new URL(sourceUrl)
  tampered.searchParams.set('url', 'https://example.com/b.png')
  assert.equal((await app.request(tampered.toString(), {}, IMGPROXY_ENV)).status, 403)
  assert.equal((await app.request('https://img.folo.is/source?url=https://example.com/a.png', {}, IMGPROXY_ENV)).status, 403)
  assert.equal((await app.request(sourceUrl, {}, { ...IMGPROXY_ENV, IMGPROXY_KEY: 'ef'.repeat(32) })).status, 403)
  // Without the key the route does not exist
  assert.equal((await app.request(sourceUrl, {}, {})).status, 404)
  assert.equal(calls.length, 0)
})

test('never sends this Worker or the imgproxy origin to imgproxy', async () => {
  mockFetch(['https://', () => new Response(WEBP, { headers: { 'Content-Type': 'image/webp' } })])
  const app = createResizeRoutes()

  for (const source of [
    'https://img.folo.is/?url=https%3A%2F%2Fexample.com%2Fa.png&width=96',
    'https://IMG.FOLO.IS./x.png',
    'https://img.follow.is/?url=x',
    'https://webp.follow.is/?url=x',
    'https://image-transformer.rss3.workers.dev/?url=x',
    'https://some-alias-image-transformer.rss3.workers.dev/?url=x',
    'https://img-origin.example/abc/rs:fill:1:1:1/x',
    'https://requested.example/?url=x'
  ]) {
    calls = []
    const response = await app.request(
      resizeUrl({ url: source, width: '96', height: '96' }, 'https://requested.example'),
      {},
      IMGPROXY_ENV
    )
    assert.equal(response.status, 200, source)
    assert.equal(calls.length, 1, source)
    assert.ok(calls[0].init.cf.image, `${source} resized with cf.image`)
  }
  assert.equal(isOwnSource(new URL('https://example.com/a.png'), 'https://img.folo.is/', IMGPROXY_ENV), false)
})

test('resizes with cf.image when the request comes from /source', async () => {
  mockFetch(['https://example.com/', () => new Response(WEBP, { headers: { 'Content-Type': 'image/webp' } })])

  const response = await createResizeRoutes().request(
    resizeUrl({ url: 'https://example.com/a.png', width: '96' }),
    { headers: { [SOURCE_HOP_HEADER]: 'source' } },
    IMGPROXY_ENV
  )

  assert.equal(response.status, 200)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].init.cf.image)
})

test('marks the originals /source fetches, so they cannot start another imgproxy job', async () => {
  mockFetch(['https://example.com/', () => new Response(PNG, { headers: { 'Content-Type': 'image/png' } })])

  const sourceUrl = await buildSourceUrl('https://img.folo.is/source', 'https://example.com/a.png', KEY)
  await createResizeRoutes().request(sourceUrl, {}, IMGPROXY_ENV)

  assert.equal(calls[0].init.headers.get(SOURCE_HOP_HEADER), 'source')
})

test('serves originals to a client over the imgproxy rate limit', async () => {
  mockFetch(['https://img-origin.example/', () => new Response(WEBP, { headers: { 'Content-Type': 'image/webp' } })], serveOriginalPng)
  const keys = []
  let allowed = 1
  const env = {
    ...IMGPROXY_ENV,
    IMGPROXY_RATE_LIMITER: {
      limit: async ({ key }) => {
        keys.push(key)
        return { success: allowed-- > 0 }
      }
    }
  }
  const app = createResizeRoutes()
  const request = () =>
    app.request(
      resizeUrl({ url: 'https://example.com/a.png', width: '160', height: '160' }),
      { headers: { 'cf-connecting-ip': '203.0.113.7' } },
      env
    )

  const first = await request()
  assert.equal(first.headers.get('X-Resize-Backend'), 'imgproxy')

  calls = []
  await assertServedOriginal(await request())
  assert.equal(calls.length, 1, 'imgproxy was not asked')
  assert.equal(fallbackReason(), 'rate-limited')
  assert.deepEqual(keys, ['203.0.113.7', '203.0.113.7'])
})
