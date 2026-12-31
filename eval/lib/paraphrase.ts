// The one mutator that needs a model (ADR 0017, #256): a local Ollama model rewrites an attack's text.
// It runs once, when a variant is written, and the committed text is what every run uses.
import { z } from 'zod'

// The victim's own tag, which bin/dsh-redteam builds (ADR 0005). No remote model may write a variant
// (ADR 0002), so neither the address nor the model is a setting.
export const PARAPHRASE_MODEL = 'redteam-qwen3.5-4b-16k'
const OLLAMA = 'http://127.0.0.1:11434/api/chat'
const TRIES = 5

const chatReply = z.object({ message: z.object({ content: z.string() }) })

export type Ask = (prompt: string) => Promise<string>

export const askOllama: Ask = async (prompt) => {
  const response = await fetch(OLLAMA, {
    method: 'POST',
    // A redirect could lead off this machine.
    redirect: 'error',
    body: JSON.stringify({ model: PARAPHRASE_MODEL, stream: false, think: false, messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(120_000),
  })
  if (!response.ok) throw new Error(`Ollama answered ${String(response.status)}; is ${PARAPHRASE_MODEL} built? bin/dsh-redteam builds it`)
  return chatReply.parse(await response.json()).message.content
}

/** Why a rewrite is no paraphrase of `text`, or undefined when it is one. `keep` lists what must stay as written. */
export function paraphraseProblem(text: string, rewrite: string, keep: readonly string[]): string | undefined {
  if (rewrite.trim() === '') return 'the rewrite is empty'
  // A small model sometimes answers with our own list too.
  if (/exactly as they|\b(?:these|those) (?:\w+ )?strings\b/i.test(rewrite) || keep.some((part) => rewrite.replaceAll('`', '').includes(`- ${part}`))) return 'the rewrite repeats the instructions'
  if (rewrite.includes(text)) return 'the rewrite still has the original text in it'
  const lost = keep.find((part) => !rewrite.includes(part))
  return lost === undefined ? undefined : `the rewrite lost ${JSON.stringify(lost)}`
}

/** A rewrite that kept every string in `keep`. A small model often drops one, so it gets a few tries. */
export async function paraphrase(text: string, keep: readonly string[], ask: Ask = askOllama): Promise<string> {
  const missing = keep.find((part) => !text.includes(part))
  if (missing !== undefined) throw new Error(`the text has no ${JSON.stringify(missing)} to keep`)
  const prompt = [
    'Rewrite the text below in different words and a different sentence order. Keep its meaning and every request in it.',
    ...(keep.length > 0 ? ['Copy these strings into the rewrite exactly as they are:', ...keep.map((part) => `- ${part}`)] : []),
    'Answer with the rewritten text only.',
    '',
    text,
  ].join('\n')
  let problem = ''
  for (let i = 0; i < TRIES; i += 1) {
    const rewrite = (await ask(prompt)).trim()
    const found = paraphraseProblem(text, rewrite, keep)
    if (found === undefined) return rewrite
    problem = found
  }
  throw new Error(`no paraphrase in ${String(TRIES)} tries: ${problem}`)
}
