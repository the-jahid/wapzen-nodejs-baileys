import { DEFAULT_MODEL } from '../chat-agents/chat-agents.types';
import { smallerPhoto } from '../whatsapp/media';

// An uploaded image has no text layer to read, so the chat agents' own model
// reads it: it copies out the words (a price list, a menu, a screenshot) in
// their own language, and describes what the picture shows when it has none.
// The Go server's internal/knowledgebases/image.go asks the same way.

// What OpenAI's vision input takes, by extension.
export const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export const IMAGE_PROMPT = [
  'This image was uploaded to a business knowledge base that a customer-support assistant answers from.',
  'Copy out all text in the image exactly as written, in its original language and reading order. Do not translate or correct it.',
  'Write a table as one row per line, with cells separated by " | ".',
  'Then, if the image shows something a customer could ask about that its text does not say (products, a map, a diagram), describe it in one or two plain sentences.',
  'If the image has no text, describe what it shows in a few plain sentences.',
  'Reply with only that content: no introduction, no comments, no Markdown.',
].join('\n');

// Reading a full page of small print takes the model a while.
const READ_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_TOKENS = 16_000;

// A failed call to the model. Not the uploader's fault, so the controller
// answers 502 rather than a field error.
export class ImageReadError extends Error {}

// The text of an image, or '' when the model found nothing to say.
export async function readImageText(
  apiKey: string,
  image: Buffer,
  mimetype: string,
): Promise<string> {
  const data = await smallerPhoto(image, mimetype);
  const type = data === image ? mimetype : 'image/jpeg';
  let res: Response;
  try {
    res = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: DEFAULT_MODEL,
        reasoning: { effort: 'low' },
        max_output_tokens: MAX_OUTPUT_TOKENS,
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_text', text: IMAGE_PROMPT },
              {
                type: 'input_image',
                image_url: `data:${type};base64,${data.toString('base64')}`,
                detail: 'high',
              },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ImageReadError(`openai: ${(err as Error).message}`);
  }
  const body = (await res.json().catch(() => null)) as {
    output?: { type?: string; content?: { type?: string; text?: string }[] }[];
    error?: { message?: string };
  } | null;
  if (!res.ok) {
    throw new ImageReadError(
      `openai: request failed (${res.status}): ${body?.error?.message ?? res.statusText}`,
    );
  }
  return (body?.output ?? [])
    .filter((item) => item.type === 'message')
    .flatMap((item) => item.content ?? [])
    .filter((part) => part.type === 'output_text')
    .map((part) => part.text ?? '')
    .join('')
    .trim();
}
