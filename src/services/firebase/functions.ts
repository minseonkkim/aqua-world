import { httpsCallable } from 'firebase/functions';
import { functions } from './config';
import { useUserStore } from '@/store/useUserStore';
import { useTankStore } from '@/store/useTankStore';
import { syncServerClock } from '@/services/clock';
import {
  User, Tank, EggTier, Fish, FishGrowthStage, TankDecoration, DecorationPreset, TankEnvironment,
  FriendProfile, FriendsOverview, FriendTankVisit, FriendInteractions, VisitLogEntry, ReportReason,
} from '@/types';

/**
 * 모든 경제 연산은 서버(Cloud Functions)에서 실행된다.
 * 각 래퍼는 함수를 호출하고, 반환된 권위 상태(user/tank)를 스토어에 반영한다.
 */

export class FunctionsUnavailableError extends Error {
  constructor() {
    super('서버 함수를 사용할 수 없습니다 (게스트/오프라인 모드).');
    this.name = 'FunctionsUnavailableError';
  }
}

/**
 * 클라우드(서버 권위) 경로를 써야 하는지 여부.
 * 게스트 유저(guest_)와 미설정 환경은 기존 로컬 로직을 그대로 사용한다.
 */
export function isCloudUser(): boolean {
  const u = useUserStore.getState().user;
  return !!functions && !!u && !u.id.startsWith('guest_');
}

interface ServerResult {
  user: User;
  tank?: Tank;
  /** 서버가 응답을 만든 시각(ms). 클럭 오프셋 동기화에 사용. */
  serverTime?: number;
}

/**
 * 낙관적 UI 헬퍼.
 * 1) apply(): 로컬 상태를 즉시 변경해 화면이 바로 반응한다.
 * 2) server(): 백그라운드로 서버 호출 — 성공 시 권위 상태로 자동 재조정(setUser/applyServerTank).
 * 3) 실패 시 롤백 + onError.
 *
 * 롤백은 "호출 직전 스냅샷 복원"이라 그 사이 스토어가 다른 경로로 바뀌었으면(다른 서버 응답,
 * 30초 성장 틱, 동시에 진행 중인 다른 낙관적 연산) 그 변경까지 되돌려 버린다. 실제로 짝짓기
 * 직후 부화 시작을 누르면, 늦게 도착한 startHatching 실패가 먼저 반영된 breedFish 의 권위
 * 상태를 덮어써 서버가 모르는 유령 알이 고정됐다.
 *
 * 그래서 apply() 직후의 참조를 남겨 두고, 실패 시점에 참조가 그대로일 때만 복원한다. 스토어는
 * 전부 불변 갱신이라 참조가 달라졌다는 건 누군가 이미 덮어썼다는 뜻 — 그 경우 손대지 않고
 * 서버에서 권위 상태를 다시 받아 수렴시킨다.
 *
 * 반환값은 서버 왕복이 끝나면(성공·실패 모두) resolve 되는 Promise 다 — 절대 reject 하지 않는다.
 * 버튼 핸들러가 이걸 return 하면 useAsyncAction 이 응답이 올 때까지 재탭을 잠근다.
 */
export function optimistic(
  apply: () => void,
  server: () => Promise<unknown>,
  onError?: (err: unknown) => void,
): Promise<void> {
  const prevUser = useUserStore.getState().user;
  const prevTanks = useTankStore.getState().tanks;
  apply();
  const appliedUser = useUserStore.getState().user;
  const appliedTanks = useTankStore.getState().tanks;

  return server().then(
    () => undefined,
    (err) => {
      const userUntouched = useUserStore.getState().user === appliedUser;
      const tanksUntouched = useTankStore.getState().tanks === appliedTanks;
      if (userUntouched) useUserStore.getState().setUser(prevUser);
      if (tanksUntouched) useTankStore.getState().setTanks(prevTanks);
      // 되돌리지 못한 쪽엔 실패한 낙관적 변경이 남아 서버와 어긋난다 — 권위 상태로 수렴시킨다.
      if (!userUntouched || !tanksUntouched) void resyncFromServer();
      onError?.(err);
    },
  );
}

/**
 * 서버 권위 user/tank 를 다시 받아 로컬을 수렴시킨다 — 롤백이 안전하지 않았을 때의 회복 경로.
 * bootstrapUser 는 idempotent 하고 call() 이 응답을 스토어에 반영하므로 그대로 재사용한다.
 * 실패(오프라인 등)해도 무시 — 다음 서버 왕복이나 앱 재시작에서 어차피 수렴한다.
 */
let resyncInFlight = false;
async function resyncFromServer(): Promise<void> {
  if (resyncInFlight || !functions) return;
  resyncInFlight = true;
  try {
    await bootstrapUser();
  } catch {
    /* 비치명적 */
  } finally {
    resyncInFlight = false;
  }
}

function call<TData, TResult extends ServerResult>(name: string) {
  return async (data?: TData): Promise<TResult> => {
    if (!functions) throw new FunctionsUnavailableError();
    const fn = httpsCallable<TData, TResult>(functions, name);
    const res = await fn(data as TData);
    const result = res.data;
    if (typeof result.serverTime === 'number') syncServerClock(result.serverTime);
    if (result.user) {
      // tutorialStep / decorationInventory 는 클라 UI 권위 — 서버 응답의 stale 값으로 덮어쓰지 않는다.
      const prev = useUserStore.getState().user;
      const next = prev
        ? { ...result.user, tutorialStep: prev.tutorialStep, decorationInventory: prev.decorationInventory }
        : result.user;
      useUserStore.getState().setUser(next);
    }
    if (result.tank) useTankStore.getState().applyServerTank(result.tank);
    return result;
  };
}

// ─── 부트스트랩 / 보상 ──────────────────────────────────────────────────────

export const bootstrapUser = call<void, { user: User; tank?: Tank; created: boolean; serverTime: number }>(
  'bootstrapUser',
);

export interface DailyRewardPayload {
  user: User;
  reward: { type: 'pearl' | 'star_coral' | 'egg'; amount?: number; tier?: EggTier; day: number } | null;
}
export const claimDailyReward = call<void, DailyRewardPayload>('claimDailyReward');

// page: 도감 페이지(1-based). 미지정 시 서버가 1페이지(시작의 바다)로 처리 (구버전 호환)
export const claimMilestone = call<{ pct: number; page?: number }, { user: User; reward: unknown }>(
  'claimMilestone',
);

// ─── 상점 ───────────────────────────────────────────────────────────────────

export const purchaseEgg = call<{ tier: EggTier }, { user: User }>('purchaseEgg');
export const exchangePearl = call<{ pkgId: string }, { user: User }>('exchangePearl');
export const purchaseDecoration = call<{ modelId: string }, { user: User }>('purchaseDecoration');
export const purchaseFeedTicket = call<{ pkgId: string }, { user: User }>('purchaseFeedTicket');

// Star Coral 은 보상형 광고로만 지급된다(prepareAdReward/claimAdReward).
// 인앱결제와 영수증 검증(verifyStarCoralPurchase)은 서버에서 제거됨.

// ─── 부화 / 먹이 ────────────────────────────────────────────────────────────

export const sprinkleFeed = call<{ tankId: string }, { user: User; tank?: Tank }>('sprinkleFeed');

export const startHatching = call<{ eggId: string }, { user: User }>('startHatching');

export const hatchEgg = call<
  { eggId: string; tankId: string },
  { user: User; tank: Tank; speciesId: string; fish: Fish; storedInInventory?: boolean }
>('hatchEgg');

export const feedFish = call<
  { tankId: string; fishId: string },
  { user: User; tank: Tank; newStage: FishGrowthStage | null }
>('feedFish');

// ─── 번식(짝짓기) ────────────────────────────────────────────────────────────
// 같은 종 성어 2마리로 번식 알을 만든다. 서버가 Pearl 차감·부모 쿨다운·알 지급을 권위로 처리.
export const breedFish = call<
  { tankId: string; parentAId: string; parentBId: string },
  { user: User; tank: Tank }
>('breedFish');

// ─── 물고기 보관함 ↔ 수조 / 수조 확장 ───────────────────────────────────────

export const storeFish = call<{ tankId: string; fishId: string }, { user: User; tank: Tank }>(
  'storeFish',
);
export const placeFish = call<{ tankId: string; fishId: string }, { user: User; tank: Tank }>(
  'placeFish',
);
export const expandTankCapacity = call<{ tankId: string }, { user: User; tank: Tank }>(
  'expandTankCapacity',
);
// 추가 수조 구매 — 서버가 id 를 발급하므로 낙관적 적용 없이 응답(applyServerTank)을 기다린다
export const purchaseTank = call<void, { user: User; tank: Tank }>('purchaseTank');
export const cleanTank = call<{ tankId: string }, { user: User; tank: Tank }>('cleanTank');
export const reconcileFish = call<{ tankId: string }, { user: User; tank: Tank }>('reconcileFish');

// ─── 보상형 광고 ────────────────────────────────────────────────────────────
// prepareAdReward: 광고 노출 직전에 1회용 nonce 발급 (서버 권위)
// claimAdReward:   SSV 가 등록 안 됐거나 실패했을 때 클라가 직접 보상 청구 (폴백)
// nonce 는 양쪽에서 같은 1회용 키로 동작하므로 중복 지급 위험 없음.

export type AdRewardType = 'hatch_boost' | 'daily_double' | 'ad_star_coral';

export async function prepareAdReward(
  type: AdRewardType,
  payload: Record<string, unknown> = {},
): Promise<{ nonceId: string; ttlMs: number }> {
  if (!functions) throw new FunctionsUnavailableError();
  const fn = httpsCallable<{ type: AdRewardType; payload: Record<string, unknown> }, { nonceId: string; ttlMs: number }>(
    functions,
    'prepareAdReward',
  );
  const res = await fn({ type, payload });
  return res.data;
}

export const claimAdReward = call<{ nonceId: string }, { user: User; applied: unknown }>(
  'claimAdReward',
);

// ─── 수조 꾸미기 영속화 (데코 배치/조명/환경/프리셋) ─────────────────────────
// 클라가 활성 수조의 외형 전체 스냅샷을 보내면 서버가 decorationInventory 를 권위로
// 가감(배치=소비/삭제=환불)하고 저장한다. 응답의 tank 는 적용하지 않는다 — 디바운스
// 저장이 도는 동안 사용자가 만든 더 최신 낙관적 편집을 되돌리지 않기 위함.
// 대신 인벤토리만 서버 권위로 반영한다.
export interface TankCosmeticsPayload {
  tankId: string;
  decorations: TankDecoration[];
  decorationPresets: DecorationPreset[];
  lightOn: boolean;
  environment: TankEnvironment;
  cleanliness: number;
  lastCleanlinessTickAt?: number;
}
export async function saveTankCosmetics(data: TankCosmeticsPayload): Promise<void> {
  if (!functions) throw new FunctionsUnavailableError();
  const fn = httpsCallable<TankCosmeticsPayload, ServerResult>(functions, 'saveTankCosmetics');
  const res = await fn(data);
  if (typeof res.data.serverTime === 'number') syncServerClock(res.data.serverTime);
  // 데코 인벤토리만 서버 권위로 반영(진행 중인 낙관적 외형 편집은 덮어쓰지 않음).
  // 실제로 달라진 경우에만 setUser 해 불필요한 리렌더를 막는다.
  const prev = useUserStore.getState().user;
  if (prev && res.data.user) {
    const serverInv = res.data.user.decorationInventory ?? {};
    const localInv = prev.decorationInventory ?? {};
    if (JSON.stringify(serverInv) !== JSON.stringify(localInv)) {
      useUserStore.getState().setUser({ ...prev, decorationInventory: serverInv });
    }
  }
}

// ─── 튜토리얼 진행도 영속화 ──────────────────────────────────────────────────
// 완료/스킵(-1) 신호를 서버에 저장해 재설치(localStorage 소실) 후에도 다시 뜨지 않게 한다.
// 응답에 user/tank 가 없으므로 call 헬퍼(권위 상태 반영)를 쓰지 않고 직접 호출한다.
export async function syncTutorialStep(step: number): Promise<void> {
  if (!functions) throw new FunctionsUnavailableError();
  await httpsCallable<{ step: number }, { ok: boolean }>(functions, 'setTutorialStep')({ step });
}

// ─── 친구 ───────────────────────────────────────────────────────────────────
// 응답에 내 user/tank 가 없으므로 call 헬퍼(권위 상태 반영)를 쓰지 않는다.
// 서버 시각 동기화만 같이 해 둔다 — "n시간 전 접속" 계산이 기기 시계에 흔들리지 않게.

function callSocial<TData, TResult>(name: string) {
  return async (data?: TData): Promise<TResult> => {
    if (!functions) throw new FunctionsUnavailableError();
    const res = await httpsCallable<TData, TResult & { serverTime?: number }>(functions, name)(data as TData);
    if (typeof res.data.serverTime === 'number') syncServerClock(res.data.serverTime);
    return res.data;
  };
}

export const getFriends = callSocial<void, FriendsOverview>('getFriends');
export const sendFriendRequest = callSocial<
  { code: string },
  { status: 'pending' | 'accepted'; friend: FriendProfile }
>('sendFriendRequest');
export const acceptFriendRequest = callSocial<{ uid: string }, { ok: boolean }>('acceptFriendRequest');
/** 친구 삭제 · 받은 요청 거절 · 보낸 요청 취소 */
export const removeFriend = callSocial<{ uid: string }, { ok: boolean }>('removeFriend');
/** 친구 수조 보기(하루 방문 상한 적용). tankId 를 빼면 첫 수조 */
export const visitFriendTank = callSocial<{ uid: string; tankId?: string }, FriendTankVisit>('visitFriendTank');
/** 친구 수조에 하트 · 먹이(친구마다 하루 1번씩). 먹이를 주면 바뀐 수조가 같이 온다 */
export const friendInteract = callSocial<
  { uid: string; action: 'heart' | 'feed'; tankId?: string },
  { today: FriendInteractions; tank?: Tank }
>('friendInteract');
/** 내 수조에 다녀간 친구 기록(최신순) */
export const getVisitLog = callSocial<void, { visits: VisitLogEntry[]; serverTime: number }>('getVisitLog');
/** 친구 삭제 + 차단. report 를 주면 신고도 같이 남는다 */
export const blockUser = callSocial<
  { uid: string; report?: { reason: ReportReason; detail?: string } },
  { ok: boolean }
>('blockUser');
export const unblockUser = callSocial<{ uid: string }, { ok: boolean }>('unblockUser');
/** 초대 코드 넣기(가입 7일 안, 1번). 희귀 알이 들어간 내 user 를 스토어에 바로 반영한다 */
export const redeemInvite = call<
  { code: string },
  { user: User; friend: Omit<FriendProfile, 'since'>; friended: boolean; serverTime: number }
>('redeemInvite');

// ─── 회원 탈퇴 ─────────────────────────────────────────────────────────────
// 서버에서 user 문서 + 소유 tanks + Auth 계정까지 영구 삭제한다.
// 응답에 user/tank 가 없으므로 call 헬퍼를 쓰지 않고 직접 호출한다.

export async function deleteAccount(): Promise<void> {
  if (!functions) throw new FunctionsUnavailableError();
  await httpsCallable<void, { ok: boolean }>(functions, 'deleteAccount')();
}
