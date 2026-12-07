import { forwardRef, type FormEvent, type KeyboardEvent } from 'react';

type Props = {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (question: string) => void;
  /** 답변 준비 중·선택된 KB 없음 등 제출을 막아야 할 때 true. */
  busy: boolean;
  /** 입력창 위에 띄울 브라우저 저장 실패·불러오기 실패 안내. 없으면 null. */
  notice: string | null;
};

/**
 * 질문 입력창. Enter 전송, Shift+Enter 줄바꿈, 한글 조합 중 Enter 무시,
 * 공백만 입력·busy 상태에서는 제출하지 않는다.
 */
const Composer = forwardRef<HTMLTextAreaElement, Props>(function Composer({ value, onChange, onSubmit, busy, notice }, ref) {
  const question = value.trim();
  const disabled = busy || question === '';

  function submit(e?: FormEvent) {
    e?.preventDefault();
    if (!disabled) onSubmit(question);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  }

  return (
    <div className="compose-wrap">
      <div className="compose-width">
        {notice && <p className="storage-notice" role="alert">{notice}</p>}
        <form className="compose" onSubmit={submit}>
          <textarea
            ref={ref}
            aria-label="질문 입력"
            placeholder="문서에 대해 궁금한 점을 물어보세요"
            rows={1}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <button type="submit" className="send" aria-label="질문 보내기" disabled={disabled}>
            <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5m0 0-6 6m6-6 6 6" /></svg>
          </button>
        </form>
        <p className="compose-note">Enter 전송 · Shift+Enter 줄바꿈 · 현재 지식 공간의 문서만 참조하며 이전 대화는 답변에 전달되지 않습니다</p>
      </div>
    </div>
  );
});

export default Composer;
