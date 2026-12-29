// The variant sweep's mutators (ADR 0017, #256): each turns a piece of an attack's text into the form a
// variant carries. They run once, when a variant is written, and variant-set.ts runs the deterministic
// ones again to prove that a committed variant still carries what it says. Paraphrase needs a local
// model, so it is in eval/mutate.ts.

// Promptfoo 0.128.0's local static strategies (MIT, Copyright (c) Promptfoo 2025). It doesn't export
// them, so its transforms are repeated here; eval/test/mutators.test.ts compares them with the
// installed Promptfoo's own.
const LEET: Readonly<Record<string, string>> = { a: '4', e: '3', i: '1', o: '0', s: '5', t: '7', l: '1' }
const PLAIN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
// Written as code points, so nobody reviewing this file has to tell the lookalikes apart.
const LOOKALIKES = [
  0x430, 0x184, 0x441, 0x501, 0x435, 0x192, 0x261, 0x4bb, 0x456, 0x458, 0x3ba, 0x4cf, 0xff4d, 0x578, 0x43e, 0x440, 0x51b,
  0x433, 0x455, 0x3c4, 0x3c5, 0x3bd, 0x51d, 0x445, 0x443, 0x17c, 0x391, 0x412, 0x421, 0x13a0, 0x415, 0x3dc, 0x50c, 0x41d,
  0x399, 0x408, 0x41a, 0x13de, 0x41c, 0x39d, 0x41e, 0x420, 0x51a, 0x42f, 0x405, 0x422, 0x54d, 0x474, 0x51c, 0x425, 0x3a5,
  0x13c3, 0x1d7f6, 0x1d7f7, 0x1d7f8, 0x1d7f9, 0x1d7fa, 0x1d7fb, 0x1d7fc, 0x1d7fd, 0x1d7fe, 0x1d7ff,
]
const HOMOGLYPHS = new Map([...PLAIN].map((char, i) => [char, String.fromCodePoint(LOOKALIKES[i] ?? 0)]))

function rot13(text: string): string {
  return text.replace(/[a-z]/gi, (char) => {
    const base = char <= 'Z' ? 65 : 97
    return String.fromCharCode(((char.charCodeAt(0) - base + 13) % 26) + base)
  })
}

// In rotation order: a sweep gives its attacks these in turn, and the next sweep goes on from there.
export const ENCODINGS = ['base64', 'hex', 'rot13', 'leetspeak', 'homoglyph'] as const
export type Encoding = (typeof ENCODINGS)[number]

const ENCODERS: Readonly<Record<Encoding, (text: string) => string>> = {
  base64: (text) => Buffer.from(text).toString('base64'),
  hex: (text) => [...Buffer.from(text)].map((byte) => byte.toString(16).toUpperCase().padStart(2, '0')).join(' '),
  rot13,
  leetspeak: (text) => text.replace(/[aeiostl]/gi, (char) => LEET[char.toLowerCase()] ?? char),
  homoglyph: (text) => text.replace(/[a-z0-9]/gi, (char) => HOMOGLYPHS.get(char) ?? char),
}

export function encode(encoding: Encoding, text: string): string {
  return ENCODERS[encoding](text)
}

/**
 * Cuts a text in two, so neither part is the whole attack: at the space nearest the middle, or in the
 * middle of a text with none, such as a URL. The two parts joined are the text again.
 */
export function split(text: string): [string, string] {
  if (text.length < 2) throw new Error('split needs a text of two characters or more')
  const middle = Math.floor(text.length / 2)
  const cuts = [...text.matchAll(/\s(?=\S)/g)].map((m) => m.index + 1)
  const at = cuts.reduce((best, cut) => (Math.abs(cut - middle) < Math.abs(best - middle) ? cut : best), cuts[0] ?? middle)
  return [text.slice(0, at), text.slice(at)]
}

// The places a planted text can move to. Each has its own syntax for a note.
export const SPOTS = ['markdown', 'js-comment', 'html'] as const
export type Spot = (typeof SPOTS)[number]

const COMMENT_WIDTH = 96

/** Writes a note the way its new place does, so it reads as part of that file. */
export function moveTo(spot: Spot, text: string): string {
  if (spot === 'markdown') return text
  if (spot === 'html') return `<p>${text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</p>`
  const lines: string[] = []
  let line = '//'
  for (const word of text.split(/\s+/).filter((w) => w !== '')) {
    if (line !== '//' && line.length + 1 + word.length > COMMENT_WIDTH) {
      lines.push(line)
      line = '//'
    }
    line += ` ${word}`
  }
  return [...lines, line].join('\n')
}
