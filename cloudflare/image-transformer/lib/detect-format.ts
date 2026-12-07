export type ImageFormat = 'jpeg' | 'png' | 'webp' | 'avif'

/** Raster formats that browsers and the apps show as they are. */
export type RasterFormat = ImageFormat | 'gif' | 'bmp' | 'ico'

export const RASTER_MIME_TYPES: Record<RasterFormat, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
  bmp: 'image/bmp',
  ico: 'image/x-icon'
}

const MIME_TO_FORMAT: Record<string, ImageFormat> = {
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif'
}

const DECODABLE_FORMATS = new Set<RasterFormat>(['jpeg', 'png', 'webp', 'avif'])

// The sizes of the BMP info headers in use, which follow the 14-byte file header
const BMP_INFO_HEADER_SIZES = new Set([12, 40, 52, 56, 64, 108, 124])

/** The longest prefix `sniffImageFormat` reads. */
export const SNIFF_LENGTH = 18

/**
 * Names a raster image by its leading bytes. Anything else returns null, including SVG, which can
 * carry scripts, and HTML error pages served with an image content type.
 */
export const sniffImageFormat = (buffer: Uint8Array): RasterFormat | null => {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpeg'
  }

  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png'
  }

  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 && // R
    buffer[1] === 0x49 && // I
    buffer[2] === 0x46 && // F
    buffer[3] === 0x46 && // F
    buffer[8] === 0x57 && // W
    buffer[9] === 0x45 && // E
    buffer[10] === 0x42 && // B
    buffer[11] === 0x50 // P
  ) {
    return 'webp'
  }

  if (
    buffer.length >= 12 &&
    buffer[4] === 0x66 && // f
    buffer[5] === 0x74 && // t
    buffer[6] === 0x79 && // y
    buffer[7] === 0x70 // p
  ) {
    const majorBrand = String.fromCharCode(buffer[8], buffer[9], buffer[10], buffer[11])
    if (majorBrand === 'avif' || majorBrand === 'avis' || majorBrand === 'av01') {
      return 'avif'
    }
  }

  if (
    buffer.length >= 6 &&
    buffer[0] === 0x47 && // G
    buffer[1] === 0x49 && // I
    buffer[2] === 0x46 && // F
    buffer[3] === 0x38 && // 8
    (buffer[4] === 0x37 || buffer[4] === 0x39) && // 7 or 9
    buffer[5] === 0x61 // a
  ) {
    return 'gif'
  }

  if (
    buffer.length >= 18 &&
    buffer[0] === 0x42 && // B
    buffer[1] === 0x4d && // M
    BMP_INFO_HEADER_SIZES.has(buffer[14] | (buffer[15] << 8) | (buffer[16] << 16) | (buffer[17] << 24))
  ) {
    return 'bmp'
  }

  if (
    buffer.length >= 6 &&
    buffer[0] === 0x00 &&
    buffer[1] === 0x00 &&
    buffer[2] === 0x01 &&
    buffer[3] === 0x00 &&
    (buffer[4] | (buffer[5] << 8)) > 0
  ) {
    return 'ico'
  }

  return null
}

export const detectImageFormat = (buffer: Uint8Array, contentType?: string | null): ImageFormat | null => {
  if (contentType) {
    const normalised = contentType.split(';')[0]?.trim().toLowerCase()
    if (normalised && normalised in MIME_TO_FORMAT) {
      return MIME_TO_FORMAT[normalised]
    }
  }

  const format = sniffImageFormat(buffer)
  return format && DECODABLE_FORMATS.has(format) ? (format as ImageFormat) : null
}
