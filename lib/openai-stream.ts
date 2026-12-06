/**
 * Turns an OpenAI Chat Completions SSE stream (`stream: true`) into a plain
 * text stream of the assistant's reply.
 *
 * Splitting each network chunk on '\n' and parsing lines independently loses
 * tokens: an SSE line cut across two chunks fails JSON.parse in both halves.
 * Here incomplete lines are buffered until their newline arrives, the decoder
 * runs in streaming mode so multi-byte characters survive a split, in-stream
 * `{ error }` events error the output instead of ending it quietly, and a
 * reply cut off by the completion cap says so.
 */

/** Text carried by one parsed SSE `data:` payload; `content` may be a string or an array of parts. */
export function extractDeltaText(event: unknown): string {
  const content = (event as { choices?: Array<{ delta?: { content?: unknown } }> } | null)?.choices?.[0]?.delta
    ?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('');
  }
  return '';
}

function extractFinishReason(event: unknown): string | null {
  const reason = (event as { choices?: Array<{ finish_reason?: unknown }> } | null)?.choices?.[0]?.finish_reason;
  return typeof reason === 'string' ? reason : null;
}

export class StreamError extends Error {}

export interface SseTextParserHandlers {
  onText: (text: string) => void;
  /** Called once with OpenAI's finish_reason ('stop', 'length', 'content_filter', ...) when the reply ends. */
  onFinish?: (reason: string) => void;
}

/**
 * Incremental SSE parser. `push` raw text as it arrives and `end` once the
 * stream is done; `onText` receives the reply text in order.
 */
export function createSseTextParser(handlers: SseTextParserHandlers) {
  let buffer = '';
  let dataLines: string[] = [];

  const dispatch = () => {
    if (dataLines.length === 0) return;
    const data = dataLines.join('\n');
    dataLines = [];
    if (data === '[DONE]') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return; // not JSON (keep-alive or garbage): nothing to emit
    }
    const error = (parsed as { error?: { message?: string } } | null)?.error;
    if (error) throw new StreamError(error.message || 'The AI stream reported an error.');
    const text = extractDeltaText(parsed);
    if (text) handlers.onText(text);
    const reason = extractFinishReason(parsed);
    if (reason) handlers.onFinish?.(reason);
  };

  const handleLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') return dispatch(); // blank line ends an event
    if (line.startsWith(':')) return; // comment
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(line.startsWith('data: ') ? 6 : 5));
    }
  };

  return {
    push(text: string) {
      buffer += text;
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
    },
    end() {
      if (buffer) handleLine(buffer);
      buffer = '';
      dispatch();
    },
  };
}

export interface OpenAIStreamOptions {
  /** Appended to the reply when OpenAI stops at the completion cap (finish_reason 'length'). */
  truncationNotice?: string;
}

/**
 * Byte stream of OpenAI SSE in, UTF-8 reply text out. Upstream errors and
 * content-filter stops error the output stream. Cancelling the output cancels
 * the upstream body, so a client that goes away stops the paid generation.
 */
export function openAIStreamToText(body: ReadableStream<Uint8Array>, options: OpenAIStreamOptions = {}): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let parser: ReturnType<typeof createSseTextParser>;

  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        parser = createSseTextParser({
          onText: (text) => controller.enqueue(encoder.encode(text)),
          onFinish: (reason) => {
            if (reason === 'length' && options.truncationNotice) controller.enqueue(encoder.encode(options.truncationNotice));
            if (reason === 'content_filter') throw new StreamError('The AI declined to describe this content.');
          },
        });
      },
      transform(chunk) {
        parser.push(decoder.decode(chunk, { stream: true }));
      },
      flush() {
        parser.push(decoder.decode());
        parser.end();
      },
    }),
  );
}

/** Response streaming the reply text of a successful OpenAI streaming response. */
export function streamTextResponse(upstream: Response, options?: OpenAIStreamOptions): Response {
  if (!upstream.body) throw new StreamError('The AI response had no body.');
  return new Response(openAIStreamToText(upstream.body, options), {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
    },
  });
}
