// ==================== Fish ====================

export type FishRarity = 'common' | 'rare' | 'epic' | 'legendary';
export type FishGrowthStage = 'egg' | 'fry' | 'juvenile' | 'adult' | 'large';
export type FishMood = 'happy' | 'normal' | 'bored';

export interface FishSpecies {
  id: string;
  name: string;
  scientificName: string;
  rarity: FishRarity;
  habitat: string;
  description: string;
  modelPath: string;
  thumbnailPath: string;
  baseGrowthTime: number; // seconds per stage
}

export interface Fish {
  id: string;
  speciesId: string;
  name: string;
  growthStage: FishGrowthStage;
  growthProgress: number; // 0-100 (last computed snapshot)
  mood: FishMood;
  feedCount: number; // total feeds received
  lastFedAt: number; // unix timestamp
  acquiredAt: number;
  stageStartedAt: number; // 현재 단계 진입 시각 (unix ms)
  growthBoostSeconds: number; // 먹이로 누적된 성장 가속 (초). 단계 승급 시 0으로 초기화
  position: { x: number; y: number; z: number };
  color?: string; // optional color override
  /** 마지막으로 짝짓기에 참여한 시각(unix ms). 없거나 0이면 쿨다운 없음(짝짓기 가능) */
  lastBredAt?: number;
}

// ==================== Egg ====================

export type EggTier = 'basic' | 'rare' | 'legendary';

export interface Egg {
  id: string;
  tier: EggTier;
  hatchDuration: number; // seconds
  startedAt: number; // unix timestamp, 0 if not started
  isHatching: boolean;
  /**
   * 번식(짝짓기)으로 생성된 알이면 부모 종 id. 부화 시 tier 풀 대신
   * 이 종(낮은 확률로 상위 등급) 을 추첨한다. 일반 알(상점/보상)은 undefined.
   */
  breedSpeciesId?: string;
}

// ==================== Tank ====================

export type TankEnvironment = 'coral_reef' | 'deep_sea' | 'korean_river' | 'amazon' | 'space';

export interface TankDecoration {
  id: string;
  type: 'plant' | 'rock' | 'driftwood' | 'ornament';
  modelId: string;
  position: { x: number; y: number; z: number };
  rotation: { x: number; y: number; z: number };
  scale: number;
}

export interface DecorationPreset {
  slot: number; // 0, 1, 2
  decorations: TankDecoration[];
  savedAt: number;
}

export interface Tank {
  id: string;
  name: string;
  environment: TankEnvironment;
  fish: Fish[];
  decorations: TankDecoration[];
  cleanliness: number; // 0-100
  /** 어항 조명(LED) ON 여부. 과거 lightMode('auto'|'day'|...) 문서에는 없음 → false 취급 */
  lightOn?: boolean;
  createdAt: number;
  updatedAt: number;
  decorationPresets?: DecorationPreset[];
  /** 마지막 청결도 감쇠 계산 시각(unix ms). 없으면 updatedAt fallback */
  lastCleanlinessTickAt?: number;
  /** 수조 수용량 레벨(0~3) → 마릿수 상한(8/12/16/20). 없으면 0 */
  capacityLevel?: number;
}

// ==================== User ====================

export interface User {
  id: string;
  displayName: string;
  email: string;
  photoURL?: string;
  pearl: number;
  starCoral: number;
  level: number;
  experience: number;
  loginStreak: number;
  lastLoginAt: number;
  createdAt: number;
  tanks: string[]; // tank IDs
  inventory: Egg[];
  /** 보관함(아쿠아 박스): 어느 수조에도 배치되지 않은 물고기 */
  fishInventory?: Fish[];
  collectedSpecies: string[]; // species IDs
  feedCountToday: number;
  lastFeedResetAt: number;
  /** 먹이 티켓 보유 수 — 무료 횟수 소진 후 1장씩 소비 */
  feedTickets?: number;
  /** 튜토리얼 진행도: 0=시작 전, 1~5=진행 중, -1=완료/스킵 */
  tutorialStep?: number;
  /** 데코 인벤토리: modelId → 보유 수량 */
  decorationInventory?: Record<string, number>;
  /** 청구 완료한 도감 마일스톤(%) 목록 — 1페이지(시작의 바다) 트랙 */
  claimedCompendiumMilestones?: number[];
  /** 청구 완료한 도감 마일스톤(%) 목록 — 2페이지(미지의 바다) 트랙 */
  claimedCompendiumMilestones2?: number[];
  /** 광고 보상 일일 카운터: type → { YYYYMMDD: 사용횟수 }. 남은 횟수 표시에 사용. */
  adWatchCounters?: Record<string, Record<string, number>>;
  /** 친구 코드(8자리). 처음 친구 탭을 열 때 서버가 발급한다. 초대 코드로도 쓴다 */
  friendCode?: string;
  /** 나를 초대한 사람 uid. 초대 코드를 넣은 뒤에만 있다 */
  invitedBy?: string;
  /** 내 초대로 들어온 사람 수 */
  inviteCount?: number;
}

// ==================== Friends ====================

/** 친구 목록·요청에 보이는 상대 정보 — 서버가 공개 필드만 골라 보낸다 */
export interface FriendProfile {
  uid: string;
  displayName: string;
  photoURL: string | null;
  level: number;
  /** 마지막으로 앱을 연 시각(ms). 0 이면 알 수 없음 */
  lastActiveAt: number;
  speciesCount: number;
  /** 친구가 된 시각, 요청이면 요청한 시각(ms) */
  since: number;
}

export interface FriendsOverview {
  friendCode: string;
  friends: FriendProfile[];
  /** 나에게 온 요청 */
  incoming: FriendProfile[];
  /** 내가 보낸 요청 */
  outgoing: FriendProfile[];
  /** 오늘(KST) 이미 수조를 들른 친구 uid — 다시 들르는 건 하루 방문 상한에 세지 않는다 */
  visitedToday: string[];
  visitLimit: number;
  /** 내가 차단한 사용자(최근 차단 순) */
  blocked: BlockedUser[];
  invite: InviteStatus;
}

export interface BlockedUser {
  uid: string;
  displayName: string;
  photoURL: string | null;
  blockedAt: number;
}

export interface InviteStatus {
  /** 내 초대로 들어온 사람 수 */
  count: number;
  /** 초대한 쪽이 보상을 받는 최대 인원 */
  rewardMax: number;
  /** 내가 아직 초대 코드를 넣을 수 있으면 그 마감 시각(ms), 아니면 0 */
  redeemDeadline: number;
}

/** 신고 사유 — 서버 REPORT_REASONS 와 같게 */
export type ReportReason = 'nickname' | 'harassment' | 'spam' | 'other';

/** 친구 수조 전환 버튼용 요약 */
export interface FriendTankSummary {
  id: string;
  name: string;
  environment: TankEnvironment;
  fishCount: number;
}

/** 친구마다 하루 1번씩 할 수 있는 것 */
export interface FriendInteractions {
  hearted: boolean;
  fed: boolean;
}

export interface FriendTankVisit {
  friend: Omit<FriendProfile, 'since'>;
  /** 지금 보고 있는 수조(꾸미기 프리셋 제외) */
  tank: Tank;
  tanks: FriendTankSummary[];
  today: FriendInteractions;
  /** 오늘 들른 서로 다른 친구 수 */
  visitsToday: number;
  visitLimit: number;
}

/** 내 수조에 다녀간 기록. 친구 한 명당 하루 한 줄이고, 하트·먹이는 한 시각이 없으면 0 */
export interface VisitLogEntry {
  id: string;
  visitor: Pick<FriendProfile, 'uid' | 'displayName' | 'photoURL'>;
  firstAt: number;
  heartedAt: number;
  fedAt: number;
}

// ==================== Shop ====================

export type ShopItemType = 'egg' | 'decoration' | 'star_coral_package' | 'subscription';

export interface ShopItem {
  id: string;
  type: ShopItemType;
  name: string;
  description: string;
  thumbnailPath: string;
  price: {
    currency: 'pearl' | 'star_coral' | 'krw';
    amount: number;
  };
  bonusAmount?: number;
  isLimitedTime?: boolean;
  expiresAt?: number;
}

// ==================== Navigation ====================

export type RootStackParamList = {
  Onboarding: undefined;
  Login: undefined;
  Main: undefined;
};

export type MainTabParamList = {
  Tank: undefined;
  Compendium: undefined;
  Shop: undefined;
  Friends: undefined;
  Settings: undefined;
};

export type TankStackParamList = {
  TankMain: undefined;
  Decoration: undefined;
  PhotoMode: undefined;
  FishDetail: { fishId: string };
};
