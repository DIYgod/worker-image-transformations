# Edge Image Transformer

An Edge function built with [Hono](https://hono.dev/) and [jSquash](https://github.com/jamsinclair/jSquash) for on-demand image resizing and metadata retrieval.

## Routes

### `GET /?url=<image_url>&width=<width>&height=<height>&format=<format>`

- `url` (required): Absolute URL of the source image.
- `width`, `height` (optional): Desired output dimensions.
  - Supply one or both values to resize while preserving the source aspect ratio.
  - If neither is provided, the original image is returned unchanged.
- `format` (optional): Desired output format (e.g., `jpeg`, `png`, `webp`, `avif`). If not specified, the source format is preserved.

Returns: The transformed image encoded in the requested format when provided, otherwise the source format. The `Content-Type` mirrors the output.

### `GET /meta/?url=<image_url>`

Returns JSON:

```json
{
  "width": <number>,
  "height": <number>
}
```

## Local Development

The Workers live in `cloudflare/image-proxy` and `cloudflare/image-transformer`. Each one is configured in its `cloudflare.config.ts` and uses the [`cf` CLI](https://developers.cloudflare.com/cf/). Run the commands below in a Worker's directory:

```bash
pnpm install
pnpm dev
```

- `pnpm dev` runs `cf dev`, which starts Vite with the Cloudflare Vite plugin.

## Build & Deploy

```bash
pnpm build       # cf build: writes Build Output to .cloudflare/output/v0
pnpm run deploy  # cf deploy: builds and deploys the Worker
```

## Cloudflare Type Synchronisation

Whenever `cloudflare.config.ts` changes, regenerate the types:

```bash
pnpm cf-typegen
```

This runs `cf workers types`, which writes the `Env` binding types and the Workers runtime types to `.cloudflare/types/index.d.ts`. `pnpm dev` and `pnpm build` refresh the same file.
