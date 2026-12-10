import { readFileSync } from 'node:fs'

const RATE = 16000
const SYSTEM_START = '/System/Library/Components/CoreAudio.component/Contents/SharedSupport/SystemSounds/siri/jbl_begin.caf'
let reference: Float32Array | null | undefined

// Apple's start cue is interleaved Float32 PCM. Read the data chunk so the reference includes the actual decay.
function systemStartCue(): Float32Array | null {
  if (reference !== undefined) return reference
  reference = null
  try {
    const file = readFileSync(SYSTEM_START)
    if (file.length < 52 || file.toString('ascii', 0, 4) !== 'caff' || file.toString('ascii', 8, 12) !== 'desc' ||
        file.toString('ascii', 28, 32) !== 'lpcm' || file.readUInt32BE(32) !== 3 || file.readUInt32BE(48) !== 32) return null
    const rate = file.readDoubleBE(20), channels = file.readUInt32BE(44)
    if (!(rate >= RATE && rate <= 192000 && channels >= 1 && channels <= 8) || file.readUInt32BE(36) !== 4 * channels) return null
    for (let pos = 8; pos + 12 <= file.length;) {
      const size = Number(file.readBigInt64BE(pos + 4))
      if (size < 0 || size > file.length - pos - 12) break
      if (size >= 4 && file.toString('ascii', pos, pos + 4) === 'data') {
        const frames = Math.floor((size - 4) / (4 * channels))
        const mono = new Float32Array(Math.ceil(frames * RATE / rate))
        for (let i = 0; i < mono.length; i++) {
          const at = pos + 16 + Math.floor(i * rate / RATE) * channels * 4
          for (let c = 0; c < channels; c++) mono[i] += file.readFloatLE(at + c * 4) / channels
        }
        reference = mono
        break
      }
      pos += 12 + size
    }
  } catch { /* A missing or unreadable reference leaves the fallback matcher and speech gate available. */ }
  return reference
}

function findEcho(samples: Float32Array, expected: number, cue: Float32Array, span: number) {
  const min = Math.max(expected - RATE / 10, -cue.length), max = Math.min(expected + RATE, samples.length)
  let best = 0.85 ** 2, match: { onset: number; gain: number } | undefined
  for (let offset = min; offset <= max; offset++) {
    for (let part = 0; part < cue.length; part += span) {
      const from = Math.max(part, -offset), to = Math.min(part + span, cue.length, samples.length - offset)
      if (to - from < RATE / 8) continue
      let xy = 0, xx = 0, yy = 0, sum = 0, count = 0
      // Sparse probes locate the echo cheaply regardless of its speaker volume or polarity.
      for (let i = from; i < to; i += 61) {
        const x = samples[offset + i], y = cue[i]
        xy += x * y; xx += x * x; yy += y * y
        sum += x; count++
      }
      // A steady microphone level can resemble the cue's quiet fade-in.
      const varying = sum * sum < 0.9 * count * xx
      const score = varying && yy ? xy * xy / (xx * yy) : 0
      if (score > best) { best = score; match = { onset: offset, gain: xy / yy } }
    }
  }
  return match
}

/** Subtract the speaker echo across its actual duration, keeping simultaneous speech and its timing. */
export function removeStartCue(samples: Float32Array, expected: number, cue = systemStartCue()): boolean {
  if (!cue?.length) return false
  // Prefer the whole cue. Smaller sections can identify it when a word overlaps the loudest note.
  let match
  for (const parts of [1, 2, 3]) {
    match = findEcho(samples, expected, cue, Math.ceil(cue.length / parts))
    if (match) break
  }
  if (!match) return false
  const { onset, gain } = match
  const from = Math.max(0, -onset), to = Math.min(cue.length, samples.length - onset)
  let xy = 0, yy = 0
  for (let i = from; i < to; i++) { xy += samples[onset + i] * cue[i]; yy += cue[i] * cue[i] }
  // Bound the estimated gain by the actual pickup so subtraction cannot amplify a quiet tail.
  const pickup = gain * Math.max(0, Math.min(1, xy / (gain * yy)))
  for (let i = from; i < to; i++) samples[onset + i] -= pickup * cue[i]
  return true
}
