const BASE_URL = "https://api.groq.com/openai/v1";

export const GROQ_VISION_MODEL = "qwen/qwen3.8-27b";
const GROQ_AUDIO_MODEL = "whisper-large-v3";

export const GROQ_MEDIA_TYPES = ["audio", "image"];

/** Carries the HTTP status, which the caller reads to decide on a retry. */
export class GroqError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function post(path: string, apiKey: string, body: BodyInit) {
  const response = await fetch(BASE_URL + path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(typeof body === "string" && { "Content-Type": "application/json" }),
    },
    body,
    signal: AbortSignal.timeout(25_000),
  });

  if (!response.ok) {
    throw new GroqError(response.status, await response.text());
  }

  return await response.json();
}

/**
 * Describes an image or transcribes an audio file with Groq. Answers the JSON
 * text the Gemini path answers, so both share the rest of the pipeline.
 */
export async function analyzeWithGroq(
  { file, base64File, mimeType, mediaType, prompt, model, apiKey }: {
    file: Blob;
    base64File: string;
    mimeType: string;
    mediaType: string;
    prompt: string;
    model: string;
    apiKey: string;
  },
): Promise<{ text: string; usageMetadata?: undefined }> {
  // "audio/ogg; codecs=opus" -> "audio/ogg"
  const mime = mimeType.split(";")[0];

  if (mediaType === "audio") {
    const form = new FormData();
    // Groq reads the format off the file name.
    form.append(
      "file",
      new File([file], `audio.${mime.split("/")[1]}`, { type: mime }),
    );
    form.append("model", GROQ_AUDIO_MODEL);

    const { text } = await post("/audio/transcriptions", apiKey, form);

    return { text: JSON.stringify({ transcription: text }) };
  }

  const completion = await post(
    "/chat/completions",
    apiKey,
    JSON.stringify({
      model,
      response_format: { type: "json_object" },
      messages: [{
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: `data:${mime};base64,${base64File}` },
          },
          {
            type: "text",
            text:
              `${prompt}\n\nAnswer with a JSON object with two string fields: "description" and "transcription" (empty if the image has no text).`,
          },
        ],
      }],
    }),
  );

  return { text: completion.choices[0].message.content ?? "" };
}
