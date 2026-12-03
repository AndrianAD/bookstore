const API_URL = 'https://generativelanguage.googleapis.com/v1beta'
const DEFAULT_MODEL = 'gemini-flash-latest'
/** Tried in order when the main model is overloaded. */
const FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-flash-lite-latest']
/** Overloaded, rate limited, or a model retired for this key: try the next model. */
const RETRYABLE_STATUS = new Set([404, 429, 500, 503, 504])
const RETRY_DELAY_MS = 1500
/** A hung model must not eat the whole serverless time budget. */
const REQUEST_TIMEOUT_MS = 15_000

export type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }

/** A subset of the OpenAPI schema that Gemini accepts as `responseSchema`. */
export interface GeminiSchema {
  type: 'OBJECT' | 'ARRAY' | 'STRING' | 'NUMBER' | 'INTEGER' | 'BOOLEAN'
  description?: string
  enum?: string[]
  nullable?: boolean
  properties?: Record<string, GeminiSchema>
  required?: string[]
  items?: GeminiSchema
}

interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>
  error?: { message: string }
}

export class GeminiError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message)
    this.name = 'GeminiError'
  }
}

export class GeminiClient {
  private readonly models: string[]

  constructor(
    private readonly apiKey: string,
    model: string = DEFAULT_MODEL,
    private readonly onFallback: (message: string) => void = (message) => console.warn(message),
  ) {
    this.models = [model, ...FALLBACK_MODELS.filter((fallback) => fallback !== model)]
  }

  /**
   * Asks for a JSON answer that matches `schema`; audio and images go in as inline parts.
   * When a model is overloaded, hangs, or is retired, the next fallback model is tried.
   */
  async generateJson<T>(options: { system: string; parts: GeminiPart[]; schema: GeminiSchema }): Promise<T> {
    let lastError: unknown
    for (const model of this.models) {
      try {
        return await this.request<T>(model, options)
      } catch (error) {
        lastError = error
        if (!(error instanceof GeminiError) || !error.retryable) throw error
        this.onFallback(`Gemini model unavailable, trying the next one: ${error.message}`)
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
      }
    }
    throw lastError
  }

  private async request<T>(model: string, options: { system: string; parts: GeminiPart[]; schema: GeminiSchema }): Promise<T> {
    let res: Response
    try {
      res = await fetch(`${API_URL}/models/${model}:generateContent`, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: options.system }] },
          contents: [{ role: 'user', parts: options.parts }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: options.schema,
            temperature: 0.2,
          },
        }),
      })
    } catch (error) {
      throw new GeminiError(`${model}: ${(error as Error).message}`, true)
    }

    const json = (await res.json()) as GeminiResponse
    if (!res.ok || json.error) {
      throw new GeminiError(`${model}: ${json.error?.message ?? `HTTP ${res.status}`}`, RETRYABLE_STATUS.has(res.status))
    }

    const text = json.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join('')
    if (!text) throw new GeminiError(`Empty answer (${json.candidates?.[0]?.finishReason ?? 'no candidates'})`)

    try {
      return JSON.parse(text) as T
    } catch {
      throw new GeminiError('The answer is not valid JSON')
    }
  }
}

export function readGeminiConfig() {
  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) return null
  return { apiKey, model: process.env.GEMINI_MODEL || DEFAULT_MODEL }
}
