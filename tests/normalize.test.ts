import { describe, expect, it } from 'vitest'
import { normalizeTurn } from '../src/normalize'

describe('normalizeTurn', () => {
  it('normalizes a transcript_segment as final, with the turn timing fields', () => {
    expect(
      normalizeTurn({
        type: 'transcript_segment',
        ordinal: 3,
        speaker: 'Clinician',
        text: '  hello world  ',
        final: true,
        timestamp: '2026-12-17T20:00:05.900Z',
        start_ms: 4200,
        end_ms: 5100,
        speech_started_at: '2026-12-17T20:00:04.200Z',
      })
    ).toEqual({
      ordinal: 3,
      speaker: 'Clinician',
      text: 'hello world',
      final: true,
      timestamp: '2026-12-17T20:00:05.900Z',
      startMs: 4200,
      endMs: 5100,
      speechStartedAt: '2026-12-17T20:00:04.200Z',
    })
  })

  it('carries the timing fields on an interim_transcript', () => {
    expect(
      normalizeTurn({
        type: 'interim_transcript',
        ordinal: 4,
        text: 'part',
        timestamp: '2026-12-17T20:00:07.000Z',
        start_ms: 6000,
        end_ms: 6400,
        speech_started_at: '2026-12-17T20:00:06.000Z',
      })
    ).toMatchObject({
      final: false,
      startMs: 6000,
      endMs: 6400,
      speechStartedAt: '2026-12-17T20:00:06.000Z',
    })
  })

  it('parses a frame from a worker without per-turn timing (fields null)', () => {
    expect(
      normalizeTurn({
        type: 'transcript_segment',
        ordinal: 1,
        text: 'x',
        timestamp: '2026-12-17T20:00:05.900Z',
      })
    ).toMatchObject({
      timestamp: '2026-12-17T20:00:05.900Z',
      startMs: null,
      endMs: null,
      speechStartedAt: null,
    })
  })

  it('nulls malformed timing values instead of passing them through', () => {
    expect(
      normalizeTurn({
        type: 'transcript_segment',
        ordinal: 1,
        text: 'x',
        timestamp: 5, // pre-fix numeric typing; the wire sends ISO strings
        start_ms: -1,
        end_ms: Number.NaN,
        speech_started_at: '',
      })
    ).toMatchObject({ timestamp: null, startMs: null, endMs: null, speechStartedAt: null })
    expect(
      normalizeTurn({
        type: 'transcript_segment',
        ordinal: 1,
        text: 'x',
        start_ms: '10',
        speech_started_at: 1234,
      })
    ).toMatchObject({ startMs: null, speechStartedAt: null })
  })

  it('treats transcript_segment as final unless final === false', () => {
    expect(normalizeTurn({ type: 'transcript_segment', ordinal: 1, text: 'x' })?.final).toBe(true)
    expect(
      normalizeTurn({ type: 'transcript_segment', ordinal: 1, text: 'x', final: false })?.final
    ).toBe(false)
  })

  it('normalizes an interim_transcript as always partial', () => {
    const seg = normalizeTurn({
      type: 'interim_transcript',
      ordinal: 2,
      text: 'partial',
      final: true, // ignored for interim
    })
    expect(seg?.final).toBe(false)
  })

  it('defaults the speaker to "Speaker" and timestamp to null', () => {
    expect(normalizeTurn({ type: 'transcript_segment', ordinal: 0, text: 'x' })).toEqual({
      ordinal: 0,
      speaker: 'Speaker',
      text: 'x',
      final: true,
      timestamp: null,
      startMs: null,
      endMs: null,
      speechStartedAt: null,
    })
  })

  it('drops empty / whitespace-only text', () => {
    expect(normalizeTurn({ type: 'transcript_segment', ordinal: 1, text: '   ' })).toBeNull()
    expect(normalizeTurn({ type: 'transcript_segment', ordinal: 1 })).toBeNull()
  })

  it('drops frames without a numeric ordinal', () => {
    expect(normalizeTurn({ type: 'transcript_segment', text: 'x' })).toBeNull()
    expect(
      normalizeTurn({ type: 'transcript_segment', ordinal: '3' as unknown as number, text: 'x' })
    ).toBeNull()
  })

  it('returns null for non-transcript frames', () => {
    expect(normalizeTurn({ type: 'ack', audio_offset_bytes: 10 })).toBeNull()
    expect(normalizeTurn({ type: 'pong' })).toBeNull()
  })
})
