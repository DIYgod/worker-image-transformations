import { defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'image-proxy',
    compatibilityDate: '2025-08-03',
    entrypoint: './index.ts',
    // Pin the live workers.dev and Preview URL settings so a deploy does not change them.
    workersDev: true,
    previewUrls: false,
    observability: {
      enabled: true,
      logs: {
        enabled: true
      }
    }
  }
})
