import { defineConfig } from 'cf/config'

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
    }
  }
})
