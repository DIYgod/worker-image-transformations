import assert from 'node:assert/strict'
import { test } from 'node:test'

import { passThroughImage } from './pass-through.ts'

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const CACHE_CONTROL = 'public, max-age=60'

// Splits the body across chunks the way a network stream may deliver it
const streamOf = (...chunks) =>
  new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk))
      controller.close()
    }
  })

test('passes a raster image through with its own content type', async () => {
  const body = [...PNG_SIGNATURE, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
  const upstream = new Response(streamOf(body.slice(0, 3), body.slice(3, 9), body.slice(9)), {
    headers: { 'Content-Type': 'text/html' }
  })

  const response = await passThroughImage(upstream, CACHE_CONTROL)

  assert.ok(response)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Content-Type'), 'image/png')
  assert.equal(response.headers.get('Cache-Control'), CACHE_CONTROL)
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff')
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], body)
})

test('passes a body shorter than the sniffed prefix through whole', async () => {
  const body = [0xff, 0xd8, 0xff, 0xd9]
  const response = await passThroughImage(new Response(streamOf(body)), CACHE_CONTROL)

  assert.ok(response)
  assert.equal(response.headers.get('Content-Type'), 'image/jpeg')
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], body)
})

test('does not wait for the rest of a body longer than the sniffed prefix', { timeout: 2000 }, async () => {
  const head = [...PNG_SIGNATURE, ...new Array(56).fill(7)]
  const tail = new Array(64).fill(9)
  const chunks = [head, tail]
  // Pull-based, like a network body: the end is known only once the reader asks for more
  const upstream = new Response(
    new ReadableStream({
      pull(controller) {
        const chunk = chunks.shift()
        if (chunk) controller.enqueue(new Uint8Array(chunk))
        else controller.close()
      }
    })
  )

  const response = await passThroughImage(upstream, CACHE_CONTROL)

  assert.ok(response)
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [...head, ...tail])
})

test('leaves anything but a raster image to the transformation', async () => {
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  const upstream = new Response(streamOf([...svg]), { headers: { 'Content-Type': 'image/svg+xml' } })

  assert.equal(await passThroughImage(upstream, CACHE_CONTROL), null)
  assert.equal(await passThroughImage(new Response(null), CACHE_CONTROL), null)
})
