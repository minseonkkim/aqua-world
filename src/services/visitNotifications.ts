import { getVisitLog, isCloudUser } from '@/services/firebase/functions';
import { loadUserTanks } from '@/services/firebase/firestore';
import { useNotificationStore } from '@/store/useNotificationStore';
import { useTankStore } from '@/store/useTankStore';
import { playSFX } from '@/services/audio';

const DAY_MS = 24 * 60 * 60 * 1000;
// 어디까지 알림함에 옮겨 담았는지(서버 시각). 이게 없으면 사용자가 지운 알림이 다음 동기화 때
// 다시 생긴다 — 알림함은 id 로만 중복을 거르기 때문.
const cursorKey = (uid: string) => `aw:visit-cursor:${uid}`;

interface PendingNotice {
  id: string;
  emoji: string;
  title: string;
  body: string;
  at: number;
}

/**
 * 친구가 내 수조에 다녀간 기록을 알림함으로 옮긴다. 앱을 열 때와 다시 앞으로 올 때 부른다.
 * 친구가 먹이를 줬으면 내 수조도 서버 상태로 다시 읽는다(물고기 기분·성장이 바뀌었으므로).
 */
export async function syncVisitNotifications(uid: string): Promise<void> {
  if (!isCloudUser()) return;
  const { visits, serverTime } = await getVisitLog();

  const stored = Number(localStorage.getItem(cursorKey(uid)));
  // 처음 동기화하는 기기는 최근 하루치만 — 2주치 기록이 한꺼번에 쏟아지지 않게.
  const cursor = stored > 0 ? stored : serverTime - DAY_MS;

  const pending: PendingNotice[] = [];
  let newest = cursor;
  let fed = false;
  for (const v of visits) {
    const name = v.visitor.displayName;
    if (v.firstAt > cursor) {
      pending.push({ id: `visit_${v.id}`, emoji: '👋', title: `${name}님이 놀러 왔어요`, body: '내 수조를 구경하고 갔어요', at: v.firstAt });
    }
    if (v.heartedAt > cursor) {
      pending.push({ id: `heart_${v.id}`, emoji: '❤️', title: `${name}님이 하트를 보냈어요`, body: '내 수조가 마음에 들었나 봐요', at: v.heartedAt });
    }
    if (v.fedAt > cursor) {
      fed = true;
      pending.push({ id: `feed_${v.id}`, emoji: '🍖', title: `${name}님이 먹이를 줬어요`, body: '물고기들이 신나서 조금 더 빨리 자라요', at: v.fedAt });
    }
    newest = Math.max(newest, v.firstAt, v.heartedAt, v.fedAt);
  }

  // 오래된 것부터 넣어야 알림함(최신이 맨 앞)에서 시간 순서가 맞는다.
  pending.sort((a, b) => a.at - b.at);
  const store = useNotificationStore.getState();
  let added = 0;
  for (const p of pending) {
    if (store.push({ id: p.id, type: 'visit', emoji: p.emoji, title: p.title, body: p.body }, { createdAt: p.at, silent: true })) {
      added++;
    }
  }
  if (added > 0) playSFX('notify');
  localStorage.setItem(cursorKey(uid), String(newest));

  if (fed) {
    // 친구 먹이는 서버에서 내 수조 문서를 바꾼다. 실시간 구독이 없으니 여기서 받아 온다.
    // 물고기만 갈아 끼운다 — 꾸미기 등 아직 저장 대기 중인 로컬 변경을 덮지 않게.
    const serverTanks = await loadUserTanks(uid);
    const { tanks, applyServerTank } = useTankStore.getState();
    for (const local of tanks) {
      const server = serverTanks.find(t => t.id === local.id);
      if (server) applyServerTank({ ...local, fish: server.fish });
    }
  }
}
