import { afterEach, describe, expect, it, vi } from 'vitest';
import { CheckExtractionFailure, streamCheckExtraction } from './checkExtraction';

const result = {
  document_id: 42, source_modified: 'v1', page: 1, direction: 'issued', warnings: [],
  suggestions: [{ field: 'title', source: 'check_extraction', name: 'Example - Check #123', value: 'Example - Check #123' }],
};

function response(chunks: string[], status = 200) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(encoder.encode(chunk)));
      controller.close();
    },
  }), { status, headers: { 'Content-Type': 'text/event-stream' } });
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('check extraction progress stream', () => {
  it('handles split events, heartbeats, and validated completion', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response([
      'data: {"stage":"render',
      'ing_page","message":"Rendering."}\n\ndata: {"stage":"heartbeat"}\n\n',
      `data: ${JSON.stringify({ stage: 'complete', result })}\n\n`,
    ])));
    const progress = vi.fn();
    await expect(streamCheckExtraction('/stream', {}, progress)).resolves.toEqual(result);
    expect(progress).toHaveBeenCalledExactlyOnceWith({ stage: 'rendering_page', message: 'Rendering.' });
  });

  it('validates the check reading and possible correspondent matches', async () => {
    const withMatch = {
      ...result,
      recognized_correspondent: 'Example Clinc',
      suggestions: [{
        field: 'correspondent', source: 'check_extraction', name: 'Example Clinic',
        id: 4, possible_match: true,
      }],
    };
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(response([`data: ${JSON.stringify({ stage: 'complete', result: withMatch })}\n\n`]))
      .mockResolvedValueOnce(response([`data: ${JSON.stringify({
        stage: 'complete', result: { ...withMatch, recognized_correspondent: {} },
      })}\n\n`]))
      .mockResolvedValueOnce(response([`data: ${JSON.stringify({
        stage: 'complete', result: { ...withMatch, suggestions: [{ ...withMatch.suggestions[0], possible_match: 'yes' }] },
      })}\n\n`])));
    await expect(streamCheckExtraction('/stream', {})).resolves.toEqual(withMatch);
    await expect(streamCheckExtraction('/stream', {})).rejects.toMatchObject({ code: 'check_stream_invalid' });
    await expect(streamCheckExtraction('/stream', {})).rejects.toMatchObject({ code: 'check_stream_invalid' });
  });

  it('preserves useful error diagnostics without treating an error as completion', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response([
      `data: ${JSON.stringify({
        stage: 'error', code: 'check_ai_access_denied', message: 'Bifrost rejected authentication.',
        details: { model: 'gpt-4o-mini', gateway: 'gateway.test', upstream_status: 401, reference: 'ref-1' },
      })}\n\n`,
    ])));
    await expect(streamCheckExtraction('/stream', {})).rejects.toMatchObject({
      message: 'Bifrost rejected authentication.', code: 'check_ai_access_denied',
      diagnostics: { reference: 'ref-1', upstream_status: 401 },
    });
  });

  it.each([
    ['data: {"stage":"requesting_ai","message":"Waiting."}\n\n', 'check_stream_interrupted'],
    ['data: {"stage":"complete","result":{}}\n\n', 'check_stream_invalid'],
    ['data: not-json\n\n', 'check_stream_invalid'],
  ])('fails safely on an interrupted or invalid stream: %s', async (chunk, code) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response([chunk])));
    await expect(streamCheckExtraction('/stream', {})).rejects.toMatchObject({ code });
  });

  it('reports HTTP failures before the stream starts', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: { code: 'source_revision_conflict', message: 'Reload the document.' },
    }), { status: 409 })));
    await expect(streamCheckExtraction('/stream', {})).rejects.toMatchObject({
      code: 'source_revision_conflict', message: 'Reload the document.',
    });
  });

  it('forwards cancellation and releases the timeout', async () => {
    const controller = new AbortController();
    const fetch = vi.fn().mockImplementation((_url, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    vi.stubGlobal('fetch', fetch);
    const request = streamCheckExtraction('/stream', {}, undefined, controller.signal);
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it('does not swallow network failures', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(streamCheckExtraction('/stream', {})).rejects.toBeInstanceOf(CheckExtractionFailure);
  });

  it('bounds a stalled request to 130 seconds', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockImplementation((_url, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    })));
    const request = streamCheckExtraction('/stream', {});
    const assertion = expect(request).rejects.toMatchObject({ code: 'check_stream_timeout' });
    await vi.advanceTimersByTimeAsync(130_000);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });
});
