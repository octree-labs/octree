import { NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createRateLimiter } from '@/lib/import/rate-limit';

// Every request is a paid OpenAI vision call: signed-in users only, capped
// per user (one call per attached image in the chat).
const imageLimiter = createRateLimiter({ limit: 20, windowMs: 60_000 });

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

    const { image, fileName } = await request.json();

    if (!image) {
      return new Response('Image is required', { status: 400 });
    }

    // OpenAI vision call. gpt-4o-mini retires on 2027-01-14; gpt-5.4-nano is a reasoning
    // model, so it takes max_completion_tokens and reasoning_effort 'none' (plain transcription,
    // no hidden reasoning tokens on the bill).
    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.OPENAI_API_KEY || ''}`,
      },
      body: JSON.stringify({
        model: 'gpt-5.4-nano',
        reasoning_effort: 'none',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `Describe everything you see in this image. If there are mathematical expressions, equations, or formulas, transcribe them clearly. If it's handwritten, convert to readable text. Be concise but accurate.

Image: ${fileName || 'image'}`,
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
        max_completion_tokens: 2000,
        stream: true,
      }),
    });

    if (!response.ok) {
      const errorData = await response.json();
      console.error('OpenAI API error:', errorData);
      
      return new Response('Failed to process image', { status: 500 });
    }

    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();

    const stream = new ReadableStream({
      async start(controller) {
        if (!reader) {
          controller.close();
          return;
        }

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            const chunk = decoder.decode(value, { stream: true });
            const lines = chunk.split('\n');

            for (const line of lines) {
              if (line.startsWith('data: ')) {
                const data = line.slice(6);
                if (data === '[DONE]') continue;

                try {
                  const parsed = JSON.parse(data);
                  const content = parsed.choices[0]?.delta?.content;
                  if (content) {
                    controller.enqueue(encoder.encode(content));
                  }
                } catch (e) {
                  // Skip invalid JSON
                }
              }
            }
          }
        } catch (error) {
          console.error('Stream error:', error);
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/plain',
        'Cache-Control': 'no-cache',
      },
    });
  } catch (error) {
    console.error('Image to LaTeX conversion error:', error);
    return new Response('Internal server error', { status: 500 });
  }
}

