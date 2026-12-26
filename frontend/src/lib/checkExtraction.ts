import type { CheckExtractionResult, Suggestion } from '../components/document-workspace/documentDetailsModel';

export interface CheckExtractionProgress {
  stage: string;
  message: string;
}

export interface CheckExtractionDiagnostics {
  code?: string;
  reference?: string;
  model?: string;
  gateway?: string;
  upstream_status?: number;
  upstream_request_id?: string;
}

export class CheckExtractionFailure extends Error {
  code: string;
  diagnostics: CheckExtractionDiagnostics;

  constructor(
    message: string,
    code: string,
    diagnostics: CheckExtractionDiagnostics = {},
  ) {
    super(message);
    this.code = code;
    this.diagnostics = diagnostics;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSuggestion(value: unknown): value is Suggestion {
  return isRecord(value) && value.source === 'check_extraction' && typeof value.name === 'string'
    && ['title', 'created', 'correspondent', 'document_type', 'custom_fields'].includes(String(value.field))
    && (value.id == null || (typeof value.id === 'number' && Number.isSafeInteger(value.id) && value.id > 0))
    && (value.value == null || typeof value.value === 'string')
    && (value.create == null || typeof value.create === 'boolean')
    && (value.possible_match == null || typeof value.possible_match === 'boolean')
    && (value.label == null || typeof value.label === 'string')
    && (value.field !== 'custom_fields' || (typeof value.id === 'number' && typeof value.value === 'string'));
}

function isResult(value: unknown): value is CheckExtractionResult {
  return isRecord(value) && typeof value.document_id === 'number' && value.document_id > 0
    && typeof value.source_modified === 'string' && value.page === 1
    && ['issued', 'received', 'unknown'].includes(String(value.direction))
    && (value.recognized_correspondent == null || typeof value.recognized_correspondent === 'string')
    && Array.isArray(value.suggestions) && value.suggestions.every(isSuggestion)
    && Array.isArray(value.warnings) && value.warnings.every((warning) => typeof warning === 'string');
}

function failure(value: unknown, fallback: string): CheckExtractionFailure {
  if (!isRecord(value)) return new CheckExtractionFailure(fallback, 'check_stream_failed');
  const details = isRecord(value.details) ? value.details : {};
  return new CheckExtractionFailure(
    typeof value.message === 'string' ? value.message : fallback,
    typeof value.code === 'string' ? value.code : 'check_stream_failed',
    {
      reference: typeof details.reference === 'string' ? details.reference : undefined,
      model: typeof details.model === 'string' ? details.model : undefined,
      gateway: typeof details.gateway === 'string' ? details.gateway : undefined,
      upstream_status: typeof details.upstream_status === 'number' ? details.upstream_status : undefined,
      upstream_request_id: typeof details.upstream_request_id === 'string' ? details.upstream_request_id : undefined,
    },
  );
}

export async function streamCheckExtraction(
  url: string, body: unknown,
  onProgress?: (progress: CheckExtractionProgress) => void,
  signal?: AbortSignal,
): Promise<CheckExtractionResult> {
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  const timeout = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 130_000);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) controller.abort();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body), signal: controller.signal,
    });
    if (!response.ok) {
      const payload: unknown = await response.json();
      throw failure(isRecord(payload) ? payload.error || payload.detail : payload,
        `OWL returned HTTP ${response.status} before extraction could finish.`);
    }
    reader = response.body?.getReader();
    if (!reader) throw new CheckExtractionFailure('OWL returned no extraction stream.', 'check_stream_missing');
    const decoder = new TextDecoder();
    let buffer = '';
    const process = (line: string): CheckExtractionResult | undefined => {
      if (!line.startsWith('data:')) return;
      const event: unknown = JSON.parse(line.slice(5));
      if (!isRecord(event)) throw new CheckExtractionFailure('OWL returned an invalid progress event.', 'check_stream_invalid');
      if (event.stage === 'heartbeat') return;
      if (event.stage === 'error') throw failure(event, 'Check extraction failed. No metadata was changed.');
      if (event.stage === 'complete') {
        if (!isResult(event.result)) throw new CheckExtractionFailure('OWL returned invalid extraction results. No suggestions were applied.', 'check_stream_invalid');
        return event.result;
      }
      if (typeof event.message !== 'string' || ![
        'loading_document', 'rendering_page', 'requesting_ai', 'validating_response', 'matching_suggestions',
      ].includes(String(event.stage))) {
        throw new CheckExtractionFailure('OWL returned an invalid extraction stage.', 'check_stream_invalid');
      }
      onProgress?.({ stage: String(event.stage), message: event.message });
    };
    while (true) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        const result = process(line.trim());
        if (result) return result;
      }
      if (done) {
        const result = process(buffer.trim());
        if (result) return result;
        throw new CheckExtractionFailure(
          'The connection to OWL ended before extraction finished. Check OWL and reverse-proxy logs before retrying. No metadata was changed.',
          'check_stream_interrupted',
        );
      }
    }
  } catch (error) {
    if (timedOut) throw new CheckExtractionFailure(
      'OWL did not finish extraction within 130 seconds. Check OWL and Bifrost logs before retrying. No metadata was changed.',
      'check_stream_timeout',
    );
    if (error instanceof SyntaxError) throw new CheckExtractionFailure('OWL returned malformed extraction data.', 'check_stream_invalid');
    if (error instanceof TypeError) throw new CheckExtractionFailure(
      'The connection to OWL failed before extraction finished. Check the OWL service and reverse proxy before retrying.',
      'check_stream_connection_failed',
    );
    throw error;
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
    reader?.releaseLock();
    controller.abort();
  }
}
