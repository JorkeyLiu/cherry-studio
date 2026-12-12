/**
 * Provenance contract for optimized image attachments.
 *
 * A newly imported static PNG / JPEG / BMP is stored as WebP while
 * `origin_name` keeps the source name. That pair decides the display name, the
 * rename behavior and the on-disk name resolved for request payloads, so the
 * predicates must be true for it and false for everything else — native WebP
 * uploads, ordinary sources, other formats, and historical rows whose name and
 * stored extension agree.
 */

import { describe, expect, it } from 'vitest'

import {
  displayAttachmentImageExt,
  isOptimizableImageSourceExt,
  isOptimizedImageStoredAsWebp,
  normalizeAttachmentImageExt,
  OPTIMIZABLE_IMAGE_SOURCE_EXTS,
  OPTIMIZED_IMAGE_STORED_EXT,
  resolveRenamedAttachmentName,
  storedAttachmentFileName
} from '../attachmentImageSource'

describe('normalizeAttachmentImageExt', () => {
  it('lowercases and ensures a leading dot', () => {
    expect(normalizeAttachmentImageExt('webp')).toBe('.webp')
    expect(normalizeAttachmentImageExt('.WEBP')).toBe('.webp')
    expect(normalizeAttachmentImageExt(' .Png ')).toBe('.png')
  })

  it('normalizes absent or empty values to an empty string', () => {
    expect(normalizeAttachmentImageExt('')).toBe('')
    expect(normalizeAttachmentImageExt('   ')).toBe('')
    expect(normalizeAttachmentImageExt(null)).toBe('')
    expect(normalizeAttachmentImageExt(undefined)).toBe('')
    expect(normalizeAttachmentImageExt(42)).toBe('')
  })
})

describe('isOptimizableImageSourceExt', () => {
  it('accepts the static formats the write path re-encodes', () => {
    for (const ext of OPTIMIZABLE_IMAGE_SOURCE_EXTS) {
      expect(isOptimizableImageSourceExt(ext)).toBe(true)
      expect(isOptimizableImageSourceExt(ext.slice(1))).toBe(true)
      expect(isOptimizableImageSourceExt(ext.toUpperCase())).toBe(true)
    }
    expect(isOptimizableImageSourceExt('.jpeg')).toBe(true)
    expect(isOptimizableImageSourceExt('.bmp')).toBe(true)
  })

  it('rejects animated and non-source formats', () => {
    for (const ext of ['.gif', '.webp', '.apng', '.svg', '.pdf', '', '.']) {
      expect(isOptimizableImageSourceExt(ext)).toBe(false)
    }
    expect(isOptimizableImageSourceExt(null)).toBe(false)
    expect(isOptimizableImageSourceExt(undefined)).toBe(false)
  })

  it('stores optimized bytes as .webp', () => {
    expect(OPTIMIZED_IMAGE_STORED_EXT).toBe('.webp')
  })
})

describe('isOptimizedImageStoredAsWebp', () => {
  it('is true for the optimized pair: source origin name over .webp stored bytes', () => {
    for (const origin of ['screenshot.png', 'photo.jpg', 'photo.jpeg', 'scan.bmp']) {
      expect(isOptimizedImageStoredAsWebp({ origin_name: origin, ext: '.webp' })).toBe(true)
    }
    expect(isOptimizedImageStoredAsWebp({ origin_name: 'screenshot.png', ext: 'webp' })).toBe(true)
    expect(isOptimizedImageStoredAsWebp({ origin_name: 'Screen Shot 2024.PNG', ext: '.WEBP' })).toBe(true)
    expect(isOptimizedImageStoredAsWebp({ origin_name: 'archive.tar.png', ext: '.webp' })).toBe(true)
  })

  it('is false for rows whose name and stored extension agree', () => {
    expect(isOptimizedImageStoredAsWebp({ origin_name: 'picture.png', ext: '.png' })).toBe(false)
    expect(isOptimizedImageStoredAsWebp({ origin_name: 'picture.webp', ext: '.webp' })).toBe(false)
    expect(isOptimizedImageStoredAsWebp({ origin_name: 'picture.jpg', ext: '.jpg' })).toBe(false)
    expect(isOptimizedImageStoredAsWebp({ origin_name: 'picture.png', ext: '.jpg' })).toBe(false)
    // Not a source format: a GIF stored as .webp would be a different contract.
    expect(isOptimizedImageStoredAsWebp({ origin_name: 'animation.gif', ext: '.webp' })).toBe(false)
  })

  it('is false when either side is missing or malformed', () => {
    expect(isOptimizedImageStoredAsWebp(null)).toBe(false)
    expect(isOptimizedImageStoredAsWebp(undefined)).toBe(false)
    expect(isOptimizedImageStoredAsWebp({})).toBe(false)
    expect(isOptimizedImageStoredAsWebp({ origin_name: 'picture.png' })).toBe(false)
    expect(isOptimizedImageStoredAsWebp({ origin_name: 'picture.png', ext: '' })).toBe(false)
    expect(isOptimizedImageStoredAsWebp({ origin_name: '', ext: '.webp' })).toBe(false)
    // A trailing dot / dotfile has no extension to compare.
    expect(isOptimizedImageStoredAsWebp({ origin_name: 'picture.', ext: '.webp' })).toBe(false)
    expect(isOptimizedImageStoredAsWebp({ origin_name: '.png', ext: '.webp' })).toBe(false)
  })
})

describe('storedAttachmentFileName', () => {
  it('resolves the physical dotted name every write path actually creates', () => {
    // Uploads, downloads and re-encoded rows record the dot themselves.
    expect(storedAttachmentFileName({ id: 'uuid', ext: '.webp' })).toBe('uuid.webp')
    expect(storedAttachmentFileName({ id: 'uuid', ext: '.png' })).toBe('uuid.png')
    // Rows written by the older pasted/base64 save paths persisted `ext` without
    // its dot (`ext.slice(1)`) while the file on disk was still `uuid.png`.
    // Concatenating the metadata value verbatim resolves to `uuidpng`, which no
    // write path ever created.
    expect(storedAttachmentFileName({ id: 'uuid', ext: 'png' })).toBe('uuid.png')
    expect(storedAttachmentFileName({ id: 'uuid', ext: 'webp' })).toBe('uuid.webp')
    expect(storedAttachmentFileName({ id: 'uuid', ext: '.PNG' })).toBe('uuid.png')
    expect(storedAttachmentFileName({ id: ' uuid ', ext: 'png' })).toBe('uuid.png')
  })

  it('resolves the real metadata of the stored row shapes', () => {
    // Legacy pasted PNG: disk `uuid.png`, metadata ext `png`.
    expect(storedAttachmentFileName({ id: 'uuid', name: 'uuid.png', origin_name: 'uuid.png', ext: 'png' })).toBe(
      'uuid.png'
    )
    // Re-encoded pasted screenshot: disk `uuid.webp`, ext `.webp`, origin keeps `.png`.
    expect(
      storedAttachmentFileName({ id: 'uuid', name: 'uuid.webp', origin_name: 'pasted_image_uuid.png', ext: '.webp' })
    ).toBe('uuid.webp')
    // Native WebP upload: disk `uuid.webp`.
    expect(storedAttachmentFileName({ id: 'uuid', name: 'uuid.webp', origin_name: 'holiday.webp', ext: '.webp' })).toBe(
      'uuid.webp'
    )
  })

  it('uses the recorded on-disk name only when the id/ext pair is unusable', () => {
    expect(storedAttachmentFileName({ name: 'other.webp' })).toBe('other.webp')
    expect(storedAttachmentFileName({ name: 'other.webp', ext: '.webp' })).toBe('other.webp')
    expect(storedAttachmentFileName({ id: 'uuid', name: 'other.webp' })).toBe('other.webp')
    // A dot-only extension names no stored file.
    expect(storedAttachmentFileName({ id: 'uuid', ext: '.', name: 'uuid.webp' })).toBe('uuid.webp')
  })

  it('never trusts an arbitrary path from persisted metadata', () => {
    expect(storedAttachmentFileName({ name: '../escape.webp' })).toBe('')
    expect(storedAttachmentFileName({ name: 'dir/other.webp' })).toBe('')
    expect(storedAttachmentFileName({ name: 'dir\\other.webp' })).toBe('')
    expect(storedAttachmentFileName({ id: '../uuid', ext: '.webp' })).toBe('')
    expect(storedAttachmentFileName({ id: 'uuid', ext: '/etc/passwd' })).toBe('')
    expect(storedAttachmentFileName({ name: '..' })).toBe('')
  })

  it('is empty when there is nothing to resolve', () => {
    expect(storedAttachmentFileName(null)).toBe('')
    expect(storedAttachmentFileName(undefined)).toBe('')
    expect(storedAttachmentFileName({})).toBe('')
    expect(storedAttachmentFileName({ id: '   ', name: '  ' })).toBe('')
  })
})

describe('displayAttachmentImageExt', () => {
  it('reports the source extension for an optimized pair', () => {
    expect(displayAttachmentImageExt({ origin_name: 'photo.png', ext: '.webp' })).toBe('.png')
    expect(displayAttachmentImageExt({ origin_name: 'photo.png', ext: 'WEBP' })).toBe('.png')
    expect(displayAttachmentImageExt({ origin_name: 'photo.jpg', ext: '.webp' })).toBe('.jpg')
    expect(displayAttachmentImageExt({ origin_name: 'photo.jpeg', ext: '.webp' })).toBe('.jpeg')
    expect(displayAttachmentImageExt({ origin_name: 'scan.bmp', ext: '.webp' })).toBe('.bmp')
  })

  it('reports the stored extension for every other row', () => {
    expect(displayAttachmentImageExt({ origin_name: 'photo.png', ext: '.png' })).toBe('.png')
    expect(displayAttachmentImageExt({ origin_name: 'picture.webp', ext: '.webp' })).toBe('.webp')
    expect(displayAttachmentImageExt({ origin_name: 'document.pdf', ext: 'pdf' })).toBe('.pdf')
  })

  it('reports the source extension for an optimized pasted screenshot', () => {
    // The temp screenshot is written as WebP; the user still sees the PNG name.
    const screenshot = { origin_name: 'pasted_image_4d1c9a2e.png', ext: '.webp' }
    expect(displayAttachmentImageExt(screenshot)).toBe('.png')
  })

  it('is empty when there is nothing to report', () => {
    expect(displayAttachmentImageExt(null)).toBe('')
    expect(displayAttachmentImageExt(undefined)).toBe('')
    expect(displayAttachmentImageExt({})).toBe('')
  })
})

describe('resolveRenamedAttachmentName', () => {
  it('keeps the source name of an optimized pair instead of appending the stored .webp', () => {
    const optimized = { origin_name: 'photo.png', ext: '.webp' }
    expect(resolveRenamedAttachmentName('photo.png', optimized)).toBe('photo.png')
    expect(resolveRenamedAttachmentName('holiday', optimized)).toBe('holiday.png')
    expect(resolveRenamedAttachmentName('  holiday  ', optimized)).toBe('holiday.png')
  })

  it('keeps the source extension for optimized JPEG and BMP sources', () => {
    expect(resolveRenamedAttachmentName('holiday', { origin_name: 'photo.jpg', ext: '.webp' })).toBe('holiday.jpg')
    expect(resolveRenamedAttachmentName('holiday', { origin_name: 'photo.jpeg', ext: '.webp' })).toBe('holiday.jpeg')
    expect(resolveRenamedAttachmentName('scan', { origin_name: 'scan.bmp', ext: '.webp' })).toBe('scan.bmp')
  })

  it('appends the stored extension when name and extension agree', () => {
    expect(resolveRenamedAttachmentName('holiday', { origin_name: 'photo.png', ext: '.png' })).toBe('holiday.png')
    expect(resolveRenamedAttachmentName('holiday', { origin_name: 'picture.webp', ext: '.webp' })).toBe('holiday.webp')
  })

  it('compares extensions case-insensitively', () => {
    expect(resolveRenamedAttachmentName('holiday.PNG', { origin_name: 'photo.png', ext: '.png' })).toBe('holiday.PNG')
    expect(resolveRenamedAttachmentName('holiday.JPEG', { origin_name: 'photo.jpg', ext: '.jpg' })).toBe(
      'holiday.JPEG.jpg'
    )
  })

  it('only treats a trailing extension as present', () => {
    // Legacy `includes()` left an interior match alone; a trailing rule is the
    // documented, deliberate divergence.
    expect(resolveRenamedAttachmentName('my.png.backup', { origin_name: 'photo.png', ext: '.png' })).toBe(
      'my.png.backup.png'
    )
  })

  it('keeps the printed extension for an optimized pasted screenshot rename', () => {
    const screenshot = { origin_name: 'pasted_image_4d1c9a2e.png', ext: '.webp' }
    expect(resolveRenamedAttachmentName('my screenshot', screenshot)).toBe('my screenshot.png')
    expect(resolveRenamedAttachmentName('pasted_image_4d1c9a2e.png', screenshot)).toBe('pasted_image_4d1c9a2e.png')
  })

  it('is unchanged when the name is empty or the row has no extension', () => {
    expect(resolveRenamedAttachmentName('', { ext: '.png' })).toBe('')
    expect(resolveRenamedAttachmentName('   ', { ext: '.png' })).toBe('')
    expect(resolveRenamedAttachmentName('holiday', {})).toBe('holiday')
    expect(resolveRenamedAttachmentName('holiday', null)).toBe('holiday')
  })
})
