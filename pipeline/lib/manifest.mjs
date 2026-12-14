/**
 * Run manifest: append-only JSONL evidence. verify() computes ownership from
 * this file alone — nothing here trusts a model's self-report.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** Append one event; the timestamp is written by the observer, not the model. */
export function appendEvent(manifestFile, event) {
  mkdirSync(dirname(manifestFile), { recursive: true })
  appendFileSync(manifestFile, `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`, 'utf8')
}

/** Read every complete event; a torn trailing line is ignored. */
export function readEvents(manifestFile) {
  if (!existsSync(manifestFile)) return []
  const events = []
  for (const line of readFileSync(manifestFile, 'utf8').split('\n')) {
    const text = line.trim()
    if (text === '') continue
    try {
      events.push(JSON.parse(text))
    } catch {
      // A partially flushed line is not an event.
    }
  }
  return events
}

/** Units whose card was accepted. */
export function acceptedUnits(events) {
  return new Set(events
    .filter((event) => event.event === 'card_done' && event.status === 'accepted')
    .map((event) => event.card_id))
}

/** path -> actor of the first `file_write` for that path. */
export function firstWriters(events) {
  const writers = new Map()
  for (const event of events) {
    if (event.event !== 'file_write' || typeof event.path !== 'string') continue
    if (!writers.has(event.path)) writers.set(event.path, event.actor)
  }
  return writers
}
