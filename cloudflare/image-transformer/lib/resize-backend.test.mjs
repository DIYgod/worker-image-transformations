import assert from 'node:assert/strict'
import { test } from 'node:test'

import { bucketOf, parsePercentage, pickResizeBackend, readImgproxyConfig, readSourceKey } from './resize-backend.ts'

const IMGPROXY_ENV = {
  RESIZE_BACKEND: 'imgproxy',
  IMGPROXY_URL: 'https://img-origin.example/',
  IMGPROXY_SOURCE_URL: ' https://img.example/source ',
  IMGPROXY_KEY: 'ab'.repeat(32),
  IMGPROXY_SALT: 'cd'.repeat(32),
  ORIGIN_AUTH_TOKEN: ' token '
}

const CONFIG = {
  url: 'https://img-origin.example',
  sourceUrl: 'https://img.example/source',
  key: 'ab'.repeat(32),
  salt: 'cd'.repeat(32),
  originAuthToken: 'token'
}

const urls = Array.from(
  { length: 20000 },
  (_, i) => `https://pbs.twimg.com/media/G${(i * 7919).toString(36)}xYz?format=jpg&name=small`
)

const imgproxyShare = (percentage) =>
  urls.filter(
    (url) => pickResizeBackend({ ...IMGPROXY_ENV, IMGPROXY_PERCENTAGE: String(percentage) }, url).name === 'imgproxy'
  )

test('stays on cf.image unless the backend is imgproxy', () => {
  for (const RESIZE_BACKEND of [undefined, '', 'cf-image', 'IMGPROXY', 'imgproxy2']) {
    assert.deepEqual(pickResizeBackend({ ...IMGPROXY_ENV, RESIZE_BACKEND }, urls[0]), { name: 'cf-image' })
  }
  assert.deepEqual(pickResizeBackend({}, urls[0]), { name: 'cf-image' })
})

test('stays on cf.image while imgproxy is not fully configured', (t) => {
  const error = t.mock.method(console, 'error', () => {})

  for (const missing of ['IMGPROXY_URL', 'IMGPROXY_KEY', 'IMGPROXY_SALT', 'ORIGIN_AUTH_TOKEN']) {
    assert.deepEqual(pickResizeBackend({ ...IMGPROXY_ENV, [missing]: ' ' }, urls[0]), { name: 'cf-image' })
    assert.deepEqual(pickResizeBackend({ ...IMGPROXY_ENV, [missing]: undefined }, urls[0]), { name: 'cf-image' })
  }
  assert.deepEqual(pickResizeBackend({ ...IMGPROXY_ENV, IMGPROXY_KEY: 'not hex' }, urls[0]), { name: 'cf-image' })
  assert.deepEqual(pickResizeBackend({ ...IMGPROXY_ENV, IMGPROXY_SALT: 'abc' }, urls[0]), { name: 'cf-image' })
  // Reported once per isolate, not on every request
  assert.equal(error.mock.callCount(), 1)
})

test('reads the imgproxy settings', () => {
  assert.deepEqual(readImgproxyConfig(IMGPROXY_ENV), CONFIG)
  assert.deepEqual(readImgproxyConfig({ ...IMGPROXY_ENV, IMGPROXY_SOURCE_URL: ' ' }), { ...CONFIG, sourceUrl: undefined })
  assert.equal(readImgproxyConfig({ ...IMGPROXY_ENV, IMGPROXY_URL: undefined }), null)
  assert.equal(readImgproxyConfig({ ...IMGPROXY_ENV, ORIGIN_AUTH_TOKEN: '' }), null)
})

test('reads the key that signs /source URLs on its own', () => {
  assert.equal(readSourceKey({ IMGPROXY_KEY: ` ${'ab'.repeat(32)} ` }), 'ab'.repeat(32))
  assert.equal(readSourceKey({ IMGPROXY_KEY: 'not hex' }), null)
  assert.equal(readSourceKey({}), null)
})

test('sends every source to imgproxy at 100 percent and none at 0', () => {
  for (const url of urls.slice(0, 500)) {
    assert.deepEqual(pickResizeBackend({ ...IMGPROXY_ENV, IMGPROXY_PERCENTAGE: '100' }, url), {
      name: 'imgproxy',
      config: CONFIG
    })
    assert.deepEqual(pickResizeBackend(IMGPROXY_ENV, url), { name: 'imgproxy', config: CONFIG })
    assert.deepEqual(pickResizeBackend({ ...IMGPROXY_ENV, IMGPROXY_PERCENTAGE: '0' }, url), { name: 'cf-image' })
  }
})

test('moves the given share of sources, and keeps them there as the share grows', () => {
  const ten = imgproxyShare(10)
  const fifty = new Set(imgproxyShare(50))

  assert.ok(Math.abs(ten.length / urls.length - 0.1) < 0.01, `10%: ${ten.length} of ${urls.length}`)
  assert.ok(Math.abs(fifty.size / urls.length - 0.5) < 0.015, `50%: ${fifty.size} of ${urls.length}`)
  assert.ok(ten.every((url) => fifty.has(url)))
})

test('spreads sources evenly over the buckets', () => {
  const counts = new Array(100).fill(0)
  for (const url of urls) {
    counts[bucketOf(url)]++
  }
  // 200 a bucket on average; a binomial spread stays well inside 30%
  assert.ok(
    counts.every((count) => count > 140 && count < 260),
    `bucket sizes ${Math.min(...counts)}..${Math.max(...counts)}`
  )
  assert.equal(bucketOf(urls[42]), bucketOf(`${urls[42]}`))
})

test('reads the percentage', () => {
  assert.equal(parsePercentage(undefined), 100)
  assert.equal(parsePercentage(''), 100)
  assert.equal(parsePercentage(' 25 '), 25)
  assert.equal(parsePercentage('150'), 100)
  assert.equal(parsePercentage('-5'), 0)
  assert.equal(parsePercentage('ten'), 0)
})
