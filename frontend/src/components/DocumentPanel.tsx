import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { DocumentError, listDocuments, uploadDocument, validateUploadFile, type KnowledgeBaseDocument } from '../api/documents';

/** 진행 중 문서가 있을 때 목록을 다시 읽는 주기. */
export const DOCUMENT_POLL_MS = 2_000;

type Notice = { kind: 'info' | 'error'; text: string };

const UPLOAD_ERRORS: Record<DocumentError['kind'], string> = {
  'bad-request': '파일을 확인해 주세요(.md, 20MB 이하, 경로·제어 문자가 없는 이름).',
  'not-found': '지식 공간을 찾을 수 없습니다.',
  conflict: '같은 이름의 문서를 처리 중입니다. 끝난 뒤 다시 올려 주세요.',
  server: '문서를 올리지 못했습니다. 잠시 후 다시 시도해 주세요.',
  network: '문서를 올리지 못했습니다. 네트워크 상태를 확인해 주세요.',
  format: '문서를 올리지 못했습니다. 잠시 후 다시 시도해 주세요.',
};

const FILE_ERRORS = {
  'not-markdown': '.md 파일만 올릴 수 있습니다.',
  empty: '빈 파일은 올릴 수 없습니다.',
  'too-large': '파일은 20MB 이하여야 합니다.',
};

const isActive = (status: string | null) => status === 'PENDING' || status === 'PROCESSING';
const inProgress = (d: KnowledgeBaseDocument) => isActive(d.indexStatus) || isActive(d.latestJobStatus);

/** 문서 상태 문구. INDEXED 문서의 최신본 작업은 구버전이 계속 검색된다는 뜻을 함께 알린다. */
function statusLabel(d: KnowledgeBaseDocument): string {
  if (d.indexStatus === 'INDEXED') {
    if (isActive(d.latestJobStatus)) return '색인됨 · 최신본 처리 중';
    return d.latestJobStatus === 'FAILED' ? '이전 버전 사용 중 · 최신본 실패' : '색인됨';
  }
  if (d.indexStatus === 'PENDING') return '대기 중';
  if (d.indexStatus === 'PROCESSING') return '색인 중';
  return '색인 실패';
}

function formatSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

/**
 * 선택한 KB의 문서 목록·업로드·색인 상태. App이 KB ID를 key로 렌더해 KB가 바뀌면 다시 만들어지므로, 상태·poll·늦은 응답이 다른 KB에 섞이지 않는다.
 * 진행 중 문서가 있으면 2초마다 목록을 다시 읽고, 없거나 목록 읽기가 실패하면(다시 시도로 재개) 멈춘다.
 * 올리는 중 KB를 바꾸면 업로드는 서버에서 계속되고 응답만 버린다. 돌아오면 목록에서 결과를 볼 수 있다.
 *
 * @param kbId 선택한 KB ID
 */
export default function DocumentPanel({ kbId }: { kbId: number }) {
  const [documents, setDocuments] = useState<KnowledgeBaseDocument[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const controllerRef = useRef<AbortController | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  /** 목록을 읽는다. 이전 요청·예약된 poll은 취소하므로 항상 마지막 요청의 응답만 반영한다. */
  function load() {
    clearTimeout(timerRef.current);
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    listDocuments(kbId, controller.signal).then(
      (loaded) => {
        if (controllerRef.current !== controller) return;
        setDocuments(loaded);
        setLoadFailed(false);
        if (loaded.some(inProgress)) timerRef.current = setTimeout(load, DOCUMENT_POLL_MS);
      },
      () => {
        if (controllerRef.current === controller) setLoadFailed(true);
      },
    );
  }

  useEffect(() => {
    mountedRef.current = true;
    load();
    return () => {
      mountedRef.current = false;
      clearTimeout(timerRef.current);
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, []);

  function onFileChosen(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ''; // 같은 파일을 다시 고를 수 있게 비운다
    if (!file) return;
    const problem = validateUploadFile(file);
    if (problem) {
      setNotice({ kind: 'error', text: FILE_ERRORS[problem] });
      return;
    }
    setUploading(true);
    setNotice(null);
    uploadDocument(kbId, file).then(
      (result) => {
        if (!mountedRef.current) return;
        setUploading(false);
        setNotice({
          kind: 'info',
          text: result.kind === 'accepted'
            ? `‘${file.name}’을 접수했습니다. 색인이 끝나면 질문에 사용됩니다.`
            : `‘${file.name}’은 내용이 같아 다시 색인하지 않았습니다.`,
        });
        load();
      },
      (err: unknown) => {
        if (!mountedRef.current) return;
        setUploading(false);
        setNotice({ kind: 'error', text: UPLOAD_ERRORS[err instanceof DocumentError ? err.kind : 'server'] });
      },
    );
  }

  return (
    <section className="documents" aria-label="이 지식 공간의 문서">
      <div className="documents-head">
        <h3 className="references-title">이 지식 공간의 문서</h3>
        <button type="button" className="upload-button" disabled={uploading} onClick={() => inputRef.current?.click()}>
          {uploading ? '올리는 중…' : '문서 올리기'}
        </button>
        <input ref={inputRef} type="file" accept=".md" hidden aria-label="업로드할 Markdown 파일" onChange={onFileChosen} />
      </div>
      <p className="documents-hint">.md 파일 하나씩, 20MB 이하. 같은 이름으로 올리면 최신본으로 교체합니다.</p>
      {notice && (
        <p className={`documents-notice ${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</p>
      )}
      {loadFailed && (
        <div className="documents-notice error" role="alert">
          문서 목록을 불러오지 못했습니다.
          <button type="button" className="kb-retry" onClick={load}>다시 시도</button>
        </div>
      )}
      {documents === null && !loadFailed && <p className="no-source" role="status">문서 목록을 불러오는 중…</p>}
      {documents?.length === 0 && <p className="no-source">아직 올린 문서가 없습니다. 문서가 없으면 질문에 근거 부족으로 답합니다.</p>}
      {documents !== null && documents.length > 0 && (
        <ul className="document-list" aria-live="polite">
          {documents.map((d) => {
            const failed = d.indexStatus === 'FAILED' || d.latestJobStatus === 'FAILED';
            return (
              <li className="document" key={d.documentId}>
                <b>{d.originalFilename}</b>
                <small>
                  문서 #{d.documentId}{d.fileSizeBytes !== null && ` · ${formatSize(d.fileSizeBytes)}`}
                </small>
                <span className={`document-status${failed ? ' failed' : inProgress(d) ? ' active' : ''}`}>{statusLabel(d)}</span>
                {failed && d.latestJobError && <small className="document-error">{d.latestJobError}</small>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
