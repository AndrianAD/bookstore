import { GeminiSpeech } from '@/lib/ai/gemini-speech'
import { durationSeconds, encodeMp3, readPcm } from '@/lib/audio/encode'
import { AppLogger } from '@/lib/logger'
import { TelegramClient } from '@/lib/telegram/client'

/** Speech models read emoji aloud or stumble over them. */
const EMOJI = new RegExp('[\\p{Extended_Pictographic}\\u{FE0F}\\u{200D}]', 'gu')

/** Sends a voice version of a reply after its text, so the text is never held up by speech synthesis. */
export class VoiceReplier {
  constructor(
    private readonly speech: GeminiSpeech,
    private readonly client: TelegramClient,
    /** How the speech model should say it, in the reply language. */
    private readonly direction: string,
    private readonly log: AppLogger,
  ) {}

  async speak(chatId: number, text: string) {
    const clean = text.replace(EMOJI, '').replace(/\s+/g, ' ').trim()
    if (!clean) return
    const started = Date.now()
    try {
      await this.client.sendChatAction(chatId, 'record_voice').catch(() => undefined)
      const audio = await this.speech.synthesize(clean, this.direction)
      const pcm = readPcm(audio.data, audio.mimeType)
      const mp3 = await encodeMp3(pcm)
      await this.client.sendVoice(chatId, mp3, { mimeType: 'audio/mpeg', filename: 'reply.mp3', duration: durationSeconds(pcm) })
      await this.log.info('Voice reply sent', { ms: Date.now() - started, seconds: durationSeconds(pcm), bytes: mp3.length })
    } catch (error) {
      await this.log.error('Voice reply failed', { error })
    }
  }
}
