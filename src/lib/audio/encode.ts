export interface PcmAudio {
  samples: Int16Array
  sampleRate: number
}

const DEFAULT_SAMPLE_RATE = 24_000
const MP3_KBPS = 48
const FRAME = 1152

/**
 * Reads 16-bit mono audio from a WAV file or from raw little-endian PCM
 * ("audio/L16;rate=24000"), the two shapes Gemini speech models return.
 */
export function readPcm(data: Buffer, mimeType: string): PcmAudio {
  if (data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WAVE') {
    let offset = 12
    let sampleRate = DEFAULT_SAMPLE_RATE
    while (offset + 8 <= data.length) {
      const id = data.subarray(offset, offset + 4).toString('ascii')
      const size = data.readUInt32LE(offset + 4)
      if (id === 'fmt ') sampleRate = data.readUInt32LE(offset + 12)
      if (id === 'data') {
        const body = data.subarray(offset + 8, offset + 8 + size)
        return { samples: toInt16(body), sampleRate }
      }
      offset += 8 + size + (size % 2)
    }
    throw new Error('WAV file has no data chunk')
  }
  const rate = Number(mimeType.match(/rate=(\d+)/i)?.[1]) || DEFAULT_SAMPLE_RATE
  return { samples: toInt16(data), sampleRate: rate }
}

function toInt16(bytes: Buffer) {
  const samples = new Int16Array(Math.floor(bytes.length / 2))
  for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(i * 2)
  return samples
}

/**
 * MP3 is accepted by Telegram's sendVoice and needs no native encoder on Vercel.
 * The encoder is imported dynamically because only its ES module build exports anything.
 */
export async function encodeMp3({ samples, sampleRate }: PcmAudio) {
  const { Mp3Encoder } = await import('@breezystack/lamejs')
  const encoder = new Mp3Encoder(1, sampleRate, MP3_KBPS)
  const chunks: Uint8Array[] = []
  for (let i = 0; i < samples.length; i += FRAME) {
    const chunk = encoder.encodeBuffer(samples.subarray(i, i + FRAME))
    if (chunk.length) chunks.push(chunk)
  }
  const tail = encoder.flush()
  if (tail.length) chunks.push(tail)
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
}

export function durationSeconds({ samples, sampleRate }: PcmAudio) {
  return Math.max(1, Math.round(samples.length / sampleRate))
}
