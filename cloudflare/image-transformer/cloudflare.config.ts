import { defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'image-transformer',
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
