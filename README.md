# Edge Image Transformer

An Edge function built with [Hono](https://hono.dev/) for on-demand image resizing and metadata retrieval. It resizes with Cloudflare Images or with a self-hosted [imgproxy](https://imgproxy.net/) (see [Resize backends](#resize-backends)), and reads image sizes with [jSquash](https://github.com/jamsinclair/jSquash).

## Routes

### `GET /?url=<image_url>&width=<width>&height=<height>&format=<format>`

- `url` (required): Absolute URL of the source image.
- `width`, `height` (optional): Desired output dimensions.
  - Supply both to fill that box, cropping around the centre; supply one to scale to it while preserving the source aspect ratio.
  - If neither is provided, the original image is returned unchanged.
- `format` (optional): Desired output format (`jpeg`, `webp` or `avif`; `png` is served as `webp`). If not specified, the backend picks a web format, usually the source format.

Returns: The transformed image. The `Content-Type` mirrors the output.

### `GET /meta/?url=<image_url>`

Returns JSON:

```json
{
  "width": <number>,
  "height": <number>
}
```

### `GET /source?url=<image_url>&sig=<signature>`

Internal: imgproxy fetches originals here. It serves only URLs the Worker signed, as opaque bytes.

## Resize backends

`cloudflare/image-transformer` resizes with Cloudflare Images (`cf.image`) or with imgproxy on the Folo VM, chosen by Worker vars in `cloudflare.config.ts`:

| Var | Committed value | Meaning |
|---|---|---|
| `RESIZE_BACKEND` | `cf-image` | `cf-image` resizes everything with `cf.image`. `imgproxy` resizes `IMGPROXY_PERCENTAGE` percent of sources with imgproxy and the rest with `cf.image`. |
| `IMGPROXY_PERCENTAGE` | `10` | 0 to 100. The share is taken by source URL, so every size of a source uses one backend, and a source stays on imgproxy as the share grows. |
| `IMGPROXY_URL` | `https://img-origin.folo.is` | The imgproxy origin. |
| `IMGPROXY_SOURCE_URL` | `https://img.folo.is/source` | The `/source` route that imgproxy fetches originals from, whatever hostname the request came in on. Must equal imgproxy's `IMGPROXY_ALLOWED_SOURCES`. |

Secrets, set on the Worker and never in this repository:

| Secret | |
|---|---|
| `IMGPROXY_KEY`, `IMGPROXY_SALT` | Hex, equal to imgproxy's. The key also signs the `/source` URLs. |
| `ORIGIN_AUTH_TOKEN` | Sent as `X-Folo-Origin-Auth`; the VM's proxy refuses requests without it. |

Without all three, or with a key or salt that is not hex, every request stays on `cf.image` and the Worker logs that once per isolate.

### The imgproxy path

- The Worker signs an imgproxy URL with `rs:fill:<width>:<height>:1`, which is `fit: cover` with enlarging (`0` for a side not given). Width and height are capped at 2048 in proportion. A requested format becomes the extension; without one, imgproxy picks from its `IMGPROXY_PREFERRED_FORMATS`.
- The source in that URL is `/source?url=<original>&sig=<HMAC>` on `IMGPROXY_SOURCE_URL`. `/source` fetches the original with the Referer table and caches it for an hour. imgproxy needs no custom headers, and originals still come through Cloudflare's network.
- The Worker fetches the result with `cacheEverything`. A 2xx is cached for a year. A 404, 410 or 422 (the source is missing, too large or not an image) is cached for five minutes, so imgproxy does not redo it on every request; not longer, since imgproxy also answers 404 when it cannot reach a source and 422 for a body cut short. Other errors are not cached. The format is part of the URL, so it is part of the cache key.
- **Fallback.** On an error status, a response that is not an image, a network error, or after waiting 5 seconds, the Worker serves the original unresized, like the sizeless pass-through, with `Cache-Control: public, max-age=300`. An original that is not a raster image (SVG, HEIC) goes to `cf.image` instead, as before. After a timeout, the request to imgproxy goes on in the background for up to 25 seconds, so the resized image still reaches the edge cache.
- **Guards.** A source on this Worker's own hostnames or on the imgproxy origin, and any request that `/source` makes (marked with `X-Image-Transformer-Hop`), resizes with `cf.image`, so one imgproxy job cannot start another. The `IMGPROXY_RATE_LIMITER` binding allows each client IP 600 imgproxy resizes a minute per Cloudflare location; beyond that the client gets originals.
- Responses carry `X-Resize-Backend: imgproxy` or `X-Resize-Backend: original`; `cf.image` responses carry no such header.
- Logs:
  - `imgproxy`: one per cache miss, with `cache`, `status` and `elapsedMs`;
  - `imgproxy failed, falling back`: one per fallback, with `reason`, `status` and `host`;
  - `imgproxy answered after the wait`: when a timed-out request finishes in the background.

imgproxy settings the Worker expects:
- `IMGPROXY_KEY` and `IMGPROXY_SALT` equal to the Worker's secrets.
- `IMGPROXY_ALLOWED_SOURCES` equal to `IMGPROXY_SOURCE_URL`.
- `IMGPROXY_PREFERRED_FORMATS=jpeg,webp,gif`. With it, output sizes match `cf.image`'s (median ratio 1.02 on a sample of live requests). With the default `jpeg,png,gif`, opaque PNG sources stay PNG at several times the bytes.
- `IMGPROXY_MAX_RESULT_DIMENSION=12000`, `cf.image`'s own limit. The Worker caps the sides it asks for at 2048, but with one side given imgproxy computes the other from the source's aspect ratio, and only this setting bounds it: a 1000x100 source asked at height 2048 comes out 20480x2048 without it. A lower value squeezes long images: a 1080x10000 source asked at width 600 comes out 221x2048 with 2048, instead of 600x5556.
- A high `IMGPROXY_MAX_ANIMATION_FRAMES` with `IMGPROXY_MAX_ANIMATION_FRAME_RESOLUTION` unset, so `IMGPROXY_MAX_SRC_RESOLUTION` caps the sum of all frames. A frame cap cuts animations short; over the resolution cap imgproxy refuses, and the Worker serves the original.
- `IMGPROXY_TIMEOUT` under the Worker's 25 seconds.

### Switching, canary and rollback

Vars belong to a Worker version, so each change is a new version. `image-transformer` has Custom Domains that `cloudflare.config.ts` does not list, so deploy it with versions and deployments rather than `cf deploy`. Run these in `cloudflare/image-transformer` with the global `cf`:

1. Secrets, once, after a version with this code serves 100% of traffic. `/source` answers only once the live version has `IMGPROXY_KEY`, and preview versions use it too. This creates and deploys one version; each value becomes a secret object, `{"type": "secret_text", "text": …}`:

   ```bash
   jq -s 'add | map_values({type: "secret_text", text: .})' <(op read "op://Folo Server/folo-vm-secrets/imgproxy") <(op read "op://Folo Server/folo-vm-secrets/caddy") | cf workers secrets bulk --worker image-transformer --secrets @/dev/stdin
   ```

   Check with `cf workers secrets list --worker image-transformer`, which shows names only.

2. Change the vars in `cloudflare.config.ts`, for example `RESIZE_BACKEND` to `imgproxy`, then upload and check a preview:

   ```bash
   cf workers versions create --preview-alias <alias> --message "<what changed>"
   ```

   The preview answers at `https://<alias>-image-transformer.rss3.workers.dev`.

3. Deploy the version:

   ```bash
   cf workers deployments create --worker image-transformer --strategy percentage --versions '[{"version_id":"<version id>","percentage":100}]'
   ```

Then raise `IMGPROXY_PERCENTAGE` from 10 to 50 and 100 the same way.

Rollback: deploy the previous version id with the same command; it takes effect at once, without a build. `cf workers deployments list --worker image-transformer` shows the version serving traffic before a change. Alternatively, set `RESIZE_BACKEND` back to `cf-image`.

## Local Development

The Workers live in `cloudflare/image-proxy` and `cloudflare/image-transformer`. Each one is configured in its `cloudflare.config.ts` and uses the [`cf` CLI](https://developers.cloudflare.com/cf/). Run the commands below in a Worker's directory:

```bash
pnpm install
pnpm dev
```

- `pnpm dev` runs `cf dev`, which starts Vite with the Cloudflare Vite plugin.
- The Vite plugin reads `.dev.vars` only for bindings declared with `bindings.secret()`; text vars come from `cloudflare.config.ts`. To try the imgproxy path locally, change the vars and declare the three secrets in an uncommitted edit.

Tests:

```bash
node --test lib/*.test.mjs
```

## Build & Deploy

```bash
pnpm build       # cf build: writes Build Output to .cloudflare/output/v0
pnpm run deploy  # cf deploy: builds and deploys the Worker
```

For `image-transformer`, use the versions and deployments steps under [Switching, canary and rollback](#switching-canary-and-rollback) instead.

## Cloudflare Type Synchronisation

Whenever `cloudflare.config.ts` changes, regenerate the types:

```bash
pnpm cf-typegen
```

This runs `cf workers types`, which writes the `Env` binding types and the Workers runtime types to `.cloudflare/types/index.d.ts`. `pnpm dev` and `pnpm build` refresh the same file.
