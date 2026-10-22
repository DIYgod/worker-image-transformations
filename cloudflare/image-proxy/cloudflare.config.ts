import { defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'image-proxy',
    compatibilityDate: '2025-08-03',
    entrypoint: './index.ts',
    observability: {
      enabled: true,
      logs: {
        enabled: true
      }
    }
  }
})
