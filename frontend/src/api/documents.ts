/** 서버와 같은 업로드 한도. 보내기 전에 걸러 큰 파일을 전송하지 않는다. */
export const DOCUMENT_MAX_BYTES = 20 * 1024 * 1024;

/** 목록 응답을 기다리는 한도. 넘으면 실패로 끝나 poll이 걸린 채 남지 않는다. */
const LIST_TIMEOUT_MS = 15_000;
/** 업로드 응답을 기다리는 한도(20MB 전송 + 저장 여유). */
const UPLOAD_TIMEOUT_MS = 120_000;

/** 화면에 쓰는 문서 항목. 서버는 디스크 경로·해시를 주지 않는다. */
export type KnowledgeBaseDocument = {
  documentId: number;
  originalFilename: string;
  indexStatus: string;
  indexedAt: string | null;
  fileSizeBytes: number | null;
  latestJobId: number | null;
  latestJobStatus: string | null;
  latestJobError: string | null;
};

/** accepted는 새 색인 작업 접수(202), unchanged는 내용이 같아 작업을 만들지 않음(200). */
export type UploadResult =
  | { kind: 'accepted'; documentId: number; indexJobId: number }
  | { kind: 'unchanged'; documentId: number };

/**
 * 문서 API 실패 종류. 서버 응답 본문은 담지 않는다.
 * - bad-request(400), not-found(404), conflict(409, 같은 문서 처리 중), server(그 외 비정상 HTTP),
 *   network(fetch 실패·시간 초과), format(성공 응답 형식 불일치)
 */
export class DocumentError extends Error {
  constructor(readonly kind: 'bad-request' | 'not-found' | 'conflict' | 'server' | 'network' | 'format') {
    super(`document request failed: ${kind}`);
    this.name = 'DocumentError';
  }
}

/**
 * 보내기 전 파일 검증. 서버 규칙과 같다(.md 소문자, 1바이트~20MB). 파일명 안전성·내용은 서버가 확인한다.
 *
 * @returns 문제 종류, 통과면 null
 */
export function validateUploadFile(file: File): 'not-markdown' | 'empty' | 'too-large' | null {
  if (!file.name.endsWith('.md')) return 'not-markdown';
  if (file.size === 0) return 'empty';
  if (file.size > DOCUMENT_MAX_BYTES) return 'too-large';
  return null;
}

const isPositiveInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;
const isStringOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';

function parseDocument(value: unknown): KnowledgeBaseDocument {
  const v = value as Partial<Record<keyof KnowledgeBaseDocument, unknown>> | null;
  const nullableInt = (x: unknown): x is number | null => x === null || isPositiveInt(x) || x === 0;
  if (
    !isPositiveInt(v?.documentId) || typeof v?.originalFilename !== 'string' || typeof v?.indexStatus !== 'string' ||
    !isStringOrNull(v.indexedAt) || !nullableInt(v.fileSizeBytes) || !nullableInt(v.latestJobId) ||
    !isStringOrNull(v.latestJobStatus) || !isStringOrNull(v.latestJobError)
  ) {
    throw new DocumentError('format');
  }
  return {
    documentId: v.documentId,
    originalFilename: v.originalFilename,
    indexStatus: v.indexStatus,
    indexedAt: v.indexedAt,
    fileSizeBytes: v.fileSizeBytes,
    latestJobId: v.latestJobId,
    latestJobStatus: v.latestJobStatus,
    latestJobError: v.latestJobError,
  };
}

function kindOfStatus(status: number): DocumentError['kind'] {
  if (status === 400) return 'bad-request';
  if (status === 404) return 'not-found';
  if (status === 409) return 'conflict';
  return 'server';
}

/**
 * fetch 후 상태·본문을 돌려준다. 호출자가 취소하면 AbortError를 그대로 던지고, 시간 초과는 network로 끝낸다.
 *
 * @throws DocumentError 비정상 HTTP·네트워크 실패·시간 초과·JSON 아님
 */
async function fetchJson(url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<{ status: number; body: unknown }> {
  const inner = new AbortController();
  const timer = setTimeout(() => inner.abort(), timeoutMs);
  const onAbort = () => inner.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) inner.abort();
  try {
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: inner.signal });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new DocumentError('network');
    }
    if (!response.ok) throw new DocumentError(kindOfStatus(response.status));
    try {
      return { status: response.status, body: await response.json() };
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new DocumentError(inner.signal.aborted ? 'network' : 'format');
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * 같은 출처 {@code GET /api/knowledge-bases/{kbId}/documents}로 KB 문서 목록을 가져온다.
 *
 * @param kbId   선택한 KB ID
 * @param signal 전환·언마운트 시 취소 신호
 * @throws DocumentError 비정상 HTTP·네트워크 실패·시간 초과·형식 불일치
 */
export async function listDocuments(kbId: number, signal?: AbortSignal): Promise<KnowledgeBaseDocument[]> {
  const { body } = await fetchJson(`/api/knowledge-bases/${kbId}/documents`, { method: 'GET' }, LIST_TIMEOUT_MS, signal);
  if (!Array.isArray(body)) throw new DocumentError('format');
  return body.map(parseDocument);
}

/**
 * 같은 출처 {@code POST /api/knowledge-bases/{kbId}/documents}로 파일 하나를 올린다.
 * multipart boundary를 브라우저가 정하도록 Content-Type을 지정하지 않는다.
 *
 * @param kbId 선택한 KB ID
 * @param file 올릴 파일
 * @throws DocumentError 비정상 HTTP·네트워크 실패·시간 초과·형식 불일치
 */
export async function uploadDocument(kbId: number, file: File): Promise<UploadResult> {
  const form = new FormData();
  form.append('file', file);
  const { status, body } = await fetchJson(`/api/knowledge-bases/${kbId}/documents`, { method: 'POST', body: form }, UPLOAD_TIMEOUT_MS);
  const b = body as { documentId?: unknown; indexJobId?: unknown } | null;
  if (!isPositiveInt(b?.documentId)) throw new DocumentError('format');
  if (status === 200) return { kind: 'unchanged', documentId: b.documentId };
  if (status !== 202 || !isPositiveInt(b.indexJobId)) throw new DocumentError('format'); // 명세에 없는 2xx를 성공으로 보지 않는다
  return { kind: 'accepted', documentId: b.documentId, indexJobId: b.indexJobId };
}
