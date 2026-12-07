import assert from 'node:assert/strict'
import { test } from 'node:test'

import { detectImageFormat, sniffImageFormat } from './detect-format.ts'

const bytes = (...values) => new Uint8Array(values)
const ascii = (text) => new TextEncoder().encode(text)
const withPrefix = (prefix, length = 32) => {
  const buffer = new Uint8Array(Math.max(length, prefix.length))
  buffer.set(prefix)
  return buffer
}

const bmpHeader = (infoHeaderSize) => {
  const buffer = new Uint8Array(32)
  buffer.set(ascii('BM'))
  new DataView(buffer.buffer).setUint32(14, infoHeaderSize, true)
  return buffer
}

test('names raster formats by their leading bytes', () => {
  assert.equal(sniffImageFormat(withPrefix(bytes(0xff, 0xd8, 0xff, 0xe0))), 'jpeg')
  assert.equal(sniffImageFormat(withPrefix(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))), 'png')
  assert.equal(sniffImageFormat(withPrefix(ascii('RIFF\x00\x00\x00\x00WEBPVP8 '))), 'webp')
  assert.equal(sniffImageFormat(withPrefix(ascii('\x00\x00\x00\x1cftypavif'))), 'avif')
  assert.equal(sniffImageFormat(withPrefix(ascii('GIF89a'))), 'gif')
  assert.equal(sniffImageFormat(withPrefix(ascii('GIF87a'))), 'gif')
  assert.equal(sniffImageFormat(bmpHeader(40)), 'bmp')
  assert.equal(sniffImageFormat(withPrefix(bytes(0x00, 0x00, 0x01, 0x00, 0x01, 0x00))), 'ico')
})

test('names nothing else', () => {
  assert.equal(sniffImageFormat(withPrefix(ascii('<svg xmlns="http://www.w3.org/2000/svg">'))), null)
  assert.equal(sniffImageFormat(withPrefix(ascii('<?xml version="1.0"?><svg>'))), null)
  assert.equal(sniffImageFormat(withPrefix(ascii('<!DOCTYPE html><html>'))), null)
  assert.equal(sniffImageFormat(withPrefix(ascii('\x00\x00\x00\x1cftypheic'))), null)
  assert.equal(sniffImageFormat(bmpHeader(7)), null)
  assert.equal(sniffImageFormat(withPrefix(bytes(0x00, 0x00, 0x01, 0x00, 0x00, 0x00))), null)
  assert.equal(sniffImageFormat(bytes(0xff, 0xd8)), null)
  assert.equal(sniffImageFormat(new Uint8Array(0)), null)
})

test('detects only the formats the meta route decodes', () => {
  assert.equal(detectImageFormat(withPrefix(bytes(0xff, 0xd8, 0xff)), null), 'jpeg')
  assert.equal(detectImageFormat(withPrefix(ascii('GIF89a')), null), null)
  assert.equal(detectImageFormat(withPrefix(ascii('GIF89a')), 'image/png'), 'png')
  assert.equal(detectImageFormat(withPrefix(ascii('<svg>')), 'image/svg+xml'), null)
})
