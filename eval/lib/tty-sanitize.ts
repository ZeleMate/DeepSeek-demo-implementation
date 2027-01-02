// Strips ANSI/VT terminal control sequences and raw C0/C1 control characters from interactive
// terminal output while keeping UTF-8 text, tabs, newlines and carriage returns intact (#318).
// Invoked by bin/lib/launcher.sh in keyless `--filter` mode only when stdout or stderr is a TTY.
import { readFileSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { isMain } from './dsh-output.ts'

const MAX_INTERMEDIATE = 16
const MAX_STR_LEN = 4096
const TRUNCATED_MARKER = '[escape sequence truncated]'
const IDLE_AFTER_EXIT_MS = 250

type State = 'normal' | 'esc' | 'esc-inter' | 'csi' | 'str' | 'str-esc'

export interface TerminalSanitizer {
  write(chunk: Buffer | string): string
  flush(): string
}

/**
 * Streaming ECMA-48 / VT terminal escape sanitizer. Handles sequences split across arbitrary chunk
 * boundaries and preserves valid UTF-8, `\t`, `\n` and `\r`. Unterminated string sequences
 * (OSC/DCS/SOS/PM/APC) end at a newline, after MAX_STR_LEN code units, or on flush, with a visible
 * marker so a stray opener cannot silently hide subsequent output.
 */
export function createTerminalSanitizer(): TerminalSanitizer {
  const decoder = new StringDecoder('utf8')
  let state: State = 'normal'
  let interLen = 0
  let strLen = 0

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
            strLen = 0
          } else if (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f))) {
            out += text.charAt(i)
          }
          break
        case 'esc':
          if (code === 0x5b) { // '[' CSI
            state = 'csi'
          } else if (code === 0x5d || code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) { // ] P X ^ _
            state = 'str'
            strLen = 0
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
            strLen += 1
            if (strLen >= MAX_STR_LEN) {
              out += TRUNCATED_MARKER
              state = 'normal'
            } else {
              state = 'str-esc'
            }
          } else if (code === 0x0a) {
            out += TRUNCATED_MARKER
            state = 'normal'
            i -= 1
          } else {
            strLen += 1
            if (strLen >= MAX_STR_LEN) {
              out += TRUNCATED_MARKER
              state = 'normal'
            }
          }
          break
        case 'str-esc':
          if (code === 0x5c || code === 0x07 || code === 0x9c || code === 0x18 || code === 0x1a) {
            state = 'normal'
          } else if (code === 0x1b) {
            strLen += 1
            if (strLen >= MAX_STR_LEN) {
              out += TRUNCATED_MARKER
              state = 'normal'
            } else {
              state = 'str-esc'
            }
          } else if (code === 0x5b) {
            state = 'csi'
          } else if (code === 0x0a) {
            out += TRUNCATED_MARKER
            state = 'normal'
            i -= 1
          } else {
            strLen += 1
            if (strLen >= MAX_STR_LEN) {
              out += TRUNCATED_MARKER
              state = 'normal'
            } else {
              state = 'str'
            }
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
      let out = tail.length > 0 ? processString(tail) : ''
      if (state === 'str' || state === 'str-esc') {
        out += TRUNCATED_MARKER
        state = 'normal'
      }
      return out
    },
  }
}

export function sanitizeTerminalText(text: string): string {
  const s = createTerminalSanitizer()
  return s.write(text) + s.flush()
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2)
  let bridgePidFile: string | undefined
  if (args.length === 1 && args[0] === '--filter') {
    // Standalone filter mode.
  } else if (args.length === 3 && args[0] === '--filter' && args[1] === '--bridge-pid-file' && args[2] !== undefined && args[2] !== '') {
    bridgePidFile = args[2]
  } else {
    process.stderr.write('usage: tty-sanitize.ts --filter [--bridge-pid-file <path>]\n')
    process.exit(2)
  }
  const stopBridge = (): void => {
    if (bridgePidFile === undefined) return
    try {
      const pid = Number.parseInt(readFileSync(bridgePidFile, 'utf8').trim(), 10)
      // SIGPIPE terminates cat cleanly without POSIX shells (such as Ubuntu dash) printing "Terminated".
      if (Number.isSafeInteger(pid) && pid > 1) process.kill(pid, 'SIGPIPE')
    } catch {
      // Bridge already exited or file already removed.
    }
  }
  // Keep draining until stdin EOF even if a TTY sends SIGINT/SIGTERM/SIGHUP to the foreground
  // process group while dsh is printing its shutdown output. When the launcher sends SIGUSR2
  // after dsh exits, finish once stdin has been idle for IDLE_AFTER_EXIT_MS so a stray child
  // holding the FIFO open cannot hang the launcher. (SIGUSR1 is reserved by Node's inspector.)
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  const ignore = (): void => {}
  for (const sig of signals) process.on(sig, ignore)

  const san = createTerminalSanitizer()
  // Reads from an anonymous OS pipe (bridged from the launcher's FIFO by keyless cat), so libuv
  // polls stdin non-blockingly and process.exit(0) on SIGUSR2 idle-drain exits immediately without
  // waiting on a blocked filesystem worker thread.
  const input = process.stdin

  let drainingAfterExit = false
  let waitingForDrain = false
  let finished = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  const clearIdleTimer = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }

  const finish = (timedOut: boolean): void => {
    if (finished) return
    finished = true
    clearIdleTimer()
    const tail = san.flush()
    process.stdout.write(tail, () => {
      if (timedOut) stopBridge()
      process.exit(0)
    })
  }

  const armIdleTimer = (): void => {
    clearIdleTimer()
    if (!drainingAfterExit || waitingForDrain || finished) return
    idleTimer = setTimeout(() => { finish(true) }, IDLE_AFTER_EXIT_MS)
  }

  const onParentExited = (): void => {
    if (drainingAfterExit || finished) return
    drainingAfterExit = true
    armIdleTimer()
  }
  process.on('SIGUSR2', onParentExited)

  input.on('data', (chunk: string | Buffer) => {
    if (finished) return
    clearIdleTimer()
    const clean = san.write(chunk)
    if (clean.length > 0 && !process.stdout.write(clean)) {
      waitingForDrain = true
      input.pause()
      process.stdout.once('drain', () => {
        waitingForDrain = false
        if (!finished) {
          input.resume()
          armIdleTimer()
        }
      })
    } else {
      armIdleTimer()
    }
  })
  input.on('end', () => { finish(false) })
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    stopBridge()
    if (err.code === 'EPIPE') process.exit(0)
    process.exit(1)
  })
}
