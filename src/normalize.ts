import { SERVER_MESSAGE } from './wire'
import type { RawServerFrame } from './wire'

/**
 * A provider-agnostic transcript segment, as delivered by the worker and
 * surfaced to the SDK consumer. Ordinals are **server-owned** (MASTER decision
 * 6.i): the client renders by the server's `ordinal` and does no re-basing.
 */
export interface SttTranscriptSegment {
  /** Server-owned ordinal — the stable key for this segment. */
  ordinal: number
  /** Speaker label (defaults to `"Speaker"` when the worker omits it). */
  speaker: string
  /** Segment text (trimmed). */
  text: string
  /** Whether this is a final segment (`interim_transcript` is always partial). */
  final: boolean
  /**
   * Server receive time of the frame (ISO-8601) when the worker provides it,
   * else `null`. This is when the server emitted the turn, so it lags the
   * speech by the STT latency; prefer {@link SttTranscriptSegment.speechStartedAt}.
   */
  timestamp: string | null
  /**
   * Turn speech start in ms since the session's first audio sample, paused and
   * reconnect gaps included (so offsets track wall clock). `null` when the
   * worker predates per-turn timing.
   */
  startMs: number | null
  /** Turn speech end on the same timeline as `startMs`, or `null` (older worker). */
  endMs: number | null
  /**
   * Wall-clock time the turn's speech started (ISO-8601, ms, UTC `Z`), or
   * `null` when the worker predates per-turn timing. On a final this is at or
   * before `timestamp`.
   */
  speechStartedAt: string | null
}

/** A finite, non-negative number, else `null`. */
function msOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** A non-empty string, else `null`. */
function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null
}

/**
 * Normalize a raw `transcript_segment` / `interim_transcript` worker frame into
 * a public {@link SttTranscriptSegment}.
 *
 * Returns `null` (segment to be dropped) when the frame is not a transcript
 * frame, has empty/whitespace-only text, or lacks a numeric ordinal.
 * `interim_transcript` frames are always `final: false`; `transcript_segment`
 * frames are `final` unless explicitly `final === false`. The timing fields
 * (`startMs`, `endMs`, `speechStartedAt`) are `null` when absent or malformed,
 * so frames from a worker without per-turn timing still parse.
 */
export function normalizeTurn(frame: RawServerFrame): SttTranscriptSegment | null {
  if (
    frame.type !== SERVER_MESSAGE.transcriptSegment &&
    frame.type !== SERVER_MESSAGE.interimTranscript
  ) {
    return null
  }
  const text = typeof frame.text === 'string' ? frame.text.trim() : ''
  if (!text) {
    return null
  }
  if (typeof frame.ordinal !== 'number') {
    return null
  }
  const final = frame.type === SERVER_MESSAGE.transcriptSegment ? frame.final !== false : false
  return {
    ordinal: frame.ordinal,
    speaker: typeof frame.speaker === 'string' && frame.speaker ? frame.speaker : 'Speaker',
    text,
    final,
    timestamp: stringOrNull(frame.timestamp),
    startMs: msOrNull(frame.start_ms),
    endMs: msOrNull(frame.end_ms),
    speechStartedAt: stringOrNull(frame.speech_started_at),
  }
}
