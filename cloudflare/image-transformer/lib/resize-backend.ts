import { isHex } from './imgproxy.ts'

/** The Worker's vars and secrets that choose and reach the resize backend. */
export type ResizeEnv = {
  /** `cf-image` (Cloudflare Images, the default) or `imgproxy`. */
  RESIZE_BACKEND?: string
  /** The share of sources, 0 to 100, that imgproxy resizes; the rest stay on cf.image. Unset means all. */
  IMGPROXY_PERCENTAGE?: string
  /** The imgproxy origin, such as `https://img-origin.folo.is`. */
  IMGPROXY_URL?: string
  /**
   * This Worker's /source route, from which imgproxy fetches originals, on the hostname that
   * imgproxy's IMGPROXY_ALLOWED_SOURCES admits. Unset means /source on the requested hostname.
   */
  IMGPROXY_SOURCE_URL?: string
  /** Secrets: imgproxy's hex-encoded key and salt. The key also signs the /source URLs. */
  IMGPROXY_KEY?: string
  IMGPROXY_SALT?: string
  /** Secret: the X-Folo-Origin-Auth value that the imgproxy origin requires. */
  ORIGIN_AUTH_TOKEN?: string
  /** Rate limiter of imgproxy resizes, by client IP. */
  IMGPROXY_RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> }
}

export type ImgproxyConfig = {
  url: string
  sourceUrl?: string
  key: string
  salt: string
  originAuthToken: string
}

export type ResizeBackend = { name: 'cf-image' } | { name: 'imgproxy'; config: ImgproxyConfig }

const CF_IMAGE: ResizeBackend = { name: 'cf-image' }

const readHex = (value: string | undefined): string | null => {
  const trimmed = value?.trim()
  return trimmed && isHex(trimmed) ? trimmed : null
}

/** The key that signs and checks /source URLs, or null when it is missing or not hex. */
export const readSourceKey = (env: ResizeEnv): string | null => readHex(env.IMGPROXY_KEY)

/** imgproxy's settings, or null when one is missing or the key or salt is not hex. */
export const readImgproxyConfig = (env: ResizeEnv): ImgproxyConfig | null => {
  const url = env.IMGPROXY_URL?.trim().replace(/\/+$/, '')
  const key = readHex(env.IMGPROXY_KEY)
  const salt = readHex(env.IMGPROXY_SALT)
  const originAuthToken = env.ORIGIN_AUTH_TOKEN?.trim()
  if (!url || !key || !salt || !originAuthToken) {
    return null
  }
  return { url, sourceUrl: env.IMGPROXY_SOURCE_URL?.trim() || undefined, key, salt, originAuthToken }
}

/** Unset or empty means all sources; a value that is not a number means none. */
export const parsePercentage = (value: string | undefined): number => {
  if (value === undefined || value.trim() === '') {
    return 100
  }
  const percentage = Number(value)
  return Number.isFinite(percentage) ? Math.min(100, Math.max(0, percentage)) : 0
}

/**
 * A bucket from 0 to 99 that depends only on the source URL (FNV-1a with a final mix), so every
 * size of a source goes to the same backend, and a source stays on imgproxy as the share grows.
 */
export const bucketOf = (value: string): number => {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  hash ^= hash >>> 16
  hash = Math.imul(hash, 0x85ebca6b)
  hash ^= hash >>> 13
  hash = Math.imul(hash, 0xc2b2ae35)
  hash ^= hash >>> 16
  return (hash >>> 0) % 100
}

let reportedIncompleteConfig = false

export const pickResizeBackend = (env: ResizeEnv, sourceUrl: string): ResizeBackend => {
  if (env.RESIZE_BACKEND?.trim() !== 'imgproxy') {
    return CF_IMAGE
  }

  const config = readImgproxyConfig(env)
  if (!config) {
    if (!reportedIncompleteConfig) {
      reportedIncompleteConfig = true
      console.error(
        'RESIZE_BACKEND is imgproxy, but IMGPROXY_URL, IMGPROXY_KEY, IMGPROXY_SALT or ORIGIN_AUTH_TOKEN is missing, or the key or salt is not hex; resizing with cf.image'
      )
    }
    return CF_IMAGE
  }

  return bucketOf(sourceUrl) < parsePercentage(env.IMGPROXY_PERCENTAGE) ? { name: 'imgproxy', config } : CF_IMAGE
}
