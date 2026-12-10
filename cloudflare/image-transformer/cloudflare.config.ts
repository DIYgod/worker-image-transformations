import { bindings, defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'image-transformer',
    compatibilityDate: '2025-08-03',
    entrypoint: './index.ts',
    // Pin the live workers.dev and Preview URL settings so a deploy does not change them.
    workersDev: true,
    previewUrls: true,
    observability: {
      enabled: true,
      logs: {
        enabled: true
      }
    },
    // The resize backend, see README.md: `cf-image` (Cloudflare Images), or `imgproxy` (the VM)
    // for IMGPROXY_PERCENTAGE percent of sources and cf.image for the rest. imgproxy also needs
    // the secrets IMGPROXY_KEY, IMGPROXY_SALT and ORIGIN_AUTH_TOKEN, which are set on the Worker,
    // not here; without them every request stays on cf.image.
    env: {
      RESIZE_BACKEND: bindings.text('cf-image'),
      IMGPROXY_PERCENTAGE: bindings.text('10'),
      IMGPROXY_URL: bindings.text('https://img-origin.folo.is'),
      // Must equal IMGPROXY_ALLOWED_SOURCES on the VM
      IMGPROXY_SOURCE_URL: bindings.text('https://img.folo.is/source'),
      // imgproxy resizes by client IP; keep the limit equal to IMGPROXY_RATE_LIMIT_PER_MINUTE.
      // The namespace is account-wide: another Worker with the same id would share the counts.
      IMGPROXY_RATE_LIMITER: bindings.rateLimit({ namespace: '7341', simple: { limit: 600, period: 60 } })
    }
  }
})
