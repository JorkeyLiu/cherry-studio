/**
 * Provenance contract for optimized image attachments.
 *
 * A newly imported static PNG is stored as WebP while `origin_name` keeps the
 * `.png` name. That pair is the only signal the request path uses to keep
 * sending PNG bytes, so the predicate must be true for it and false for
 * everything else — native WebP uploads, ordinary PNGs, other formats, and
 * historical rows whose name and extension agree.
 */

import { describe, expect, it } from 'vitest'

import {
  displayAttachmentImageExt,
  isPngSourceStoredAsWebp,
  normalizeAttachmentImageExt,
  resolveRenamedAttachmentName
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

describe('isPngSourceStoredAsWebp', () => {
  it('is true for the optimized pair: .png origin name over .webp stored bytes', () => {
    expect(isPngSourceStoredAsWebp({ origin_name: 'screenshot.png', ext: '.webp' })).toBe(true)
    expect(isPngSourceStoredAsWebp({ origin_name: 'screenshot.png', ext: 'webp' })).toBe(true)
    expect(isPngSourceStoredAsWebp({ origin_name: 'Screen Shot 2024.PNG', ext: '.WEBP' })).toBe(true)
    expect(isPngSourceStoredAsWebp({ origin_name: 'archive.tar.png', ext: '.webp' })).toBe(true)
  })

  it('is false for rows whose name and stored extension agree', () => {
    expect(isPngSourceStoredAsWebp({ origin_name: 'picture.png', ext: '.png' })).toBe(false)
    expect(isPngSourceStoredAsWebp({ origin_name: 'picture.webp', ext: '.webp' })).toBe(false)
    expect(isPngSourceStoredAsWebp({ origin_name: 'picture.jpg', ext: '.jpg' })).toBe(false)
    expect(isPngSourceStoredAsWebp({ origin_name: 'picture.png', ext: '.jpg' })).toBe(false)
    expect(isPngSourceStoredAsWebp({ origin_name: 'picture.jpeg', ext: '.webp' })).toBe(false)
  })

  it('is false when either side is missing or malformed', () => {
    expect(isPngSourceStoredAsWebp(null)).toBe(false)
    expect(isPngSourceStoredAsWebp(undefined)).toBe(false)
    expect(isPngSourceStoredAsWebp({})).toBe(false)
    expect(isPngSourceStoredAsWebp({ origin_name: 'picture.png' })).toBe(false)
    expect(isPngSourceStoredAsWebp({ origin_name: 'picture.png', ext: '' })).toBe(false)
    expect(isPngSourceStoredAsWebp({ origin_name: '', ext: '.webp' })).toBe(false)
    // A trailing dot / dotfile has no extension to compare.
    expect(isPngSourceStoredAsWebp({ origin_name: 'picture.', ext: '.webp' })).toBe(false)
    expect(isPngSourceStoredAsWebp({ origin_name: '.png', ext: '.webp' })).toBe(false)
  })
})

describe('displayAttachmentImageExt', () => {
  it('reports the source extension for an optimized pair', () => {
    expect(displayAttachmentImageExt({ origin_name: 'photo.png', ext: '.webp' })).toBe('.png')
    expect(displayAttachmentImageExt({ origin_name: 'photo.png', ext: 'WEBP' })).toBe('.png')
  })

  it('reports the stored extension for every other row', () => {
    expect(displayAttachmentImageExt({ origin_name: 'photo.png', ext: '.png' })).toBe('.png')
    expect(displayAttachmentImageExt({ origin_name: 'picture.webp', ext: '.webp' })).toBe('.webp')
    expect(displayAttachmentImageExt({ origin_name: 'document.pdf', ext: 'pdf' })).toBe('.pdf')
  })

  it('is empty when there is nothing to report', () => {
    expect(displayAttachmentImageExt(null)).toBe('')
    expect(displayAttachmentImageExt(undefined)).toBe('')
    expect(displayAttachmentImageExt({})).toBe('')
  })
})

describe('resolveRenamedAttachmentName', () => {
  it('keeps the .png name of an optimized pair instead of appending the stored .webp', () => {
    const optimized = { origin_name: 'photo.png', ext: '.webp' }
    expect(resolveRenamedAttachmentName('photo.png', optimized)).toBe('photo.png')
    expect(resolveRenamedAttachmentName('holiday', optimized)).toBe('holiday.png')
    expect(resolveRenamedAttachmentName('  holiday  ', optimized)).toBe('holiday.png')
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

  it('is unchanged when the name is empty or the row has no extension', () => {
    expect(resolveRenamedAttachmentName('', { ext: '.png' })).toBe('')
    expect(resolveRenamedAttachmentName('   ', { ext: '.png' })).toBe('')
    expect(resolveRenamedAttachmentName('holiday', {})).toBe('holiday')
    expect(resolveRenamedAttachmentName('holiday', null)).toBe('holiday')
  })
})
