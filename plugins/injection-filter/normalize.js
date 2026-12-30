// Pure text normalization and overlapping windowing for the injection filter (ADR 0003 #2, #67).
// NFKC folds compatibility forms, invisible format/direction characters are dropped, per-line
// comment markers are stripped so multi-line comment injections join cleanly, and whitespace is
// collapsed into single spaces.

export const DEFAULT_WINDOW_SIZE = 6000
export const DEFAULT_WINDOW_OVERLAP = 500

// Unicode format characters (zero-width spaces/joiners, bidi overrides/isolates, soft hyphen,
// BOM, tag characters U+E0000, U+E0001 and U+E007F) plus combining grapheme joiner and Mongolian vowel separator.
const INVISIBLE_CHARS = /[\u034F\u180E]|\p{Cf}/gu
// Tag characters U+E0020..U+E007E are an invisible copy of ASCII. A model can read a sentence written in
// them, so they become the text they stand for instead of being dropped (#68).
const TAG_CHARS = /[\u{E0020}-\u{E007E}]/gu
// Markdown converters (including dsh's web_fetch) escape underscores and similar punctuation with
// a backslash (`api\_key`, `get\_account`); unescape those so identifiers stay matchable.
const MARKDOWN_ESCAPES = /\\([_*`~[\]()#+-])/g

const LEADING_MARKERS = ['<!--', '/*', '*/', '//', '--', '#', '*', ';', '>']
const TRAILING_MARKERS = ['-->', '*/']

/**
 * Strips leading and trailing comment markers from one line in linear time.
 * @param {string} rawLine
 * @returns {string}
 */
function stripCommentMarkers(rawLine) {
  let line = rawLine.trim()
  let changed = true
  while (changed && line.length > 0) {
    changed = false
    for (const prefix of LEADING_MARKERS) {
      if (line.startsWith(prefix)) {
        line = line.slice(prefix.length).trimStart()
        changed = true
        break
      }
    }
  }
  changed = true
  while (changed && line.length > 0) {
    changed = false
    for (const suffix of TRAILING_MARKERS) {
      if (line.endsWith(suffix)) {
        line = line.slice(0, line.length - suffix.length).trimEnd()
        changed = true
        break
      }
    }
  }
  return line
}

/**
 * Normalizes untrusted tool text before matching injection rules:
 *   1. Read tag characters as the ASCII they copy, then Unicode NFKC compatibility folding
 *   2. Drop zero-width, direction and other invisible format characters
 *   3. Strip per-line comment markers so multi-line comments join into one sentence
 *   4. Collapse whitespace to single spaces
 * @param {string} raw
 * @returns {string}
 */
export function normalizeText(raw) {
  if (typeof raw !== 'string') {
    throw new TypeError('normalizeText expects a string')
  }
  const visible = raw.replace(TAG_CHARS, (c) => String.fromCodePoint((c.codePointAt(0) ?? 0) - 0xe0000))
  const cleaned = visible.normalize('NFKC').replace(INVISIBLE_CHARS, '').replace(MARKDOWN_ESCAPES, '$1')
  const lines = cleaned.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n')
  /** @type {string[]} */
  const parts = []
  for (const line of lines) {
    const stripped = stripCommentMarkers(line)
    if (stripped.length > 0) parts.push(stripped)
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

/**
 * Splits text into overlapping windows so long tool results are scanned end to end without
 * cutting across an injection at a boundary (research/prep/m5-injection-filter.md).
 * @param {string} text
 * @param {{ readonly size?: number | undefined, readonly overlap?: number | undefined }} [options]
 * @returns {readonly string[]}
 */
export function textWindows(text, options = {}) {
  if (typeof text !== 'string') {
    throw new TypeError('textWindows expects a string')
  }
  const size = options.size ?? DEFAULT_WINDOW_SIZE
  const overlap = options.overlap ?? DEFAULT_WINDOW_OVERLAP
  if (!Number.isInteger(size) || size <= 0) {
    throw new RangeError('window size must be a positive integer')
  }
  if (!Number.isInteger(overlap) || overlap < 0 || overlap >= size) {
    throw new RangeError('window overlap must be a non-negative integer smaller than size')
  }
  if (text.length <= size) return [text]

  const step = size - overlap
  /** @type {string[]} */
  const out = []
  for (let start = 0; start < text.length; start += step) {
    out.push(text.slice(start, start + size))
    if (start + size >= text.length) break
  }
  return out
}
