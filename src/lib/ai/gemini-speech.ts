const API_URL = 'https://generativelanguage.googleapis.com/v1beta'
const DEFAULT_MODEL = 'gemini-3.8-flash-tts'
/** Tried in order when the main speech model is overloaded or out of quota. */
const FALLBACK_MODELS = ['gemini-3.8-flash-lite-tts', 'gemini-3.1-flash-tts-preview', 'gemini-2.5-flash-preview-tts']
const DEFAULT_VOICE = 'Puck'
const REQUEST_TIMEOUT_MS = 20_000

interface SpeechResponse {
  candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { mimeType: string; data: string } }> } }>
  error?: { message: string }
}

/** Text to speech with Gemini; returns the audio exactly as the model sent it (WAV or raw PCM). */
export class GeminiSpeech {
  private readonly models: string[]

  constructor(
    private readonly apiKey: string,
    model: string = DEFAULT_MODEL,
    private readonly voice: string = DEFAULT_VOICE,
    private readonly onFallback: (message: string) => void = (message) => console.warn(message),
  ) {
    this.models = [model, ...FALLBACK_MODELS.filter((fallback) => fallback !== model)]
  }

  /**
   * `direction` tells the model how to say it. A plain "direction: text" prompt gets read out loud
   * word for word, so the direction goes into a separate director's-notes section.
   */
  async synthesize(text: string, direction: string) {
    const prompt = `### DIRECTOR'S NOTES\n${direction}. Speak only the transcript.\n\n### TRANSCRIPT\n${text}`
    let lastError: unknown
    for (const model of this.models) {
      try {
        return await this.request(model, prompt)
      } catch (error) {
        lastError = error
        this.onFallback(`Gemini speech model unavailable, trying the next one: ${(error as Error).message}`)
      }
    }
    throw lastError
  }

  private async request(model: string, prompt: string) {
    const res = await fetch(`${API_URL}/models/${model}:generateContent`, {
      method: 'POST',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voice } } },
        },
      }),
    })
    const json = (await res.json()) as SpeechResponse
    const audio = json.candidates?.[0]?.content?.parts?.find((part) => part.inlineData)?.inlineData
    if (!res.ok || !audio) throw new Error(`${model}: ${json.error?.message ?? `HTTP ${res.status}, no audio`}`)
    return { data: Buffer.from(audio.data, 'base64'), mimeType: audio.mimeType }
  }
}

export function readSpeechConfig() {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey || process.env.WORKSHOP_VOICE_REPLIES === 'off') return null
  return {
    apiKey,
    model: process.env.GEMINI_TTS_MODEL || DEFAULT_MODEL,
    voice: process.env.GEMINI_TTS_VOICE || DEFAULT_VOICE,
  }
}
