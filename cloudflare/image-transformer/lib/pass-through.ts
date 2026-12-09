import { RASTER_MIME_TYPES, SNIFF_LENGTH, sniffImageFormat } from './detect-format.ts'

const readPrefix = async (stream: ReadableStream<Uint8Array>, length: number): Promise<Uint8Array> => {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  try {
    while (received < length) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      received += value.byteLength
    }
  } finally {
    // Not awaited: cancelling one branch of a tee settles only once the other branch is cancelled
    // too or the source is read to its end, which waits on the caller reading the body branch
    reader.cancel().catch(() => {})
  }

  const prefix = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    prefix.set(chunk, offset)
    offset += chunk.byteLength
  }
  return prefix
}

/**
 * Serves the upstream image as it is, without Cloudflare Images, which bills a transformation for
 * every source and parameter set even when nothing changes. The body goes out only when its bytes
 * name a raster format, with that format's content type; anything else returns null, for the
 * caller to transform as before, which rejects non-images and sanitises SVG.
 */
export const passThroughImage = async (upstream: Response, cacheControl: string): Promise<Response | null> => {
  if (!upstream.body) {
    return null
  }

  const [sniffBranch, bodyBranch] = upstream.body.tee()
  const format = sniffImageFormat(await readPrefix(sniffBranch, SNIFF_LENGTH))
  if (!format) {
    await bodyBranch.cancel()
    return null
  }

  return new Response(bodyBranch, {
    status: 200,
    headers: {
      'Content-Type': RASTER_MIME_TYPES[format],
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff'
    }
  })
}
