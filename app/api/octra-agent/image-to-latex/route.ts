import { NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createRateLimiter } from '@/lib/import/rate-limit';
import { streamTextResponse } from '@/lib/openai-stream';

// Every request is a paid OpenAI vision call: signed-in users only, capped
// per user (one call per attached image in the chat).
const imageLimiter = createRateLimiter({ limit: 20, windowMs: 60_000 });

// gpt-4o-mini retires on 2027-01-14. gpt-5.4-nano is a reasoning model, so the
// call sends max_completion_tokens and reasoning_effort 'none': plain
// transcription, no hidden reasoning tokens on the bill.
const MODEL = 'gpt-5.4-nano';
const MAX_COMPLETION_TOKENS = 2000;

// Data URLs only. A remote URL would make OpenAI fetch an arbitrary address as
// a paid vision call on our key; the only client always sends a data URL.
const IMAGE_DATA_URL = /^data:image\/[a-z0-9.+-]+;base64,/i;
const MAX_IMAGE_CHARS = 6 * 1024 * 1024;

const TRUNCATION_NOTICE = '\n[Image transcription cut off at the output limit]';

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      return new Response('Unauthorized', { status: 401 });
    }

    const limit = imageLimiter.check(user.id);
    if (!limit.allowed) {
      return new Response('Too many requests', {
        status: 429,
        headers: { 'Retry-After': String(limit.retryAfterSeconds) },
      });
    }

    const body = (await request.json().catch(() => null)) as { image?: unknown; fileName?: unknown } | null;
    const image = body?.image;
    if (typeof image !== 'string' || !IMAGE_DATA_URL.test(image) || image.length > MAX_IMAGE_CHARS) {
      return new Response('Image must be a base64 image data URL of at most 6 MB', { status: 400 });
    }
    const fileName = typeof body?.fileName === 'string' && body.fileName ? body.fileName : 'image';

    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      console.error('image-to-latex: OPENAI_API_KEY is not set');
      return new Response('Image analysis is not configured', { status: 503 });
    }

    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: MODEL,
        reasoning_effort: 'none',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `Describe everything you see in this image. If there are mathematical expressions, equations, or formulas, transcribe them clearly. If it's handwritten, convert to readable text. Be concise but accurate.

Image: ${fileName}`,
              },
              {
                type: 'image_url',
                image_url: {
                  url: image,
                },
              },
            ],
          },
        ],
        max_completion_tokens: MAX_COMPLETION_TOKENS,
        stream: true,
      }),
    });

    if (!response.ok || !response.body) {
      const detail = (await response.text().catch(() => '')).slice(0, 500);
      console.error('image-to-latex: OpenAI API error', response.status, detail);
      // 429 (rate limit or exhausted credits) and 5xx are OpenAI's side: tell the client to retry later.
      const status = response.status === 429 || response.status >= 500 ? 503 : 500;
      return new Response('Failed to process image', { status });
    }

    return streamTextResponse(response, { truncationNotice: TRUNCATION_NOTICE });
  } catch (error) {
    console.error('Image to LaTeX conversion error:', error);
    return new Response('Internal server error', { status: 500 });
  }
}
