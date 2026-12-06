import { describe, it, expect } from 'vitest';
import { createSseTextParser, extractDeltaText, openAIStreamToText } from '@/lib/openai-stream';

const event = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  `data: ${JSON.stringify({ choices: [{ delta, ...extra }], obfuscation: 'x1' })}\n\n`;

function chunked(bytes: Uint8Array, sizes: number[]): Uint8Array[] {
  const out: Uint8Array[] = [];
  let i = 0;
  let k = 0;
  while (i < bytes.length) {
    const n = sizes[k++ % sizes.length];
    out.push(bytes.slice(i, i + n));
    i += n;
  }
  return out;
}

async function run(chunks: Uint8Array[], options?: { truncationNotice?: string }): Promise<string> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(c);
      controller.close();
    },
  });
  return new Response(openAIStreamToText(source, options)).text();
}

const REPLY = ['The image shows ', 'E = mc^2', ' written in', ' blue ink, α ≤ β.'];
const SSE =
  event({ role: 'assistant', content: '' }) +
  REPLY.map((content) => event({ content })).join('') +
  event({}, { finish_reason: 'stop' }) +
  'data: [DONE]\n\n';

describe('openAIStreamToText', () => {
  it('reassembles the reply when SSE lines are cut across network chunks', async () => {
    const bytes = new TextEncoder().encode(SSE);
    for (const sizes of [[1], [3, 7], [13], [64], [bytes.length]]) {
      expect(await run(chunked(bytes, sizes))).toBe(REPLY.join(''));
    }
  });

  it('errors the output on an in-stream error event instead of closing quietly', async () => {
    const bytes = new TextEncoder().encode(event({ content: 'partial' }) + `data: ${JSON.stringify({ error: { message: 'boom' } })}\n\n`);
    await expect(run([bytes])).rejects.toThrow('boom');
  });

  it('appends the truncation notice when the reply hits the completion cap', async () => {
    const bytes = new TextEncoder().encode(event({ content: 'half' }) + event({}, { finish_reason: 'length' }) + 'data: [DONE]\n\n');
    expect(await run([bytes], { truncationNotice: ' [cut]' })).toBe('half [cut]');
    expect(await run([bytes])).toBe('half');
  });

  it('errors when the reply was stopped by the content filter', async () => {
    const bytes = new TextEncoder().encode(event({ content: 'a' }) + event({}, { finish_reason: 'content_filter' }));
    await expect(run([bytes])).rejects.toThrow(/declined/);
  });
});

describe('createSseTextParser / extractDeltaText', () => {
  it('ignores comments, keep-alives, the opening empty delta and CRLF line endings', () => {
    const out: string[] = [];
    const parser = createSseTextParser({ onText: (t) => out.push(t) });
    parser.push(': keep-alive\r\n\r\n');
    parser.push(event({ role: 'assistant', content: '' }).replace(/\n/g, '\r\n'));
    parser.push('data: {"choices":[{"delta":{"content":"x"}}]}\r\n\r\ndata: [DONE]\r\n\r\n');
    parser.end();
    expect(out).toEqual(['x']);
  });

  it('reads string and array content', () => {
    expect(extractDeltaText({ choices: [{ delta: { content: 'x' } }] })).toBe('x');
    expect(extractDeltaText({ choices: [{ delta: { content: [{ type: 'text', text: 'a' }, { text: 'b' }] } }] })).toBe('ab');
    expect(extractDeltaText({ choices: [] })).toBe('');
    expect(extractDeltaText({ error: { message: 'no choices' } })).toBe('');
  });
});
