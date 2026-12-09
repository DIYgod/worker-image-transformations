/**
 * Signed imgproxy URLs for the resize route, and signed URLs of this Worker's /source route, from
 * which imgproxy fetches the originals. imgproxy cannot send per-host headers (that is a Pro
 * feature), so it fetches through this Worker, which applies the Referer table and the edge cache.
 */

export type OutputFormat = 'jpeg' | 'webp' | 'avif'

export type ResizeTarget = {
  width?: number
  height?: number
  format?: OutputFormat
}

const EXTENSIONS: Record<OutputFormat, string> = {
  jpeg: 'jpg',
  webp: 'webp',
  avif: 'avif'
}

// Keeps source signatures apart from imgproxy's, which sign the salt and a path with the same key
const SOURCE_SIGNATURE_CONTEXT = 'image-transformer source\n'

const encoder = new TextEncoder()

export const isHex = (value: string): boolean => /^(?:[0-9a-f]{2})+$/i.test(value)

const hexToBytes = (hex: string): Uint8Array<ArrayBuffer> => {
  if (!isHex(hex)) {
    throw new Error('Expected a hex-encoded value')
  }
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

export const base64UrlEncode = (bytes: Uint8Array): string => {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

const base64UrlDecode = (value: string): Uint8Array<ArrayBuffer> | null => {
  if (!/^[\w-]*$/.test(value)) {
    return null
  }
  try {
    return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0))
  } catch {
    return null
  }
}

const concatBytes = (first: Uint8Array, second: Uint8Array): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(first.length + second.length)
  bytes.set(first)
  bytes.set(second, first.length)
  return bytes
}

// One import per key and isolate
const hmacKeys = new Map<string, Promise<CryptoKey>>()

const importHmacKey = (keyHex: string): Promise<CryptoKey> => {
  let key = hmacKeys.get(keyHex)
  if (!key) {
    key = crypto.subtle.importKey('raw', hexToBytes(keyHex), { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
      'verify'
    ])
    hmacKeys.set(keyHex, key)
  }
  return key
}

// The apps ask for at most about 1,600 pixels. Larger sizes come from probes, up to 99999, which
// would have imgproxy enlarge an image until it runs out of memory. With one side given, imgproxy
// computes the other from the source's aspect ratio, which only its IMGPROXY_MAX_RESULT_DIMENSION
// bounds: 12000 on the VM, cf.image's own limit, which leaves long images their length.
export const MAX_OUTPUT_DIMENSION = 2048

/** Whole pixels, 0 for an unset side, scaled down together so that neither side exceeds the cap. */
const toOutputSize = (width: number | undefined, height: number | undefined): [number, number] => {
  const largest = Math.max(width ?? 0, height ?? 0)
  const scale = largest > MAX_OUTPUT_DIMENSION ? MAX_OUTPUT_DIMENSION / largest : 1
  const toPixels = (value: number | undefined): number =>
    value === undefined ? 0 : Math.min(MAX_OUTPUT_DIMENSION, Math.max(1, Math.round(value * scale)))
  return [toPixels(width), toPixels(height)]
}

/**
 * The processing path for a source. `fill` with enlarging is cf.image's `cover`: the image is
 * scaled, up or down, to fill the box and cropped around the centre. With one dimension it is
 * scaled to that dimension. Without a format, imgproxy picks one from its preferred formats.
 */
export const buildImgproxyPath = (sourceUrl: string, target: ResizeTarget): string => {
  const segments: string[] = []
  if (target.width !== undefined || target.height !== undefined) {
    const [width, height] = toOutputSize(target.width, target.height)
    segments.push(`rs:fill:${width}:${height}:1`)
  }
  const extension = target.format ? `.${EXTENSIONS[target.format]}` : ''
  segments.push(base64UrlEncode(encoder.encode(sourceUrl)) + extension)
  return `/${segments.join('/')}`
}

/** imgproxy's signature: HMAC-SHA256 of the salt and the path, in URL-safe Base64 without padding. */
export const signImgproxyPath = async (path: string, keyHex: string, saltHex: string): Promise<string> => {
  const message = concatBytes(hexToBytes(saltHex), encoder.encode(path))
  const signature = await crypto.subtle.sign('HMAC', await importHmacKey(keyHex), message)
  return base64UrlEncode(new Uint8Array(signature))
}

export const buildImgproxyUrl = async (
  baseUrl: string,
  keyHex: string,
  saltHex: string,
  sourceUrl: string,
  target: ResizeTarget
): Promise<string> => {
  const path = buildImgproxyPath(sourceUrl, target)
  return `${baseUrl.replace(/\/+$/, '')}/${await signImgproxyPath(path, keyHex, saltHex)}${path}`
}

export const signSourceUrl = async (sourceUrl: string, keyHex: string): Promise<string> => {
  const signature = await crypto.subtle.sign(
    'HMAC',
    await importHmacKey(keyHex),
    encoder.encode(SOURCE_SIGNATURE_CONTEXT + sourceUrl)
  )
  return base64UrlEncode(new Uint8Array(signature))
}

export const verifySourceSignature = async (sourceUrl: string, signature: string, keyHex: string): Promise<boolean> => {
  const bytes = base64UrlDecode(signature)
  if (!bytes || bytes.length !== 32) {
    return false
  }
  return crypto.subtle.verify(
    'HMAC',
    await importHmacKey(keyHex),
    bytes,
    encoder.encode(SOURCE_SIGNATURE_CONTEXT + sourceUrl)
  )
}

/** The URL imgproxy fetches a source from: this Worker's /source route at `sourceRoute`, signed. */
export const buildSourceUrl = async (sourceRoute: string, sourceUrl: string, keyHex: string): Promise<string> =>
  `${sourceRoute}?url=${encodeURIComponent(sourceUrl)}&sig=${await signSourceUrl(sourceUrl, keyHex)}`
