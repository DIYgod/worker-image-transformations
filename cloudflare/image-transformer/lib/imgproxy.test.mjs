import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildImgproxyPath,
  buildImgproxyUrl,
  buildSourceUrl,
  signImgproxyPath,
  signSourceUrl,
  verifySourceSignature
} from './imgproxy.ts'

// imgproxy's documented example: key "secret", salt "hello"
const KEY = '736563726574'
const SALT = '68656C6C6F'

const encode = (text) => Buffer.from(text).toString('base64url')

test('signs a path the way imgproxy documents it', async () => {
  const path = '/rs:fill:300:400:0/g:sm/aHR0cDovL2V4YW1w/bGUuY29tL2ltYWdl/cy9jdXJpb3NpdHku/anBn.png'
  assert.equal(await signImgproxyPath(path, KEY, SALT), 'oKfUtW34Dvo2BGQehJFR4Nr0_rIjOtdtzJ3QFsUcXH8')
  assert.equal(await signImgproxyPath(path, KEY, SALT.toLowerCase()), 'oKfUtW34Dvo2BGQehJFR4Nr0_rIjOtdtzJ3QFsUcXH8')
})

test('fills the box like cf.image cover, and scales to a single dimension', () => {
  const source = 'https://example.com/a.jpg'
  assert.equal(buildImgproxyPath(source, { width: 160, height: 160 }), `/rs:fill:160:160:1/${encode(source)}`)
  assert.equal(buildImgproxyPath(source, { width: 600 }), `/rs:fill:600:0:1/${encode(source)}`)
  assert.equal(buildImgproxyPath(source, { height: 1200 }), `/rs:fill:0:1200:1/${encode(source)}`)
  // imgproxy takes whole pixels
  assert.equal(buildImgproxyPath(source, { width: 160.4, height: 0.2 }), `/rs:fill:160:1:1/${encode(source)}`)
})

test('caps the output at 2048 pixels, keeping the requested proportions', () => {
  const source = 'https://example.com/a.jpg'
  assert.equal(buildImgproxyPath(source, { width: 2048, height: 1600 }), `/rs:fill:2048:1600:1/${encode(source)}`)
  assert.equal(buildImgproxyPath(source, { width: 5000, height: 5000 }), `/rs:fill:2048:2048:1/${encode(source)}`)
  assert.equal(buildImgproxyPath(source, { width: 4000, height: 1000 }), `/rs:fill:2048:512:1/${encode(source)}`)
  assert.equal(buildImgproxyPath(source, { height: 99999 }), `/rs:fill:0:2048:1/${encode(source)}`)
  assert.equal(buildImgproxyPath(source, { width: 99999, height: 10 }), `/rs:fill:2048:1:1/${encode(source)}`)
})

test('names a requested format by extension and leaves the format to imgproxy otherwise', () => {
  const source = 'https://example.com/a.png'
  assert.equal(buildImgproxyPath(source, {}), `/${encode(source)}`)
  assert.equal(buildImgproxyPath(source, { width: 96, height: 96, format: 'webp' }), `/rs:fill:96:96:1/${encode(source)}.webp`)
  assert.equal(buildImgproxyPath(source, { format: 'jpeg' }), `/${encode(source)}.jpg`)
  assert.equal(buildImgproxyPath(source, { format: 'avif' }), `/${encode(source)}.avif`)
})

test('encodes any source URL in URL-safe Base64', () => {
  const source = 'https://例え.jp/画像.png?a=1&b=2+3#frag/~'
  const path = buildImgproxyPath(source, {})
  assert.match(path, /^\/[\w-]+$/)
  assert.equal(Buffer.from(path.slice(1), 'base64url').toString(), source)
})

test('puts the signature in front of the path', async () => {
  const source = 'https://example.com/a.jpg'
  const url = await buildImgproxyUrl('https://img-origin.example/', KEY, SALT, source, { width: 160, height: 160 })
  const [, signature, ...rest] = new URL(url).pathname.split('/')
  const path = `/${rest.join('/')}`

  assert.ok(url.startsWith('https://img-origin.example/') && !url.startsWith('https://img-origin.example//'))
  assert.equal(path, buildImgproxyPath(source, { width: 160, height: 160 }))
  assert.equal(signature, await signImgproxyPath(path, KEY, SALT))
})

test('signs the /source URL it gives imgproxy', async () => {
  const source = 'https://i.pximg.net/img-original/img/1_p0.png?x=1&y=2'
  const routeUrl = new URL(await buildSourceUrl('https://img.folo.is/source', source, KEY))

  assert.equal(`${routeUrl.origin}${routeUrl.pathname}`, 'https://img.folo.is/source')
  assert.equal(routeUrl.searchParams.get('url'), source)
  assert.equal(routeUrl.searchParams.get('sig'), await signSourceUrl(source, KEY))
  assert.equal(await verifySourceSignature(source, routeUrl.searchParams.get('sig'), KEY), true)
})

test('refuses source URLs it did not sign', async () => {
  const source = 'https://example.com/a.jpg'
  const signature = await signSourceUrl(source, KEY)
  const flipped = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1)

  assert.equal(await verifySourceSignature('https://example.com/b.jpg', signature, KEY), false)
  assert.equal(await verifySourceSignature(source, signature, 'ab'.repeat(32)), false)
  assert.equal(await verifySourceSignature(source, flipped, KEY), false)
  assert.equal(await verifySourceSignature(source, signature.slice(0, -1), KEY), false)
  assert.equal(await verifySourceSignature(source, 'not base64!', KEY), false)
  assert.equal(await verifySourceSignature(source, '', KEY), false)
  // An imgproxy signature of the same text is not a source signature
  assert.equal(await verifySourceSignature(source, await signImgproxyPath(source, KEY, SALT), KEY), false)
})
