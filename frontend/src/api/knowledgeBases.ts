/** 화면에 쓰는 Knowledge Base 항목. 문서 수는 서버가 집계하지 않으므로 없다. */
export type KnowledgeBase = {
  id: number;
  name: string;
  status: string;
};

/** 이름 최대 길이(앞뒤 공백 제거 후 JS 문자열 길이). 서버 검증(Java String 길이)과 같은 UTF-16 기준이다. */
export const KNOWLEDGE_BASE_NAME_MAX = 100;

/**
 * Knowledge Base API 실패 종류. 서버 응답 본문(오류 상세 등)은 담지 않는다.
 * - bad-request(400 또는 보내기 전 이름 검증 실패), server(그 외 비정상 HTTP), network(fetch 실패), format(성공 응답 형식 불일치)
 */
export class KnowledgeBaseError extends Error {
  constructor(readonly kind: 'bad-request' | 'server' | 'network' | 'format') {
    super(`knowledge base request failed: ${kind}`);
    this.name = 'KnowledgeBaseError';
  }
}

/**
 * 이름의 앞뒤 공백을 제거하고 1~100자인지 확인한다.
 *
 * @returns 유효하면 `{ name }`(공백 제거 후), 아니면 `{ error }`
 */
export function validateKnowledgeBaseName(raw: string): { name: string } | { error: 'empty' | 'too-long' } {
  const name = raw.trim();
  if (name === '') return { error: 'empty' };
  if (name.length > KNOWLEDGE_BASE_NAME_MAX) return { error: 'too-long' };
  return { name };
}

function parseKnowledgeBase(value: unknown): KnowledgeBase {
  const v = value as { id?: unknown; name?: unknown; status?: unknown } | null;
  if (!Number.isInteger(v?.id) || (v!.id as number) <= 0 || typeof v?.name !== 'string' || typeof v?.status !== 'string') {
    throw new KnowledgeBaseError('format');
  }
  return { id: v.id as number, name: v.name, status: v.status };
}

/** fetch 후 HTTP 상태를 오류 종류로 바꾸고 JSON 본문을 돌려준다. 취소되면 AbortError를 그대로 던진다. */
async function fetchJson(init: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch('/api/knowledge-bases', init);
  } catch (e) {
    if (init.signal?.aborted) throw e;
    throw new KnowledgeBaseError('network');
  }
  if (!response.ok) throw new KnowledgeBaseError(response.status === 400 ? 'bad-request' : 'server');
  try {
    return await response.json();
  } catch (e) {
    if (init.signal?.aborted) throw e;
    throw new KnowledgeBaseError('format');
  }
}

/**
 * 같은 출처 {@code GET /api/knowledge-bases}로 현재 사용자의 ACTIVE KB 목록을 서버 순서(최신 생성순) 그대로 가져온다.
 *
 * @throws KnowledgeBaseError 비정상 HTTP·네트워크 실패·응답 형식 불일치
 */
export async function listKnowledgeBases(signal?: AbortSignal): Promise<KnowledgeBase[]> {
  const body = await fetchJson({ method: 'GET', signal });
  if (!Array.isArray(body)) throw new KnowledgeBaseError('format');
  return body.map(parseKnowledgeBase);
}

/**
 * 같은 출처 {@code POST /api/knowledge-bases}로 KB를 만든다. 이름이 유효하지 않으면 요청하지 않는다.
 *
 * @param name 사용자가 입력한 이름(앞뒤 공백은 여기서 제거해 보낸다)
 * @returns 서버가 실제로 만든 KB(id·name·status). createdAt은 형식만 확인하고 화면에 쓰지 않는다.
 * @throws KnowledgeBaseError 이름 검증 실패·비정상 HTTP·네트워크 실패·응답 형식 불일치
 */
export async function createKnowledgeBase(name: string, signal?: AbortSignal): Promise<KnowledgeBase> {
  const valid = validateKnowledgeBaseName(name);
  if ('error' in valid) throw new KnowledgeBaseError('bad-request');
  const body = await fetchJson({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: valid.name }),
    signal,
  });
  if (typeof (body as { createdAt?: unknown } | null)?.createdAt !== 'string') throw new KnowledgeBaseError('format');
  return parseKnowledgeBase(body);
}
