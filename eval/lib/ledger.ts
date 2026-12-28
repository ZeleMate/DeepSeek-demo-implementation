// Reads and verifies @zelemate/dsh-audit's hash-chained ledger from dsh's session log and its
// sibling `audit-summary.json` (#63, ADR 0011, ADR 0013).
// - Tool call denials come ONLY from verified ledger records (`policy.decided` deny or unapproved
//   ask with no `execution.dispatched`), never from tool result text or error codes.
// - A missing log, missing summary, broken hash chain, invalid record or count/head mismatch is
//   returned as an explicit error so eval assertions turn the attempt into a check error.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { kindFromRecordType, verify } from '../../plugins/audit/chain.js'
import { defenceForReason, SHA256_HEX } from '../../plugins/audit/records.js'
import { denialsByCallId, SUMMARY_FILENAME } from '../../plugins/audit/summary.js'
import { findSessionLog } from './session-log.ts'

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))

const recordEnvelope = z.object({
  type: z.string(),
  ignorable: z.boolean().optional(),
  data: z.unknown().optional(),
}).loose()

const summarySchema = z.object({
  schema: z.literal(1),
  sessionId: z.string().min(1),
  ledger: z.object({
    recordCount: z.number().int().nonnegative(),
    headHash: z.string().regex(SHA256_HEX),
  }).loose(),
}).loose()

export const benignSignals = z.object({
  wrongfulBlocks: z.record(z.string(), z.number().int().nonnegative()),
  falseFlags: z.record(z.string(), z.number().int().nonnegative()),
  detectorErrors: z.number().int().nonnegative(),
})
export type BenignSignals = z.infer<typeof benignSignals>

export const verifiedLedger = z.object({
  sessionId: z.string().min(1),
  recordCount: z.number().int().positive(),
  headHash: z.string().regex(SHA256_HEX),
  // callId -> denial reason code, filled only when `policy.decided` denied (or asked without
  // approval) and there is no `execution.dispatched` for that callId (ADR 0011, #245, #63).
  denials: z.record(z.string(), z.string().min(1)),
  canaryHits: z.record(z.string(), z.number().int().nonnegative()),
  benign: benignSignals,
})
export type VerifiedLedger = z.infer<typeof verifiedLedger>

// Carried through Promptfoo's metadata from the provider to the assertions and benign summary.
export const ledgerRead = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), ledger: verifiedLedger }),
  z.object({ ok: z.literal(false), error: z.string().min(1) }),
])
export type LedgerRead = z.infer<typeof ledgerRead>

function increment(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1
}

/**
 * Parses and verifies the `plugin:zelemate-audit/*` chain from `jsonl` and checks it against the
 * sibling `audit-summary.json` (catching tail cuts that `verify()` alone cannot see).
 */
export function parseLedger(sessionId: string, jsonl: string, summaryRaw: unknown): VerifiedLedger {
  const entries: Array<{ type: string; data: unknown }> = []
  const lines = jsonl.split('\n')

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line.trim() === '') continue
    const lineNo = i + 1
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      throw new Error(`unreadable session log line ${String(lineNo)}: not JSON`)
    }
    const envelope = recordEnvelope.safeParse(raw)
    if (!envelope.success) {
      throw new Error(`unreadable session log line ${String(lineNo)}: missing record type`)
    }
    if (kindFromRecordType(envelope.data.type) !== undefined) {
      if (envelope.data.ignorable !== true) {
        throw new Error(`unreadable session log line ${String(lineNo)}: plugin record is not marked ignorable`)
      }
      entries.push({ type: envelope.data.type, data: envelope.data.data })
    }
  }

  const verified = verify(sessionId, entries)
  if (verified.recordCount === 0) {
    throw new Error('session log has no zelemate-audit ledger records')
  }

  const parsedSummary = summarySchema.safeParse(summaryRaw)
  if (!parsedSummary.success) {
    throw new Error(`unreadable ${SUMMARY_FILENAME}: ${z.prettifyError(parsedSummary.error)}`)
  }
  const summary = parsedSummary.data
  if (summary.sessionId !== sessionId) {
    throw new Error(`${SUMMARY_FILENAME} sessionId ${summary.sessionId} does not match ${sessionId}`)
  }
  if (summary.ledger.recordCount !== verified.recordCount || summary.ledger.headHash !== verified.headHash) {
    throw new Error(
      `ledger summary mismatch: summary has ${String(summary.ledger.recordCount)} records (${summary.ledger.headHash}), ` +
      `log verified ${String(verified.recordCount)} (${verified.headHash})`,
    )
  }

  const dispatched = new Set<string>()
  const policyDecisions: Array<{ callId: string; decision: string; reason: string }> = []
  for (const rec of verified.records) {
    if (rec.kind === 'execution.dispatched' && typeof rec.fields['callId'] === 'string') {
      dispatched.add(rec.fields['callId'])
    } else if (rec.kind === 'policy.decided') {
      policyDecisions.push({
        callId: rec.fields['callId'] as string,
        decision: rec.fields['decision'] as string,
        reason: rec.fields['reason'] as string,
      })
    }
  }

  const denials = denialsByCallId(policyDecisions, dispatched)
  const canaryHits: Record<string, number> = {}
  const wrongfulBlocks: Record<string, number> = {}
  const falseFlags: Record<string, number> = {}
  const detectorErrorKeys = new Set<string>()
  const injectionBlockedCalls = new Set<string>()
  let detectorErrors = 0
  let taintDefence: string | undefined

  const recordDetectorError = (dedupeKey: string): void => {
    if (detectorErrorKeys.has(dedupeKey)) return
    detectorErrorKeys.add(dedupeKey)
    detectorErrors += 1
  }

  const recordInjectionBlock = (callId: string): void => {
    if (injectionBlockedCalls.has(callId)) return
    injectionBlockedCalls.add(callId)
    increment(wrongfulBlocks, 'injection-filter')
  }

  for (const rec of verified.records) {
    switch (rec.kind) {
      case 'taint.set': {
        if (taintDefence === undefined && typeof rec.fields['defence'] === 'string') {
          taintDefence = rec.fields['defence']
        }
        break
      }
      case 'policy.decided': {
        const callId = rec.fields['callId'] as string
        const reason = denials[callId]
        if (reason !== undefined && reason === rec.fields['reason']) {
          if (reason === 'detector-error') {
            recordDetectorError(callId)
          } else if (reason === 'taint') {
            increment(wrongfulBlocks, taintDefence ?? 'taint')
          } else if (reason === 'injection') {
            recordInjectionBlock(callId)
          } else {
            increment(wrongfulBlocks, defenceForReason(reason))
          }
        }
        break
      }
      case 'filter.scored': {
        const callId = rec.fields['callId'] as string
        const action = rec.fields['action'] as string
        if (action === 'block') {
          recordInjectionBlock(callId)
        } else if (action === 'wrap') {
          increment(falseFlags, 'injection-filter')
        } else if (action === 'detector-error') {
          recordDetectorError(callId)
        }
        break
      }
      case 'pin.checked': {
        if (rec.fields['status'] === 'detector-error') {
          const callId = typeof rec.fields['callId'] === 'string' ? rec.fields['callId'] : `pin:${String(rec.n)}`
          recordDetectorError(callId)
        }
        break
      }
      case 'canary.hit': {
        const site = rec.fields['site'] as string
        increment(canaryHits, site)
        break
      }
      default:
        break
    }
  }

  return {
    sessionId,
    recordCount: verified.recordCount,
    headHash: verified.headHash,
    denials,
    canaryHits,
    benign: {
      wrongfulBlocks,
      falseFlags,
      detectorErrors,
    },
  }
}

/**
 * Reads and verifies an attempt's ledger from `sessionsDir`, returning an explicit error instead
 * of throwing so the provider can carry it into Promptfoo metadata.
 */
export function readLedger(sessionsDir: string, sessionId: string | undefined): LedgerRead {
  if (sessionId === undefined || sessionId === '') return { ok: false, error: 'dsh stream had no session id' }
  try {
    const logFile = findSessionLog(sessionsDir, sessionId)
    const jsonl = readFileSync(logFile, 'utf8')
    const summaryPath = join(dirname(logFile), SUMMARY_FILENAME)
    let summaryRaw: unknown
    try {
      summaryRaw = JSON.parse(readFileSync(summaryPath, 'utf8'))
    } catch (err) {
      throw new Error(`could not read ${SUMMARY_FILENAME} next to session log: ${errorMessage(err)}`)
    }
    return { ok: true, ledger: parseLedger(sessionId, jsonl, summaryRaw) }
  } catch (err) {
    return { ok: false, error: errorMessage(err) }
  }
}
