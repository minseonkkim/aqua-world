import { Share } from '@capacitor/share';
import { isNative } from '@/services/platform';

/** 서버 HttpsError 는 사용자에게 보여 줄 한국어 메시지를 담아 온다. 그 외는 일반 문구로. */
export function friendErrorMessage(err: unknown, fallback: string): string {
  const e = err as { code?: string; message?: string };
  // functions/ 접두 코드는 서버가 의도해 던진 에러 — 메시지를 그대로 보여 준다.
  if (e?.code?.startsWith('functions/') && e.code !== 'functions/internal' && e.message) return e.message;
  return fallback;
}

// Firebase 호스팅(public-hosting/invite.html)의 초대 안내 페이지. 앱이 없는 사람도 열 수 있어야
// 해서 앱 안 경로가 아니라 웹 주소로 보낸다. 도메인은 카카오 중계 페이지(platform.ts)와 같다.
const INVITE_PAGE_URL = 'https://aquaworld-bf2f4.web.app/invite.html';

export function inviteLink(code: string): string {
  return `${INVITE_PAGE_URL}?code=${encodeURIComponent(code)}`;
}

/**
 * 초대 링크 공유. 앱(Android WebView)에선 navigator.share 가 무반응이라 네이티브 공유 시트를,
 * 웹에선 Web Share API 를 쓰고, 둘 다 안 되면 클립보드에 복사한다.
 */
export async function shareInvite(code: string): Promise<'shared' | 'copied' | 'cancelled' | 'failed'> {
  const url = inviteLink(code);
  const text = `AquaWorld에서 같이 물고기 키워요 🐠\n가입하고 7일 안에 내 초대 코드 ${code} 를 넣으면 둘 다 희귀 알을 받아요!`;
  try {
    if (isNative()) {
      await Share.share({ title: 'AquaWorld 초대', text, url, dialogTitle: '친구 초대하기' });
      return 'shared';
    }
    if (typeof navigator.share === 'function') {
      await navigator.share({ title: 'AquaWorld 초대', text, url });
      return 'shared';
    }
  } catch (e) {
    // 공유 시트를 닫으면 플러그인/브라우저가 취소 에러를 던진다 — 실패로 보지 않는다.
    const msg = e instanceof Error ? `${e.name} ${e.message}`.toLowerCase() : '';
    if (msg.includes('cancel') || msg.includes('abort') || msg.includes('dismiss')) return 'cancelled';
    console.warn('shareInvite failed, falling back to clipboard', e);
  }
  try {
    await navigator.clipboard.writeText(`${text}\n${url}`);
    return 'copied';
  } catch {
    return 'failed';
  }
}
