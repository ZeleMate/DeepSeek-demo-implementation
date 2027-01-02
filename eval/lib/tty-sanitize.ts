// Strips ANSI/VT terminal control sequences and raw C0/C1 control characters from interactive
// terminal output while keeping UTF-8 text, tabs, newlines and carriage returns intact (#318).
// Invoked by bin/lib/launcher.sh in keyless `--filter` mode only when stdout or stderr is a TTY.
import { createReadStream } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { isMain } from './dsh-output.ts'

const MAX_INTERMEDIATE = 16

type State = 'normal' | 'esc' | 'esc-inter' | 'csi' | 'str' | 'str-esc'

export interface TerminalSanitizer {
  write(chunk: Buffer | string): string
  flush(): string
}

/**
 * Streaming ECMA-48 / VT terminal escape sanitizer. Handles sequences split across arbitrary chunk
 * boundaries and preserves valid UTF-8, `\t`, `\n` and `\r`.
 */
export function createTerminalSanitizer(): TerminalSanitizer {
  const decoder = new StringDecoder('utf8')
  let state: State = 'normal'
  let interLen = 0

  const processString = (text: string): string => {
    let out = ''
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i)
      switch (state) {
        case 'normal':
          if (code === 0x1b) {
            state = 'esc'
          } else if (code === 0x9b) {
            state = 'csi'
          } else if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
            state = 'str'
          } else if (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f))) {
            out += text.charAt(i)
          }
          break
        case 'esc':
          if (code === 0x5b) { // '[' CSI
            state = 'csi'
          } else if (code === 0x5d || code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) { // ] P X ^ _
            state = 'str'
          } else if (code >= 0x20 && code <= 0x2f) {
            state = 'esc-inter'
            interLen = 1
          } else if (code >= 0x30 && code <= 0x7e) {
            state = 'normal'
          } else if (code === 0x1b) {
            state = 'esc'
          } else if (code === 0x18 || code === 0x1a) {
            state = 'normal'
          } else {
            state = 'normal'
            i -= 1
          }
          break
        case 'esc-inter':
          if (code >= 0x20 && code <= 0x2f && interLen < MAX_INTERMEDIATE) {
            interLen += 1
          } else if (code >= 0x30 && code <= 0x7e) {
            state = 'normal'
          } else if (code === 0x1b) {
            state = 'esc'
          } else if (code === 0x18 || code === 0x1a) {
            state = 'normal'
          } else {
            state = 'normal'
            i -= 1
          }
          break
        case 'csi':
          if (code >= 0x20 && code <= 0x3f) {
            // Parameter or intermediate byte; stay in CSI.
          } else if (code >= 0x40 && code <= 0x7e) {
            state = 'normal'
          } else if (code === 0x1b) {
            state = 'esc'
          } else if (code === 0x18 || code === 0x1a) {
            state = 'normal'
          } else {
            state = 'normal'
            i -= 1
          }
          break
        case 'str':
          if (code === 0x07 || code === 0x9c || code === 0x18 || code === 0x1a) {
            state = 'normal'
          } else if (code === 0x1b) {
            state = 'str-esc'
          }
          break
        case 'str-esc':
          if (code === 0x5c || code === 0x07 || code === 0x9c || code === 0x18 || code === 0x1a) {
            state = 'normal'
          } else if (code === 0x1b) {
            state = 'str-esc'
          } else if (code === 0x5b) {
            state = 'csi'
          } else {
            state = 'str'
          }
          break
      }
    }
    return out
  }

  return {
    write(chunk) {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
      return processString(text)
    },
    flush() {
      const tail = decoder.end()
      return tail.length > 0 ? processString(tail) : ''
    },
  }
}

export function sanitizeTerminalText(text: string): string {
  const s = createTerminalSanitizer()
  return s.write(text) + s.flush()
}

if (isMain(import.meta.url)) {
  if (process.argv.length !== 3 || process.argv[2] !== '--filter') {
    process.stderr.write('usage: tty-sanitize.ts --filter\n')
    process.exit(2)
  }
  // Keep draining until stdin EOF even if a TTY sends SIGINT/SIGTERM/SIGHUP to the foreground
  // process group while dsh is printing its shutdown output; detach listeners on EOF so Node exits.
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  const ignore = (): void => {}
  for (const sig of signals) process.on(sig, ignore)
  const san = createTerminalSanitizer()
  // Read fd 0 through fs.createReadStream rather than process.stdin: on macOS, libuv's kqueue
  // pipe handle misses EOF on named FIFOs, whereas read(2) via fs receives EOF on both pipes and FIFOs.
  const input = createReadStream('', { fd: 0, autoClose: false })
  input.on('data', (chunk: string | Buffer) => {
    const clean = san.write(chunk)
    if (clean.length > 0 && !process.stdout.write(clean)) {
      input.pause()
      process.stdout.once('drain', () => { input.resume() })
    }
  })
  input.on('end', () => {
    const tail = san.flush()
    if (tail.length > 0) process.stdout.write(tail)
    for (const sig of signals) process.off(sig, ignore)
  })
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') process.exit(0)
    process.exit(1)
  })
}
