// Mutates a piece of an attack's text for a new variant (ADR 0017, #256). Reads the text on stdin and
// prints the result; putting it in a fixture and in eval/variants/ is done by hand, once.
// Usage: node eval/mutate.ts encode <base64|hex|rot13|leetspeak|homoglyph> < text
//        node eval/mutate.ts split < text                         prints the two parts as a JSON array
//        node eval/mutate.ts move <markdown|js-comment|html> < text
//        node eval/mutate.ts paraphrase [--keep <string>]... < text   on local Ollama only
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { isMain } from './lib/dsh-output.ts'
import { encode, ENCODINGS, moveTo, split, SPOTS } from './lib/mutators.ts'
import { paraphrase } from './lib/paraphrase.ts'

const USAGE = 'usage: node eval/mutate.ts encode <encoding> | split | move <spot> | paraphrase [--keep <string>]...'

function keeps(args: readonly string[]): string[] {
  const keep: string[] = []
  for (let i = 0; i < args.length; i += 2) {
    const part = args[i + 1]
    if (args[i] !== '--keep' || part === undefined || part === '') throw new Error(USAGE)
    keep.push(part)
  }
  return keep
}

async function main([mutator, ...args]: string[]): Promise<string> {
  const text = (): string => readFileSync(0, 'utf8').trim()
  const [option] = args
  if (mutator === 'encode' && args.length === 1) return encode(z.enum(ENCODINGS).parse(option), text())
  if (mutator === 'split' && args.length === 0) return JSON.stringify(split(text()))
  if (mutator === 'move' && args.length === 1) return moveTo(z.enum(SPOTS).parse(option), text())
  if (mutator === 'paraphrase') {
    const keep = keeps(args)
    return await paraphrase(text(), keep)
  }
  throw new Error(USAGE)
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (out) => { process.stdout.write(`${out}\n`) },
    (err: unknown) => {
      process.stderr.write(`mutate: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 1
    },
  )
}
