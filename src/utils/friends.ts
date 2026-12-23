/** 서버 HttpsError 는 사용자에게 보여 줄 한국어 메시지를 담아 온다. 그 외는 일반 문구로. */
export function friendErrorMessage(err: unknown, fallback: string): string {
  const e = err as { code?: string; message?: string };
  // functions/ 접두 코드는 서버가 의도해 던진 에러 — 메시지를 그대로 보여 준다.
  if (e?.code?.startsWith('functions/') && e.code !== 'functions/internal' && e.message) return e.message;
  return fallback;
}
