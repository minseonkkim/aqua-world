/**
 * AquaWorld 서버 권위 로직 (Cloud Functions v2, asia-northeast3).
 *
 * 원칙: 재화·아이템·뽑기 결과를 바꾸는 모든 연산은 여기(서버)에서만 실행한다.
 * 클라이언트는 요청만 보내고, Firestore 직접 쓰기는 보안 규칙으로 차단된다.
 * Admin SDK 는 보안 규칙을 우회하므로 실제 쓰기는 이 함수들만 가능하다.
 */
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { setGlobalOptions } = require("firebase-functions/v2");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const crypto = require("crypto");

// 카카오 REST API 키 — `firebase functions:secrets:set KAKAO_REST_API_KEY` 로 주입.
// 에뮬레이터에서는 functions/.env.local 의 KAKAO_REST_API_KEY 값을 사용한다.
const kakaoRestKey = defineSecret("KAKAO_REST_API_KEY");
// 카카오 콘솔 → 보안 → Client Secret 활성화 시 필수.
// `firebase functions:secrets:set KAKAO_CLIENT_SECRET` 로 주입.
const kakaoClientSecret = defineSecret("KAKAO_CLIENT_SECRET");
const admin = require("firebase-admin");
const { FieldValue } = require("firebase-admin/firestore");

const G = require("./gameData");
const { applyGrowthAdvance } = require("./growth");

admin.initializeApp();
const db = admin.firestore();

setGlobalOptions({ region: "asia-northeast3", maxInstances: 10 });

// 부화 완료 판정 유예(초). 클라 UI(serverNow)와 서버 사이의 경계 떨림을 흡수한다.
const HATCH_READY_GRACE_SECONDS = 2;

// ─── 헬퍼 ──────────────────────────────────────────────────────────────────

function requireAuth(request) {
  const uid = request.auth && request.auth.uid;
  if (!uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  return uid;
}

function genId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

// 일일 리셋(먹이/로그인 보상)은 KST(Asia/Seoul) 자정 기준. Cloud Functions 런타임은 UTC라
// 그냥 getDate() 를 쓰면 클라(브라우저 로컬 TZ)와 '날짜'가 어긋나 일일 카운터가 desync 된다.
// 한국은 DST 가 없어 고정 +9h 오프셋이 안전. 클라 src/utils/day.ts isNewDayKst 와 동일 규칙.
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
function isNewDay(lastMs, nowMs) {
  const a = new Date(lastMs + KST_OFFSET_MS);
  const b = new Date(nowMs + KST_OFFSET_MS);
  return (
    a.getUTCDate() !== b.getUTCDate() ||
    a.getUTCMonth() !== b.getUTCMonth() ||
    a.getUTCFullYear() !== b.getUTCFullYear()
  );
}

function makeEgg(tier) {
  return {
    id: genId("egg"),
    tier,
    hatchDuration: G.EGG_HATCH_TIME[tier],
    startedAt: 0,
    isHatching: false,
  };
}

function makeTutorialEgg() {
  return {
    id: genId("egg"),
    tier: "basic",
    hatchDuration: 10,
    startedAt: 0,
    isHatching: false,
  };
}

/**
 * 부화 중이고 아직 푸시를 보내지 않은 알들 중 가장 빠른 완료 시각(ms)을 반환.
 * 없으면 0. 스케줄러가 `nextHatchAt <= now` 로 효율적으로 조회하기 위한 인덱스 필드.
 */
function computeNextHatchAt(user) {
  let next = 0;
  for (const e of user.inventory || []) {
    if (!e.isHatching || e.hatchNotified) continue;
    const readyAt = e.startedAt + e.hatchDuration * 1000;
    if (next === 0 || readyAt < next) next = readyAt;
  }
  return next;
}

function rollSpecies(tier, collectedSpecies) {
  const rarityPool = G.RARITY_BY_EGG[tier];
  const rarity = rarityPool[Math.floor(Math.random() * rarityPool.length)];
  // 2세대 종은 1세대 도감 완성 전에는 나오지 않는다
  const pool = G.getGachaPool(rarity, collectedSpecies);
  return pool[Math.floor(Math.random() * pool.length)];
}

// ─── 번식(짝짓기) 헬퍼 ───
function speciesRarity(speciesId) {
  return (G.SPECIES[speciesId] && G.SPECIES[speciesId].rarity) || "common";
}

/** 번식 알 부화 종 추첨: 기본은 부모와 같은 종, 낮은 확률로 한 단계 상위 등급 풀에서. */
function rollBreedingSpecies(parentSpeciesId, collectedSpecies) {
  const upgraded = G.NEXT_RARITY[speciesRarity(parentSpeciesId)];
  if (upgraded && Math.random() < G.BREED_UPGRADE_RATE) {
    // 상위 등급 풀도 2세대 해금 여부를 따른다
    const pool = G.getGachaPool(upgraded, collectedSpecies);
    if (pool && pool.length) return pool[Math.floor(Math.random() * pool.length)];
  }
  return parentSpeciesId;
}

/** 번식 알 생성(부모 종 기억). tier 는 부모 등급으로 결정 → 부화 시간·외형. */
function makeBreedingEgg(parentSpeciesId) {
  const tier = G.BREED_EGG_TIER_BY_RARITY[speciesRarity(parentSpeciesId)];
  return {
    id: genId("egg"),
    tier,
    hatchDuration: G.EGG_HATCH_TIME[tier],
    startedAt: 0,
    isHatching: false,
    breedSpeciesId: parentSpeciesId,
  };
}

/** 성어 이상 + 쿨다운 종료 → 짝짓기 가능 */
function isBreedable(fish, now) {
  if (!G.BREEDABLE_STAGES.includes(fish.growthStage)) return false;
  const last = fish.lastBredAt || 0;
  if (!last) return true;
  return (now - last) / 1000 >= G.BREED_COOLDOWN_SECONDS;
}

/** 보상 1건을 user 객체(가변 복사본)에 적용 */
function applyReward(user, reward) {
  if (reward.type === "pearl") user.pearl += reward.amount;
  else if (reward.type === "star_coral") user.starCoral += reward.amount;
  else if (reward.type === "egg") user.inventory = [...user.inventory, makeEgg(reward.tier)];
}

const userRef = (uid) => db.doc(`users/${uid}`);
const tankRef = (tankId) => db.doc(`tanks/${tankId}`);

/**
 * 저장된 fish 들에 경과시간 성장을 반영한 목록. 승급이 없으면 원본 배열을 그대로 돌려준다.
 *
 * 성장은 stageStartedAt 기준 순수 함수(클라 src/utils/growth.ts 와 동일 구현)라, 읽는 시점에
 * 계산만 하면 클라의 30초 로컬 틱과 항상 같은 값이 나온다. 이걸 안 하면 저장된 stale 단계가
 * 응답에 실려 나가 applyServerTank 가 클라의 로컬 성장을 되돌리고, 30초 뒤 다시 올라가
 * 짝짓기 후보 목록(성어 이상 필터)이 깜빡인다. breedFish 의 성어 판정도 같은 이유로 stale 해진다.
 *
 * 여기서 쓰기는 하지 않는다(트랜잭션 read-before-write 유지). 순수 함수라 저장 여부와 무관하게
 * 같은 결과가 나오고, tank 를 쓰는 호출들이 자연히 영속화한다.
 */
function withGrownFish(fishList, now) {
  const list = fishList || [];
  let changed = false;
  const next = list.map((f) => {
    const advanced = applyGrowthAdvance(f, now);
    if (!advanced) return f;
    changed = true;
    return advanced;
  });
  return changed ? next : list;
}

/** tank 문서를 읽고 소유권을 검증. ownerId 는 Tank 타입에 없는 Firestore 전용 필드. */
async function readOwnedTank(tx, uid, tankId) {
  const snap = await tx.get(tankRef(tankId));
  if (!snap.exists) {
    logger.warn("readOwnedTank rejected: tank not found", { uid, tankId });
    throw new HttpsError("not-found", "수조를 찾을 수 없습니다.");
  }
  const data = snap.data();
  if (data.ownerId !== uid) {
    logger.warn("readOwnedTank rejected: owner mismatch", { uid, tankId, ownerId: data.ownerId });
    throw new HttpsError("permission-denied", "본인 수조가 아닙니다.");
  }
  return { ...data, fish: withGrownFish(data.fish, Date.now()) };
}

/** tank 에서 ownerId 제거(클라 Tank 타입과 일치) */
function stripTank(tankWithOwner) {
  const { ownerId, ...tank } = tankWithOwner;
  void ownerId;
  return tank;
}

/**
 * 유저 보유 수조들을 읽어 하루 무료 먹이 횟수를 계산.
 * 트랜잭션 규칙상 모든 read 는 write 이전에 호출해야 한다.
 */
async function userFeedMax(tx, uid, user) {
  const ids = Array.isArray(user.tanks) ? user.tanks : [];
  if (ids.length === 0) return G.FEED_BASE_PER_DAY;
  const levels = [];
  for (const id of ids) {
    const snap = await tx.get(tankRef(id));
    if (snap.exists && snap.data().ownerId === uid) {
      levels.push(snap.data().capacityLevel || 0);
    }
  }
  return G.computeFeedMaxPerDay(levels);
}

// ─── 신규 유저 부트스트랩 ────────────────────────────────────────────────────

exports.bootstrapUser = onCall(async (request) => {
  const uid = requireAuth(request);
  const uRef = userRef(uid);
  const existing = await uRef.get();
  if (existing.exists) {
    const data = existing.data();
    // 튜토리얼 알 미발급 계정에는 한 번 지급 (idempotent — 기존 유저 호환)
    if (!data.tutorialEggGranted) {
      data.inventory = [...(data.inventory || []), makeTutorialEgg()];
      data.tutorialEggGranted = true;
    }
    // 콜드스타트 = "유저가 앱을 열었다" 신호. 활동 시각을 갱신하고 복귀 알림 플래그를
    // 해제해 다음 휴면 시 다시 복귀 푸시를 받을 수 있게 한다. (notifyDormantUsers 참조)
    data.lastActiveAt = Date.now();
    data.reengageNotified = false;

    // 본인 소유 탱크를 항상 함께 반환한다. 클라가 탱크를 못 받으면 게스트 잔재인 공유 id
    // 'tank_default' 로 폴백해 다른 유저 탱크에 접근 → "본인 수조가 아닙니다" 가 났다.
    // 탱크가 없거나(과거 손상/고아 계정) 소유자 불일치면 본인 것으로 복구한다(idempotent).
    let tank = null;
    const firstTankId = (data.tanks || [])[0];
    if (firstTankId) {
      const tSnap = await tankRef(firstTankId).get();
      if (tSnap.exists && tSnap.data().ownerId === uid) {
        // readOwnedTank 와 동일하게 경과시간 성장을 반영해서 돌려준다 — 콜드스타트 직후
        // 클라가 stale 단계를 받아 성장이 되돌아 보이지 않도록.
        const tData = tSnap.data();
        tank = stripTank({ ...tData, fish: withGrownFish(tData.fish, Date.now()) });
      }
    }
    if (!tank) {
      const tankId = `tank_${uid}`;
      const recovered = {
        id: tankId, name: "나의 수조", environment: "coral_reef",
        fish: [], decorations: [], cleanliness: 100, lightOn: false,
        createdAt: Date.now(), updatedAt: Date.now(), ownerId: uid,
      };
      await tankRef(tankId).set(recovered, { merge: true });
      if (!(data.tanks || []).includes(tankId)) data.tanks = [...(data.tanks || []), tankId];
      tank = stripTank(recovered);
    }

    await uRef.set(data, { merge: true });
    return { user: data, tank, created: false, serverTime: Date.now() };
  }

  const now = Date.now();
  const auth = request.auth.token || {};
  const user = {
    id: uid,
    displayName: auth.name || "AquaWorld 유저",
    email: auth.email || "",
    pearl: G.START_PEARL,
    starCoral: G.START_STAR_CORAL,
    level: 1,
    experience: 0,
    loginStreak: 0,
    lastLoginAt: 0,
    createdAt: now,
    tanks: [],
    inventory: [makeTutorialEgg()],
    tutorialEggGranted: true,
    collectedSpecies: [],
    feedCountToday: 0,
    lastFeedResetAt: now,
    feedTickets: 0,
    tutorialStep: 0,
    lastActiveAt: now,
    reengageNotified: false,
  };
  if (auth.picture) user.photoURL = auth.picture;
  const tankId = `tank_${uid}`;
  const tank = {
    id: tankId,
    name: "나의 수조",
    environment: "coral_reef",
    fish: [],
    decorations: [],
    cleanliness: 100,
    lightOn: false,
    createdAt: now,
    updatedAt: now,
  };
  user.tanks = [tankId];

  const batch = db.batch();
  batch.set(uRef, user);
  batch.set(tankRef(tankId), { ...tank, ownerId: uid });
  await batch.commit();

  return { user, tank, created: true, serverTime: Date.now() };
});

// ─── 튜토리얼 진행도 영속화 ──────────────────────────────────────────────────
// 튜토리얼은 가입 직후 1회만 노출되어야 한다. 진행도(tutorialStep)는 평소 클라 UI 권위
// 필드라 서버에 동기화하지 않지만, 완료/스킵(-1) 신호만은 서버에 저장해 둔다.
// 그래야 앱을 삭제 후 재설치해(=localStorage 소실) bootstrapUser 가 기존 유저를 돌려줄 때
// stale 한 0 이 아니라 -1 을 받아 튜토리얼이 다시 뜨지 않는다.
exports.setTutorialStep = onCall(async (request) => {
  const uid = requireAuth(request);
  const step = request.data && request.data.step;
  if (typeof step !== "number" || !Number.isFinite(step)) {
    throw new HttpsError("invalid-argument", "step must be a number");
  }
  await userRef(uid).set({ tutorialStep: step }, { merge: true });
  return { ok: true, serverTime: Date.now() };
});

// ─── 일일 로그인 보상 ────────────────────────────────────────────────────────

exports.claimDailyReward = onCall(async (request) => {
  const uid = requireAuth(request);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef(uid));
    if (!snap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = snap.data();
    const now = Date.now();

    if (!isNewDay(user.lastLoginAt, now)) {
      return { user, reward: null };
    }
    const streak = (user.loginStreak % 7) + 1;
    const def = G.DAILY_LOGIN_REWARDS[streak - 1];
    applyReward(user, def);
    user.loginStreak = streak;
    user.lastLoginAt = now;

    tx.set(userRef(uid), user);
    return {
      user,
      reward: { type: def.type, amount: def.amount, tier: def.tier, day: streak },
    };
  });
});

// ─── 알 구매 ─────────────────────────────────────────────────────────────────

exports.purchaseEgg = onCall(async (request) => {
  const uid = requireAuth(request);
  const tier = request.data && request.data.tier;
  const def = G.EGG_PRICES[tier];
  if (!def) throw new HttpsError("invalid-argument", "잘못된 알 종류");

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef(uid));
    if (!snap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = snap.data();

    const field = def.currency === "pearl" ? "pearl" : "starCoral";
    if ((user[field] || 0) < def.price) {
      throw new HttpsError("failed-precondition", "재화가 부족합니다.");
    }
    user[field] -= def.price;
    user.inventory = [...user.inventory, makeEgg(tier)];

    tx.set(userRef(uid), user);
    return { user };
  });
});

// ─── 부화 시작 ───────────────────────────────────────────────────────────────

exports.startHatching = onCall(async (request) => {
  const uid = requireAuth(request);
  const eggId = request.data && request.data.eggId;
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef(uid));
    if (!snap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = snap.data();
    const egg = user.inventory.find((e) => e.id === eggId);
    if (!egg) throw new HttpsError("not-found", "알을 찾을 수 없습니다.");
    if (egg.isHatching) return { user };

    user.inventory = user.inventory.map((e) =>
      e.id === eggId ? { ...e, startedAt: Date.now(), isHatching: true, hatchNotified: false } : e
    );
    user.nextHatchAt = computeNextHatchAt(user);
    tx.set(userRef(uid), user);
    return { user };
  });
});

// ─── 부화 수확 (RNG + 물고기 생성 + 도감 등록) ───────────────────────────────

exports.hatchEgg = onCall(async (request) => {
  const uid = requireAuth(request);
  const eggId = request.data && request.data.eggId;
  const tankId = request.data && request.data.tankId;
  if (!tankId) throw new HttpsError("invalid-argument", "수조 ID 필요");

  return db.runTransaction(async (tx) => {
    const uSnap = await tx.get(userRef(uid));
    if (!uSnap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = uSnap.data();
    const tankData = await readOwnedTank(tx, uid, tankId);

    const egg = user.inventory.find((e) => e.id === eggId);
    if (!egg) {
      logger.warn("hatchEgg rejected: egg not found", {
        uid, eggId,
        inventoryIds: (user.inventory || []).map((e) => e.id),
      });
      throw new HttpsError("failed-precondition", "부화 중인 알이 아닙니다.");
    }
    if (!egg.isHatching) {
      logger.warn("hatchEgg rejected: not hatching", { uid, eggId, tier: egg.tier });
      throw new HttpsError("failed-precondition", "부화 중인 알이 아닙니다.");
    }
    // 클라 UI 가 serverNow() 로 완료를 판정하지만 편도 지연/세션 중 드리프트로 경계가 흔들릴 수
    // 있다. 2초 유예로 그 떨림을 흡수 — 치팅 이득은 없으면서 "UI 완료/서버 거절" 찰나를 막는다.
    const nowMs = Date.now();
    const elapsed = (nowMs - egg.startedAt) / 1000;
    if (elapsed < egg.hatchDuration - HATCH_READY_GRACE_SECONDS) {
      logger.warn("hatchEgg rejected: not ready", {
        uid, eggId, tier: egg.tier,
        elapsed, hatchDuration: egg.hatchDuration,
        shortBy: egg.hatchDuration - elapsed,
        startedAt: egg.startedAt, now: nowMs,
      });
      throw new HttpsError("failed-precondition", "아직 부화 중입니다.");
    }

    // ★ 종 추첨은 반드시 서버에서
    // 번식 알은 부모 종(낮은 확률로 상위 등급), 일반 알은 tier 풀에서 추첨
    const speciesId = egg.breedSpeciesId
      ? rollBreedingSpecies(egg.breedSpeciesId, user.collectedSpecies)
      : rollSpecies(egg.tier, user.collectedSpecies);
    const species = G.SPECIES[speciesId];
    const now = Date.now();
    const fish = {
      id: genId("fish"),
      speciesId,
      name: species ? species.name : "???",
      growthStage: "fry",
      growthProgress: 0,
      mood: "happy",
      feedCount: 0,
      lastFedAt: 0,
      acquiredAt: now,
      stageStartedAt: now,
      growthBoostSeconds: 0,
      position: {
        x: (Math.random() - 0.5) * 8,
        y: (Math.random() - 0.5) * 4,
        z: (Math.random() - 0.5) * 6,
      },
    };

    user.inventory = user.inventory.filter((e) => e.id !== eggId);
    user.nextHatchAt = computeNextHatchAt(user);
    if (!user.collectedSpecies.includes(speciesId)) {
      user.collectedSpecies = [...user.collectedSpecies, speciesId];
    }
    // 수조가 가득 차면 보관함으로, 아니면 수조에 바로 배치 (클라 TankPage.finalizeHatch 와 동일)
    const currentFish = tankData.fish || [];
    const full = currentFish.length >= G.getTankCapacity(tankData.capacityLevel);
    if (full) {
      user.fishInventory = [...(user.fishInventory || []), fish];
      tx.set(userRef(uid), user);
      return { user, tank: stripTank(tankData), speciesId, fish, storedInInventory: true };
    }

    const fishList = [...currentFish, fish];
    tx.set(userRef(uid), user);
    tx.set(tankRef(tankId), { ...tankData, fish: fishList, updatedAt: now });
    return { user, tank: stripTank({ ...tankData, fish: fishList, updatedAt: now }), speciesId, fish };
  });
});

// ─── 먹이 주기 (일일 제한 + 성장 가속 + 진주 보상) ──────────────────────────

exports.feedFish = onCall(async (request) => {
  const uid = requireAuth(request);
  const tankId = request.data && request.data.tankId;
  const fishId = request.data && request.data.fishId;
  if (!tankId || !fishId) throw new HttpsError("invalid-argument", "tankId/fishId 필요");

  return db.runTransaction(async (tx) => {
    const uSnap = await tx.get(userRef(uid));
    if (!uSnap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = uSnap.data();
    const tankData = await readOwnedTank(tx, uid, tankId);

    const target = (tankData.fish || []).find((f) => f.id === fishId);
    if (!target) throw new HttpsError("not-found", "물고기 없음");
    // large(최종 단계)도 먹일 수 있다 — 성장 가속은 무효지만 배고픔/기분에 반영된다.

    // 수조 규모 기반 무료 한도(모든 read 는 아래 write 이전에 수행)
    const feedMax = await userFeedMax(tx, uid, user);

    const now = Date.now();
    // 일일 먹이 제한 — 무료 우선, 소진 시 티켓 1장 소비
    const lastReset = user.lastFeedResetAt || 0;
    const newDay = isNewDay(lastReset, now);
    const count = newDay ? 0 : user.feedCountToday || 0;
    const useFree = count < feedMax;
    if (!useFree && (user.feedTickets || 0) <= 0) {
      throw new HttpsError("failed-precondition", "오늘 먹이 소진");
    }

    // 성장 가속 적용
    const boosted = {
      ...target,
      feedCount: (target.feedCount || 0) + 1,
      lastFedAt: now,
      mood: "happy",
      growthBoostSeconds: (target.growthBoostSeconds || 0) + G.FEED_GROWTH_BOOST_SECONDS,
    };
    const advanced = applyGrowthAdvance(boosted, now);
    const finalFish = advanced || boosted;
    const fishList = (tankData.fish || []).map((f) => (f.id === fishId ? finalFish : f));

    // 먹이는 수조를 오염시킨다 — 클라 contaminate() 와 동일하게 청결도를 감소(서버 권위).
    const cleanliness = Math.max(
      0,
      (typeof tankData.cleanliness === "number" ? tankData.cleanliness : 100) - G.CLEANLINESS_PER_FEED,
    );

    // 재화·카운트 갱신
    user.pearl = (user.pearl || 0) + G.FEED_PEARL_REWARD;
    if (useFree) {
      user.feedCountToday = count + 1;
    } else {
      user.feedTickets = (user.feedTickets || 0) - 1;
      user.feedCountToday = newDay ? 0 : user.feedCountToday || 0;
    }
    user.lastFeedResetAt = newDay ? now : lastReset;

    const newTank = { ...tankData, fish: fishList, cleanliness, updatedAt: now };
    tx.set(userRef(uid), user);
    tx.set(tankRef(tankId), newTank);
    return {
      user,
      tank: stripTank(newTank),
      newStage: advanced ? advanced.growthStage : null,
    };
  });
});

// ─── 번식(짝짓기) ────────────────────────────────────────────────────────────
// 같은 종 성어 2마리 → Pearl 차감 + 부모 쿨다운 + 번식 알 지급. 부모는 사라지지 않는다.
exports.breedFish = onCall(async (request) => {
  const uid = requireAuth(request);
  const tankId = request.data && request.data.tankId;
  const parentAId = request.data && request.data.parentAId;
  const parentBId = request.data && request.data.parentBId;
  if (!tankId || !parentAId || !parentBId) {
    throw new HttpsError("invalid-argument", "tankId/parentAId/parentBId 필요");
  }
  if (parentAId === parentBId) {
    throw new HttpsError("invalid-argument", "서로 다른 물고기를 골라야 합니다.");
  }

  return db.runTransaction(async (tx) => {
    const uSnap = await tx.get(userRef(uid));
    if (!uSnap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = uSnap.data();
    const tankData = await readOwnedTank(tx, uid, tankId);

    const fishList = tankData.fish || [];
    const a = fishList.find((f) => f.id === parentAId);
    const b = fishList.find((f) => f.id === parentBId);
    if (!a || !b) throw new HttpsError("not-found", "물고기를 찾을 수 없습니다.");
    if (a.speciesId !== b.speciesId) {
      throw new HttpsError("failed-precondition", "같은 종끼리만 짝지을 수 있습니다.");
    }
    const now = Date.now();
    if (!isBreedable(a, now) || !isBreedable(b, now)) {
      throw new HttpsError("failed-precondition", "성어 이상·쿨다운이 끝난 물고기만 가능합니다.");
    }
    if ((user.pearl || 0) < G.BREED_COST_PEARL) {
      throw new HttpsError("failed-precondition", "재화가 부족합니다.");
    }

    user.pearl -= G.BREED_COST_PEARL;
    user.inventory = [...user.inventory, makeBreedingEgg(a.speciesId)];

    const newFishList = fishList.map((f) =>
      f.id === parentAId || f.id === parentBId ? { ...f, lastBredAt: now } : f
    );
    const newTank = { ...tankData, fish: newFishList, updatedAt: now };

    tx.set(userRef(uid), user);
    tx.set(tankRef(tankId), newTank);
    return { user, tank: stripTank(newTank) };
  });
});

// ─── 물고기 보관함 ↔ 수조 이동 / 수조 확장 ──────────────────────────────────
// tank.fish 는 서버 소유(보안 규칙으로 클라 쓰기 차단)이므로 이동/확장은 반드시 서버에서.

/** 수조 → 보관함 */
exports.storeFish = onCall(async (request) => {
  const uid = requireAuth(request);
  const tankId = request.data && request.data.tankId;
  const fishId = request.data && request.data.fishId;
  if (!tankId || !fishId) throw new HttpsError("invalid-argument", "tankId/fishId 필요");

  return db.runTransaction(async (tx) => {
    const uSnap = await tx.get(userRef(uid));
    if (!uSnap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = uSnap.data();
    const tankData = await readOwnedTank(tx, uid, tankId);

    const target = (tankData.fish || []).find((f) => f.id === fishId);
    if (!target) throw new HttpsError("not-found", "물고기 없음");

    const now = Date.now();
    const fishList = (tankData.fish || []).filter((f) => f.id !== fishId);
    user.fishInventory = [...(user.fishInventory || []), target];

    tx.set(userRef(uid), user);
    tx.set(tankRef(tankId), { ...tankData, fish: fishList, updatedAt: now });
    return { user, tank: stripTank({ ...tankData, fish: fishList, updatedAt: now }) };
  });
});

/** 보관함 → 수조 (상한 검증) */
exports.placeFish = onCall(async (request) => {
  const uid = requireAuth(request);
  const tankId = request.data && request.data.tankId;
  const fishId = request.data && request.data.fishId;
  if (!tankId || !fishId) throw new HttpsError("invalid-argument", "tankId/fishId 필요");

  return db.runTransaction(async (tx) => {
    const uSnap = await tx.get(userRef(uid));
    if (!uSnap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = uSnap.data();
    const tankData = await readOwnedTank(tx, uid, tankId);

    const target = (user.fishInventory || []).find((f) => f.id === fishId);
    if (!target) throw new HttpsError("not-found", "보관함에 물고기 없음");

    const currentFish = tankData.fish || [];
    if (currentFish.length >= G.getTankCapacity(tankData.capacityLevel)) {
      throw new HttpsError("failed-precondition", "수조가 가득 찼습니다.");
    }

    const now = Date.now();
    const placed = {
      ...target,
      position: {
        x: (Math.random() - 0.5) * 8,
        y: (Math.random() - 0.5) * 4,
        z: (Math.random() - 0.5) * 6,
      },
    };
    user.fishInventory = (user.fishInventory || []).filter((f) => f.id !== fishId);
    const fishList = [...currentFish, placed];

    tx.set(userRef(uid), user);
    tx.set(tankRef(tankId), { ...tankData, fish: fishList, updatedAt: now });
    return { user, tank: stripTank({ ...tankData, fish: fishList, updatedAt: now }) };
  });
});

/** 수조 확장 (Pearl 차감 + capacityLevel +1) */
exports.expandTankCapacity = onCall(async (request) => {
  const uid = requireAuth(request);
  const tankId = request.data && request.data.tankId;
  if (!tankId) throw new HttpsError("invalid-argument", "tankId 필요");

  return db.runTransaction(async (tx) => {
    const uSnap = await tx.get(userRef(uid));
    if (!uSnap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = uSnap.data();
    const tankData = await readOwnedTank(tx, uid, tankId);

    const lvl = tankData.capacityLevel || 0;
    if (lvl >= G.TANK_MAX_CAPACITY_LEVEL) {
      throw new HttpsError("failed-precondition", "이미 최대 크기입니다.");
    }
    const cost = G.TANK_EXPAND_COST_PEARL[lvl];
    if ((user.pearl || 0) < cost) {
      throw new HttpsError("failed-precondition", "Pearl이 부족합니다.");
    }

    const now = Date.now();
    user.pearl = (user.pearl || 0) - cost;
    const newTank = { ...tankData, capacityLevel: lvl + 1, updatedAt: now };

    tx.set(userRef(uid), user);
    tx.set(tankRef(tankId), newTank);
    return { user, tank: stripTank(newTank) };
  });
});

/** 추가 수조 구매 (Pearl 차감 + tank 문서 생성 + user.tanks 등록) */
exports.purchaseTank = onCall(async (request) => {
  const uid = requireAuth(request);

  return db.runTransaction(async (tx) => {
    const uSnap = await tx.get(userRef(uid));
    if (!uSnap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = uSnap.data();

    const ids = Array.isArray(user.tanks) ? user.tanks : [];
    // 기본 수조가 없는 손상 계정은 bootstrapUser 의 복구 경로가 담당한다 — 여기서 만들면
    // 유료 구매가 무료 기본 수조를 대신하게 된다.
    if (ids.length === 0) {
      throw new HttpsError("failed-precondition", "기본 수조가 없습니다. 앱을 다시 실행해주세요.");
    }
    if (ids.length >= G.TANK_MAX_COUNT) {
      throw new HttpsError("failed-precondition", `수조는 최대 ${G.TANK_MAX_COUNT}개까지 보유할 수 있습니다.`);
    }
    const cost = G.TANK_PURCHASE_COST_PEARL[ids.length - 1];
    if ((user.pearl || 0) < cost) {
      throw new HttpsError("failed-precondition", "Pearl이 부족합니다.");
    }

    const now = Date.now();
    // 첫 수조는 uid 고정 id(tank_${uid})지만 2개째부터는 겹치므로 유일 id 를 발급한다
    const tankId = genId("tank");
    const tank = {
      id: tankId,
      name: `수조 ${ids.length + 1}`,
      environment: "coral_reef",
      fish: [],
      decorations: [],
      cleanliness: 100,
      lightOn: false,
      createdAt: now,
      updatedAt: now,
    };
    user.pearl = (user.pearl || 0) - cost;
    user.tanks = [...ids, tankId];

    tx.set(userRef(uid), user);
    tx.set(tankRef(tankId), { ...tank, ownerId: uid });
    return { user, tank };
  });
});

/** 수조 청소 (Pearl 차감 + 청결도 100) */
exports.cleanTank = onCall(async (request) => {
  const uid = requireAuth(request);
  const tankId = request.data && request.data.tankId;
  if (!tankId) throw new HttpsError("invalid-argument", "tankId 필요");

  return db.runTransaction(async (tx) => {
    const uSnap = await tx.get(userRef(uid));
    if (!uSnap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = uSnap.data();
    const tankData = await readOwnedTank(tx, uid, tankId);

    // 서버는 청결도 감쇠·먹이 오염을 추적하지 않아(항상 100으로만 기록) 더러움의 권위가 없다.
    // 따라서 '이미 깨끗' 판단은 클라(로컬 감쇠+오염을 아는 쪽, TankPage 의 >=95 가드)에 맡기고,
    // 서버 청소는 멱등하게 실행만 한다. 과거엔 여기서 >=95 로 거절해 정상 청소가 막혔다.
    const cost = G.CLEAN_TANK_COST_PEARL;
    if ((user.pearl || 0) < cost) {
      logger.warn("cleanTank rejected: insufficient pearl", { uid, tankId, pearl: user.pearl, cost });
      throw new HttpsError("failed-precondition", "Pearl이 부족합니다.");
    }

    const now = Date.now();
    user.pearl = (user.pearl || 0) - cost;
    const newTank = { ...tankData, cleanliness: 100, lastCleanlinessTickAt: now, updatedAt: now };

    tx.set(userRef(uid), user);
    tx.set(tankRef(tankId), newTank);
    return { user, tank: stripTank(newTank) };
  });
});

/**
 * 데이터 정합성 보정 (idempotent). 과거 클라-only 이동 로직으로 생긴 손상 복구용:
 *  1) 수조 내 중복 물고기 id 제거
 *  2) 보관함에서 수조에 이미 있는 물고기 / 보관함 내 중복 제거
 *  3) 수조 상한 초과분을 보관함으로 이동
 * 변경이 있을 때만 기록한다. 로그인 시 1회 호출.
 */
exports.reconcileFish = onCall(async (request) => {
  const uid = requireAuth(request);
  const tankId = request.data && request.data.tankId;
  if (!tankId) throw new HttpsError("invalid-argument", "tankId 필요");

  return db.runTransaction(async (tx) => {
    const uSnap = await tx.get(userRef(uid));
    if (!uSnap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = uSnap.data();
    const tankData = await readOwnedTank(tx, uid, tankId);

    const origTank = tankData.fish || [];
    const origInv = user.fishInventory || [];

    // 1) 수조 내 중복 id 제거
    const seen = new Set();
    let tankFish = origTank.filter((f) => {
      if (seen.has(f.id)) return false;
      seen.add(f.id);
      return true;
    });
    // 2) 보관함: 수조에 이미 있는 물고기 + 보관함 내 중복 제거
    const tankIds = new Set(tankFish.map((f) => f.id));
    const invSeen = new Set();
    let inventory = origInv.filter((f) => {
      if (tankIds.has(f.id) || invSeen.has(f.id)) return false;
      invSeen.add(f.id);
      return true;
    });
    // 3) 상한 초과분을 보관함으로 이동
    const cap = G.getTankCapacity(tankData.capacityLevel);
    if (tankFish.length > cap) {
      inventory = [...inventory, ...tankFish.slice(cap)];
      tankFish = tankFish.slice(0, cap);
    }

    const before = JSON.stringify([origTank.map((f) => f.id), origInv.map((f) => f.id)]);
    const after = JSON.stringify([tankFish.map((f) => f.id), inventory.map((f) => f.id)]);
    if (before === after) {
      return { user, tank: stripTank(tankData) };
    }

    const now = Date.now();
    user.fishInventory = inventory;
    tx.set(userRef(uid), user);
    tx.set(tankRef(tankId), { ...tankData, fish: tankFish, updatedAt: now });
    return { user, tank: stripTank({ ...tankData, fish: tankFish, updatedAt: now }) };
  });
});

// ─── 먹이 뿌리기 (수조 전체 물고기 배고픔 해소 + 일일 제한 + 진주 보상) ────────

exports.sprinkleFeed = onCall(async (request) => {
  const uid = requireAuth(request);
  const tankId = request.data && request.data.tankId;
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef(uid));
    if (!snap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = snap.data();
    // 모든 read 는 write 이전에. 대상 수조(있으면)와 한도 계산용 수조들을 먼저 읽는다.
    const tankData = tankId ? await readOwnedTank(tx, uid, tankId) : null;
    const feedMax = await userFeedMax(tx, uid, user);

    const now = Date.now();
    const lastReset = user.lastFeedResetAt || 0;
    const newDay = isNewDay(lastReset, now);
    const count = newDay ? 0 : user.feedCountToday || 0;
    const useFree = count < feedMax;
    if (!useFree && (user.feedTickets || 0) <= 0) {
      throw new HttpsError("failed-precondition", "오늘 먹이 소진");
    }

    user.pearl = (user.pearl || 0) + G.FEED_PEARL_REWARD;
    if (useFree) {
      user.feedCountToday = count + 1;
    } else {
      user.feedTickets = (user.feedTickets || 0) - 1;
      user.feedCountToday = newDay ? 0 : user.feedCountToday || 0;
    }
    user.lastFeedResetAt = newDay ? now : lastReset;
    tx.set(userRef(uid), user);

    // 뿌리기는 수조 전체를 먹인다 — 모든 물고기 배고픔 해소(성장 가속은 개별 먹이주기 전용).
    if (tankData) {
      const fedFish = (tankData.fish || []).map((f) => ({
        ...f,
        lastFedAt: now,
        mood: "happy",
        feedCount: (f.feedCount || 0) + 1,
      }));
      // 먹이는 수조를 오염시킨다 — 클라 contaminate() 와 동일하게 청결도 감소(서버 권위).
      const cleanliness = Math.max(
        0,
        (typeof tankData.cleanliness === "number" ? tankData.cleanliness : 100) - G.CLEANLINESS_PER_FEED,
      );
      const newTank = { ...tankData, fish: fedFish, cleanliness, updatedAt: now };
      tx.set(tankRef(tankId), newTank);
      return { user, tank: stripTank(newTank) };
    }
    return { user };
  });
});

// ─── Star Coral → Pearl 환전 ────────────────────────────────────────────────

exports.exchangePearl = onCall(async (request) => {
  const uid = requireAuth(request);
  const pkgId = request.data && request.data.pkgId;
  const pkg = G.PEARL_PACKAGES[pkgId];
  if (!pkg) throw new HttpsError("invalid-argument", "잘못된 패키지");

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef(uid));
    if (!snap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = snap.data();
    if ((user.starCoral || 0) < pkg.starCoral) {
      throw new HttpsError("failed-precondition", "Star Coral 부족");
    }
    user.starCoral -= pkg.starCoral;
    user.pearl = (user.pearl || 0) + pkg.pearl + pkg.bonus;
    tx.set(userRef(uid), user);
    return { user };
  });
});

// ─── Star Coral 구매 (폐기됨) ────────────────────────────────────────────────
//
// Star Coral 은 보상형 광고로만 지급된다(prepareAdReward/claimAdReward). 인앱결제와
// 그 영수증 검증(verifyStarCoralPurchase)은 제거했다 — 되살릴 일이 생기면 새로 쓴다.
// 이 스텁만 남겨 구버전 클라이언트가 호출했을 때 명확한 안내를 돌려준다.
exports.purchaseStarCoral = onCall(async () => {
  throw new HttpsError(
    "failed-precondition",
    "결제 방식이 변경되었습니다. 앱을 최신 버전으로 업데이트해 주세요.",
  );
});

// ─── 데코 구매 (진주 차감만 서버 검증; 인벤토리 소비/배치는 Phase 2) ────────

exports.purchaseDecoration = onCall(async (request) => {
  const uid = requireAuth(request);
  const modelId = request.data && request.data.modelId;
  const price = G.DECORATION_PRICES[modelId];
  if (price == null) throw new HttpsError("invalid-argument", "잘못된 데코");

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef(uid));
    if (!snap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = snap.data();
    if ((user.pearl || 0) < price) throw new HttpsError("failed-precondition", "Pearl 부족");
    user.pearl -= price;
    const inv = { ...(user.decorationInventory || {}) };
    inv[modelId] = (inv[modelId] || 0) + 1;
    user.decorationInventory = inv;
    tx.set(userRef(uid), user);
    return { user };
  });
});

// ─── 수조 꾸미기 저장 (데코 배치/이동/삭제 + 조명/환경/프리셋) ─────────────────
// 외형이지만 데코 배치는 구매한 decorationInventory 를 소비하므로 서버가 권위로 관리한다.
// 클라가 '현재 수조 외형 전체 스냅샷'을 보내면, 서버는 기존 저장본과의 modelId 증감(delta)을
// 계산해 인벤토리를 가감한다(증가분=소비, 감소분=환불). 전체 스냅샷 방식이라 호출이 디바운스로
// 합쳐지거나 순서가 바뀌어도 항상 같은 상태로 수렴한다.

const VALID_ENVIRONMENTS = new Set(["coral_reef", "deep_sea", "korean_river", "amazon", "space"]);
const VALID_DECO_TYPES = new Set(["plant", "rock", "driftwood", "ornament"]);
const MAX_DECORATIONS_PER_TANK = 60;
const MAX_PRESET_SLOTS = 3;

function finiteNum(v, fallback = 0) {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/** 클라가 보낸 데코 1건을 정제. 미지의 modelId 는 null 반환(거부). */
function sanitizeDecoration(d) {
  if (!d || typeof d !== "object") return null;
  if (G.DECORATION_PRICES[d.modelId] == null) return null;
  const p = d.position || {};
  const r = d.rotation || {};
  return {
    id: typeof d.id === "string" && d.id ? d.id : genId("deco"),
    type: VALID_DECO_TYPES.has(d.type) ? d.type : "ornament",
    modelId: d.modelId,
    position: { x: finiteNum(p.x), y: finiteNum(p.y), z: finiteNum(p.z) },
    rotation: { x: finiteNum(r.x), y: finiteNum(r.y), z: finiteNum(r.z) },
    scale: Math.max(0.2, Math.min(3, finiteNum(d.scale, 1))),
  };
}

function modelCounts(list) {
  const m = {};
  for (const d of list || []) m[d.modelId] = (m[d.modelId] || 0) + 1;
  return m;
}

exports.saveTankCosmetics = onCall(async (request) => {
  const uid = requireAuth(request);
  const data = request.data || {};
  const tankId = data.tankId;
  if (!tankId) throw new HttpsError("invalid-argument", "tankId 필요");

  // 입력 정제는 트랜잭션 밖에서 먼저 (트랜잭션은 재시도될 수 있으므로 가볍게 유지).
  const rawDecos = Array.isArray(data.decorations) ? data.decorations : [];
  if (rawDecos.length > MAX_DECORATIONS_PER_TANK) {
    throw new HttpsError("invalid-argument", "데코가 너무 많습니다.");
  }
  const newDecos = rawDecos.map(sanitizeDecoration).filter(Boolean);

  const rawPresets = Array.isArray(data.decorationPresets) ? data.decorationPresets : [];
  const presets = rawPresets.slice(0, MAX_PRESET_SLOTS).map((p) => ({
    slot: Math.max(0, Math.min(MAX_PRESET_SLOTS - 1, Math.floor(finiteNum(p && p.slot)))),
    decorations: (Array.isArray(p && p.decorations) ? p.decorations : [])
      .slice(0, MAX_DECORATIONS_PER_TANK)
      .map(sanitizeDecoration)
      .filter(Boolean),
    savedAt: finiteNum(p && p.savedAt) || Date.now(),
  }));

  // 조명 ON/OFF. 구버전 클라의 lightMode('auto'|'day'|...)는 더 이상 받지 않는다(무시).
  const lightOn = typeof data.lightOn === "boolean" ? data.lightOn : undefined;
  const environment = VALID_ENVIRONMENTS.has(data.environment) ? data.environment : undefined;
  // 청결도는 클라가 감쇠/오염을 계산하는 클라 권위 필드(서버는 감쇠 모델이 없음).
  // 그대로 저장한다(기존 클라 직접쓰기와 동일 신뢰 수준). 청소(100 복구)는 cleanTank 가
  // Pearl 을 받고 처리하므로, 여기서 raise 를 막아도 청소-동시성에서 되레 청소가 씹힐 수 있어
  // last-write-wins(passthrough)로 둔다.
  const cleanliness =
    typeof data.cleanliness === "number" && Number.isFinite(data.cleanliness)
      ? Math.max(0, Math.min(100, data.cleanliness))
      : undefined;
  const lastCleanlinessTickAt =
    typeof data.lastCleanlinessTickAt === "number" && Number.isFinite(data.lastCleanlinessTickAt)
      ? data.lastCleanlinessTickAt
      : undefined;

  return db.runTransaction(async (tx) => {
    const uSnap = await tx.get(userRef(uid));
    if (!uSnap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = uSnap.data();
    const tankData = await readOwnedTank(tx, uid, tankId);

    // 인벤토리 delta: (새 배치 - 기존 저장 배치) 만큼 소비(>0)/환불(<0).
    const oldCounts = modelCounts(tankData.decorations);
    const newCounts = modelCounts(newDecos);
    const inv = { ...(user.decorationInventory || {}) };
    const models = new Set([...Object.keys(oldCounts), ...Object.keys(newCounts)]);
    for (const modelId of models) {
      const delta = (newCounts[modelId] || 0) - (oldCounts[modelId] || 0);
      if (delta === 0) continue;
      const have = inv[modelId] || 0;
      if (delta > 0 && have < delta) {
        throw new HttpsError("failed-precondition", "데코 인벤토리가 부족합니다.");
      }
      const next = have - delta; // delta>0 → 소비, delta<0 → 환불
      if (next > 0) inv[modelId] = next;
      else delete inv[modelId];
    }

    const now = Date.now();
    user.decorationInventory = inv;
    const newTank = {
      ...tankData,
      decorations: newDecos,
      decorationPresets: presets,
      updatedAt: now,
    };
    if (lightOn !== undefined) newTank.lightOn = lightOn;
    if (environment) newTank.environment = environment;
    if (cleanliness !== undefined) newTank.cleanliness = cleanliness;
    if (lastCleanlinessTickAt !== undefined) newTank.lastCleanlinessTickAt = lastCleanlinessTickAt;

    tx.set(userRef(uid), user);
    tx.set(tankRef(tankId), newTank);
    return { user, tank: stripTank(newTank) };
  });
});

// ─── 먹이 티켓 구매 (Pearl 차감 + feedTickets 증가) ──────────────────────────

exports.purchaseFeedTicket = onCall(async (request) => {
  const uid = requireAuth(request);
  const pkgId = request.data && request.data.pkgId;
  const pkg = G.FEED_TICKET_PACKAGES[pkgId];
  if (!pkg) throw new HttpsError("invalid-argument", "잘못된 패키지");

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef(uid));
    if (!snap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = snap.data();
    if ((user.pearl || 0) < pkg.price) throw new HttpsError("failed-precondition", "Pearl 부족");
    user.pearl -= pkg.price;
    user.feedTickets = (user.feedTickets || 0) + pkg.amount;
    tx.set(userRef(uid), user);
    return { user };
  });
});

// ─── 도감 마일스톤 청구 ──────────────────────────────────────────────────────

exports.claimMilestone = onCall(async (request) => {
  const uid = requireAuth(request);
  const pct = request.data && request.data.pct;
  // 도감 페이지(1-based). 구버전 클라는 page 없이 호출 → 1페이지(시작의 바다).
  // 페이지별로 보상 테이블·청구 기록·진행도 계산이 모두 독립이다.
  const page = (request.data && request.data.page) || 1;
  if (page !== 1 && page !== 2) throw new HttpsError("invalid-argument", "잘못된 페이지");
  const rewards = page === 2 ? G.COMPENDIUM_REWARDS_PAGE2 : G.COMPENDIUM_REWARDS;
  const reward = rewards[pct];
  if (!reward) throw new HttpsError("invalid-argument", "잘못된 마일스톤");
  const claimedField = page === 2 ? "claimedCompendiumMilestones2" : "claimedCompendiumMilestones";
  const pageSpeciesIds = page === 2 ? G.GEN2_SPECIES_IDS : G.GEN1_SPECIES_IDS;

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef(uid));
    if (!snap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = snap.data();
    const claimed = user[claimedField] || [];
    if (claimed.includes(pct)) throw new HttpsError("failed-precondition", "이미 청구함");

    // ★ 해당 페이지 진행도를 서버 데이터로 재계산
    const collected = user.collectedSpecies || [];
    const pageCollected = pageSpeciesIds.filter((id) => collected.includes(id)).length;
    const actualPct = Math.floor((pageCollected / pageSpeciesIds.length) * 100);
    if (actualPct < pct) throw new HttpsError("failed-precondition", "조건 미달");

    applyReward(user, reward);
    user[claimedField] = [...claimed, pct];
    tx.set(userRef(uid), user);
    return { user, reward };
  });
});

// ─── 카카오 로그인 (authorization code → Firebase Custom Token) ────────────
// Firebase Auth 는 카카오를 기본 제공자로 지원하지 않으므로,
// 1) 클라가 Kakao.Auth.authorize() 리다이렉트로 받은 `code` 를 보내면
// 2) 서버가 https://kauth.kakao.com/oauth/token 으로 access_token 을 교환하고
// 3) /v2/user/me 로 프로필을 조회한 뒤 uid = `kakao:${kakaoId}` 로 Auth 유저를 upsert
// 4) Custom Token 을 발급해서 돌려준다. 클라는 signInWithCustomToken 으로 진입.

exports.kakaoSignIn = onCall(
  { secrets: [kakaoRestKey, kakaoClientSecret] },
  async (request) => {
  const code = request.data && request.data.code;
  const redirectUri = request.data && request.data.redirectUri;
  if (!code || typeof code !== "string") {
    throw new HttpsError("invalid-argument", "code 필요");
  }
  if (!redirectUri || typeof redirectUri !== "string") {
    throw new HttpsError("invalid-argument", "redirectUri 필요");
  }
  const restKey = kakaoRestKey.value();
  if (!restKey) {
    throw new HttpsError(
      "failed-precondition",
      "KAKAO_REST_API_KEY 시크릿이 설정되지 않았습니다.",
    );
  }
  // client_secret 은 카카오 콘솔 설정에 따라 선택. 미설정이면 빈 문자열.
  const clientSecret = kakaoClientSecret.value();

  // 1. authorization code → access_token 교환
  let accessToken;
  try {
    const tokenParams = {
      grant_type: "authorization_code",
      client_id: restKey,
      redirect_uri: redirectUri,
      code,
    };
    if (clientSecret) tokenParams.client_secret = clientSecret;
    const tokenRes = await fetch("https://kauth.kakao.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(tokenParams).toString(),
    });
    const tokenBody = await tokenRes.json();
    if (!tokenRes.ok) {
      throw new HttpsError(
        "unauthenticated",
        `카카오 토큰 교환 실패: ${tokenBody.error_description || tokenBody.error || tokenRes.status}`,
      );
    }
    accessToken = tokenBody.access_token;
  } catch (err) {
    if (err instanceof HttpsError) throw err;
    throw new HttpsError("internal", `카카오 토큰 교환 호출 실패: ${err.message || err}`);
  }

  // 2. 카카오 프로필 조회
  let profile;
  try {
    const res = await fetch("https://kapi.kakao.com/v2/user/me", {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      throw new HttpsError("unauthenticated", `카카오 프로필 조회 실패 (HTTP ${res.status})`);
    }
    profile = await res.json();
  } catch (err) {
    if (err instanceof HttpsError) throw err;
    throw new HttpsError("internal", `카카오 API 호출 실패: ${err.message || err}`);
  }

  const kakaoId = profile && profile.id;
  if (!kakaoId) {
    throw new HttpsError("unauthenticated", "카카오 프로필을 가져올 수 없습니다.");
  }

  const uid = `kakao:${kakaoId}`;
  const kakaoAccount = profile.kakao_account || {};
  const profileInfo = kakaoAccount.profile || {};
  const displayName = profileInfo.nickname || "카카오 유저";
  const photoURL = profileInfo.profile_image_url || undefined;
  // 이메일은 카카오 사업자 검수 후에만 받을 수 있어 없을 수 있음
  const email = kakaoAccount.email || undefined;

  // 3. Firebase Auth 사용자 upsert (StrictMode/연타 동시 호출 시 createUser 가 경쟁할 수 있어 보호)
  const updateFields = { displayName };
  if (photoURL) updateFields.photoURL = photoURL;
  if (email) updateFields.email = email;
  try {
    await admin.auth().updateUser(uid, updateFields);
  } catch (err) {
    if (err && err.code === "auth/user-not-found") {
      try {
        await admin.auth().createUser({ uid, ...updateFields });
      } catch (err2) {
        if (err2 && err2.code === "auth/uid-already-exists") {
          // 다른 인스턴스가 직전에 생성 — 단순히 update 로 다시 진행
          await admin.auth().updateUser(uid, updateFields);
        } else {
          throw err2;
        }
      }
    } else {
      throw err;
    }
  }

  // 4. Custom Token 발급 (bootstrapUser 가 token.name / token.picture 를 읽으므로 클레임으로 동봉)
  const claims = { provider: "kakao", name: displayName };
  if (photoURL) claims.picture = photoURL;
  if (email) claims.email = email;
  const customToken = await admin.auth().createCustomToken(uid, claims);

  return { customToken, uid };
});

// ─── 친구 ────────────────────────────────────────────────────────────────────
// 관계는 friendships/{작은uid_큰uid} 문서 하나로 표현한다. 어느 쪽에서 봐도 같은 id 라
// 중복 요청·맞요청·동시 수락이 한 문서로 수렴하고, 목록은 users array-contains 단일 필드
// 질의로 끝난다(복합 인덱스 불필요).
// status: "pending"(requestedBy 가 보낸 요청) → "accepted". 거절·취소·삭제는 문서를 지운다.
// 모든 읽기/쓰기는 함수만 한다(규칙에서 클라 접근 차단) — 상대 정보도 공개 필드만 골라 돌려준다.

// 친구 + 주고받은 요청 합계 상한. 코드를 긁어모아 요청을 뿌리는 스팸을 막는 용도.
const FRIEND_MAX_COUNT = 100;
const FRIEND_CODE_LENGTH = 8;
// 헷갈리는 글자(0·O, 1·I·L)를 뺐다 — 말로 불러 주거나 손으로 옮겨 적어도 틀리지 않게.
const FRIEND_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const FRIEND_CODE_RE = new RegExp(`^[${FRIEND_CODE_ALPHABET}]{${FRIEND_CODE_LENGTH}}$`);
// Firestore create() 가 이미 있는 문서에서 던지는 gRPC ALREADY_EXISTS
const GRPC_ALREADY_EXISTS = 6;

const friendshipId = (a, b) => (a < b ? `${a}_${b}` : `${b}_${a}`);
const friendshipRef = (a, b) => db.doc(`friendships/${friendshipId(a, b)}`);
const friendCodeRef = (code) => db.doc(`friendCodes/${code}`);

function randomFriendCode() {
  let code = "";
  for (let i = 0; i < FRIEND_CODE_LENGTH; i++) {
    code += FRIEND_CODE_ALPHABET[crypto.randomInt(FRIEND_CODE_ALPHABET.length)];
  }
  return code;
}

/** 입력 코드 정규화(대문자, 공백·하이픈 제거). 형식이 틀리면 null. */
function normalizeFriendCode(input) {
  if (typeof input !== "string") return null;
  const code = input.toUpperCase().replace(/[\s-]/g, "");
  return FRIEND_CODE_RE.test(code) ? code : null;
}

/**
 * 유저의 친구 코드를 돌려준다. 없으면 발급한다(기존 유저 호환 — 가입 시점이 아니라 처음
 * 친구 탭을 열 때 만든다).
 */
async function ensureFriendCode(uid) {
  const snap = await userRef(uid).get();
  if (!snap.exists) throw new HttpsError("not-found", "유저 없음");
  if (snap.data().friendCode) return snap.data().friendCode;

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomFriendCode();
    try {
      // create() 는 같은 코드가 이미 있으면 실패한다 — 다른 유저와의 충돌을 원자적으로 거른다.
      await friendCodeRef(code).create({ uid, createdAt: Date.now() });
    } catch (err) {
      if (err && err.code === GRPC_ALREADY_EXISTS) continue;
      throw err;
    }
    // 친구 탭을 두 기기에서 동시에 열면 코드가 둘 생길 수 있다. user 에는 먼저 기록된 하나만
    // 남기고, 진 쪽 코드는 지워 아무도 못 쓰는 코드가 남지 않게 한다.
    const winner = await db.runTransaction(async (tx) => {
      const uSnap = await tx.get(userRef(uid));
      const current = uSnap.exists ? uSnap.data().friendCode : null;
      if (current) return current;
      tx.set(userRef(uid), { friendCode: code }, { merge: true });
      return code;
    });
    if (winner !== code) await friendCodeRef(code).delete();
    return winner;
  }
  throw new HttpsError("unavailable", "친구 코드를 만들지 못했어요. 다시 시도해주세요.");
}

/** 친구 목록·요청에 보여 줄 공개 필드만 고른다. 이메일·재화·토큰 등은 절대 내보내지 않는다. */
function publicProfile(uid, user) {
  return {
    uid,
    displayName: user.displayName || "AquaWorld 유저",
    photoURL: user.photoURL || null,
    level: user.level || 1,
    lastActiveAt: user.lastActiveAt || 0,
    speciesCount: (user.collectedSpecies || []).length,
  };
}

/** uid 가 들어간 friendships 문서 수(친구 + 주고받은 요청). 트랜잭션 밖에서 센다. */
async function countFriendships(uid) {
  const agg = await db.collection("friendships").where("users", "array-contains", uid).count().get();
  return agg.data().count;
}

/** 내 친구 코드 + 친구 목록 + 받은/보낸 요청 */
exports.getFriends = onCall(async (request) => {
  const uid = requireAuth(request);
  const friendCode = await ensureFriendCode(uid);

  const [snap, blockSnap] = await Promise.all([
    db.collection("friendships").where("users", "array-contains", uid).get(),
    db.collection(`users/${uid}/blocks`).get(),
  ]);
  const rows = snap.docs.map((d) => d.data());
  const blockedIds = blockSnap.docs.map((d) => d.id);
  const otherIds = [...new Set([...rows.map((r) => r.users.find((u) => u !== uid)), ...blockedIds].filter(Boolean))];

  // 내 문서도 같이 읽는다 — 오늘 들른 친구(방문 상한 안내)와 초대 현황에 쓴다.
  const [meSnap, ...userSnaps] = await db.getAll(userRef(uid), ...otherIds.map((id) => userRef(id)));
  const profiles = new Map();
  userSnaps.forEach((s) => {
    if (s.exists) profiles.set(s.id, publicProfile(s.id, s.data()));
  });
  const me = meSnap.exists ? meSnap.data() : {};
  const fv = me.friendVisits;
  const visitedToday = fv && fv.day === kstDayKey(Date.now()) ? fv.uids : [];
  const blocked = blockSnap.docs
    .filter((d) => profiles.has(d.id))
    .map((d) => {
      const p = profiles.get(d.id);
      return { uid: p.uid, displayName: p.displayName, photoURL: p.photoURL, blockedAt: d.data().at || 0 };
    })
    .sort((a, b) => b.blockedAt - a.blockedAt);

  const friends = [];
  const incoming = [];
  const outgoing = [];
  for (const r of rows) {
    const other = r.users.find((u) => u !== uid);
    const profile = profiles.get(other);
    // 상대 문서가 없으면(탈퇴 정리 전 등) 눌러도 아무것도 못 하는 항목이라 숨긴다.
    if (!profile) continue;
    if (r.status === "accepted") friends.push({ ...profile, since: r.acceptedAt || r.createdAt });
    else if (r.requestedBy === uid) outgoing.push({ ...profile, since: r.createdAt });
    else incoming.push({ ...profile, since: r.createdAt });
  }
  // 친구는 최근 접속 순(방금 들어온 친구부터 들르게), 요청은 최신 순
  friends.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  incoming.sort((a, b) => b.since - a.since);
  outgoing.sort((a, b) => b.since - a.since);

  return {
    friendCode,
    friends,
    incoming,
    outgoing,
    visitedToday,
    visitLimit: FRIEND_VISIT_DAILY_LIMIT,
    blocked,
    invite: {
      // 내가 초대해 들어온 사람 수와 보상 상한
      count: me.inviteCount || 0,
      rewardMax: INVITE_REWARD_MAX,
      // 내가 아직 초대 코드를 넣을 수 있으면 마감 시각, 아니면 0
      redeemDeadline: inviteDeadline(me) > Date.now() ? inviteDeadline(me) : 0,
    },
    serverTime: Date.now(),
  };
});

/** 친구 코드로 요청 보내기. 상대가 이미 나에게 요청을 보낸 상태면 바로 친구가 된다. */
exports.sendFriendRequest = onCall(async (request) => {
  const uid = requireAuth(request);
  const code = normalizeFriendCode(request.data && request.data.code);
  if (!code) throw new HttpsError("invalid-argument", `친구 코드는 ${FRIEND_CODE_LENGTH}자리예요.`);

  const codeSnap = await friendCodeRef(code).get();
  if (!codeSnap.exists) throw new HttpsError("not-found", "그 코드를 가진 유저를 찾지 못했어요.");
  const targetUid = codeSnap.data().uid;
  if (targetUid === uid) throw new HttpsError("invalid-argument", "내 코드예요. 친구의 코드를 넣어주세요.");

  // 상한은 트랜잭션 밖에서 센다 — 컬렉션 질의를 트랜잭션에 넣으면 잠금 범위가 커진다.
  // 동시 요청으로 경계에서 한두 건 넘는 건 스팸 방지 목적상 문제없다.
  const [mine, theirs] = await Promise.all([countFriendships(uid), countFriendships(targetUid)]);
  if (mine >= FRIEND_MAX_COUNT) {
    throw new HttpsError("resource-exhausted", `친구는 요청 포함 최대 ${FRIEND_MAX_COUNT}명까지예요.`);
  }
  if (theirs >= FRIEND_MAX_COUNT) {
    throw new HttpsError("resource-exhausted", "상대의 친구 목록이 가득 찼어요.");
  }

  return db.runTransaction(async (tx) => {
    const [targetSnap, fSnap] = await tx.getAll(userRef(targetUid), friendshipRef(uid, targetUid));
    const blocks = await readBlocks(tx, uid, targetUid);
    // 상대가 나를 차단했으면 코드가 없는 것과 똑같이 보이게 한다(차단 사실을 드러내지 않음).
    if (!targetSnap.exists || blocks.bBlockedA) {
      throw new HttpsError("not-found", "그 코드를 가진 유저를 찾지 못했어요.");
    }
    if (blocks.aBlockedB) {
      throw new HttpsError("failed-precondition", "차단한 사용자예요. 차단을 풀면 요청할 수 있어요.");
    }
    const friend = publicProfile(targetUid, targetSnap.data());
    const now = Date.now();

    if (fSnap.exists) {
      const f = fSnap.data();
      if (f.status === "accepted") throw new HttpsError("already-exists", "이미 친구예요.");
      if (f.requestedBy === uid) {
        throw new HttpsError("already-exists", "이미 요청을 보냈어요. 수락을 기다려주세요.");
      }
      // 상대가 먼저 보낸 요청이 남아 있으면 서로 원한다는 뜻 — 바로 수락으로 처리한다.
      tx.update(fSnap.ref, { status: "accepted", acceptedAt: now });
      return { status: "accepted", friend: { ...friend, since: now }, serverTime: now };
    }

    tx.set(friendshipRef(uid, targetUid), {
      users: [uid, targetUid],
      status: "pending",
      requestedBy: uid,
      createdAt: now,
    });
    return { status: "pending", friend: { ...friend, since: now }, serverTime: now };
  });
});

/** 받은 요청 수락 */
exports.acceptFriendRequest = onCall(async (request) => {
  const uid = requireAuth(request);
  const other = request.data && request.data.uid;
  if (!other || typeof other !== "string" || other === uid) {
    throw new HttpsError("invalid-argument", "uid 필요");
  }

  return db.runTransaction(async (tx) => {
    const fSnap = await tx.get(friendshipRef(uid, other));
    const f = fSnap.exists ? fSnap.data() : null;
    // 내가 보낸 요청은 내가 수락할 수 없다 — 상대가 보낸 pending 만 받는다.
    if (!f || f.status !== "pending" || f.requestedBy === uid) {
      throw new HttpsError("not-found", "요청을 찾지 못했어요. 상대가 취소했을 수 있어요.");
    }
    const now = Date.now();
    tx.update(fSnap.ref, { status: "accepted", acceptedAt: now });
    return { ok: true, serverTime: now };
  });
});

/** 친구 삭제 · 받은 요청 거절 · 보낸 요청 취소 — 모두 관계 문서를 지우는 같은 동작이다. */
exports.removeFriend = onCall(async (request) => {
  const uid = requireAuth(request);
  const other = request.data && request.data.uid;
  if (!other || typeof other !== "string" || other === uid) {
    throw new HttpsError("invalid-argument", "uid 필요");
  }
  // 문서 id 에 내 uid 가 들어 있으므로 남의 관계는 애초에 가리킬 수 없다.
  await friendshipRef(uid, other).delete();
  return { ok: true, serverTime: Date.now() };
});

// ─── 친구 수조 방문 · 하트 · 먹이 ────────────────────────────────────────────
// 방문 기록은 users/{주인}/visits/{방문자uid}_{KST날짜} 에 하루 한 문서로 남긴다. 같은 친구가
// 하루에 여러 번 들어와도 한 줄로 모이고, 하트·먹이 "하루 1번" 판정도 이 문서 하나로 끝난다.
// 방문자 이름·사진은 복사해 두지 않는다 — 기록을 읽을 때 users 에서 찾아 붙인다(이름을 바꾸면
// 바로 반영되고, 탈퇴한 방문자는 자연히 빠진다).

// 하루에 둘러볼 수 있는 서로 다른 친구 수. 같은 친구를 다시 보는 건 세지 않는다.
const FRIEND_VISIT_DAILY_LIMIT = 10;
// 친구 먹이는 내 먹이(feedFish)의 절반만 성장을 당긴다 — 친구끼리 성장을 몰아주는 품앗이가
// 내 손으로 키우는 것보다 빨라지지 않게.
const FRIEND_FEED_BOOST_SECONDS = Math.floor(G.FEED_GROWTH_BOOST_SECONDS / 2);
const VISIT_LOG_LIMIT = 30;
// 이보다 오래된 방문 기록은 기록을 읽을 때 지운다(앱 알림함도 최근 것만 보관한다).
const VISIT_LOG_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** KST 기준 날짜 키(YYYYMMDD). 광고용 dayKey 는 런타임(UTC) 날짜라 자정 리셋이 9시간 어긋난다. */
function kstDayKey(ms) {
  const d = new Date(ms + KST_OFFSET_MS);
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${d.getUTCFullYear()}${mm}${dd}`;
}

const visitRef = (ownerUid, visitorUid, day) => db.doc(`users/${ownerUid}/visits/${visitorUid}_${day}`);

/** 요청의 친구 uid. 형식만 본다 — 친구 관계인지는 각 함수가 트랜잭션 안에서 확인한다. */
function readFriendUid(request, uid) {
  const other = request.data && request.data.uid;
  if (!other || typeof other !== "string" || other === uid) {
    throw new HttpsError("invalid-argument", "uid 필요");
  }
  return other;
}

function assertFriends(fSnap) {
  if (!fSnap.exists || fSnap.data().status !== "accepted") {
    throw new HttpsError("permission-denied", "친구의 수조만 볼 수 있어요.");
  }
}

/** 친구에게 보여 줄 수조. 꾸미기 프리셋은 주인만 쓰는 저장 슬롯이라 뺀다. */
function friendViewTank(tank, now) {
  const { decorationPresets, ...rest } = stripTank(tank);
  void decorationPresets;
  return { ...rest, fish: withGrownFish(rest.fish, now) };
}

// 에뮬레이터에는 FCM 자격 증명이 없어 발송이 메타데이터 서버 대기로 60초 멈추고, 그 사이 호출이
// 시간 초과로 실패한다. 에뮬레이터에선 보낼 내용만 로그로 남긴다.
const IS_FUNCTIONS_EMULATOR = process.env.FUNCTIONS_EMULATOR === "true";
// 푸시를 보낼 때쯤엔 방문·하트·먹이·초대가 이미 저장돼 있다. 발송이 늦어져도 그 동작이 실패한
// 것처럼 보이지 않게 기다리는 시간을 자른다.
const PUSH_WAIT_MS = 8000;

/** 푸시 1건 발송 + 무효 토큰 정리. 실패해도 호출한 동작은 성공으로 둔다(알림은 부가 기능). */
async function sendPushToUser(uid, tokens, message) {
  const list = (tokens || []).filter(Boolean);
  if (list.length === 0) return;
  if (IS_FUNCTIONS_EMULATOR) {
    logger.info("push skipped on emulator", {
      uid,
      tokens: list.length,
      title: message.notification && message.notification.title,
      body: message.notification && message.notification.body,
      notifId: message.data && message.data.notifId,
    });
    return;
  }
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`push timed out after ${PUSH_WAIT_MS}ms`)), PUSH_WAIT_MS);
  });
  try {
    const res = await Promise.race([
      admin.messaging().sendEachForMulticast({ tokens: list, ...message }),
      timeout,
    ]);
    const invalid = [];
    res.responses.forEach((r, i) => {
      if (!r.success) invalid.push(list[i]);
    });
    if (invalid.length > 0) {
      await userRef(uid).set({ fcmTokens: FieldValue.arrayRemove(...invalid) }, { merge: true });
    }
  } catch (err) {
    logger.warn("sendPushToUser failed", { uid, error: String(err) });
  } finally {
    clearTimeout(timer);
  }
}

// 친구 방문 관련 푸시. 방문(첫 방문)·하트·먹이가 각자 하루 1번이라 친구 한 명당 하루 최대 3개다.
// tag 를 종류별로 달리해 웹 알림이 서로 덮어쓰지 않게 하고, notifId 는 앱이 방문 기록으로 만드는
// 알림 id(종류_방문문서id)와 같게 둬서 푸시와 기록이 알림함에 두 줄로 겹치지 않게 한다.
const FRIEND_PUSH = {
  visit: { emoji: "👋", title: "👋 친구가 놀러 왔어요", body: (name) => `${name}님이 내 수조를 구경하고 있어요` },
  heart: { emoji: "❤️", title: "❤️ 하트를 받았어요", body: (name) => `${name}님이 내 수조에 하트를 보냈어요` },
  feed: { emoji: "🍖", title: "🍖 친구가 먹이를 줬어요", body: (name) => `${name}님이 물고기들에게 먹이를 줬어요` },
};

function sendFriendPush(ownerUid, tokens, kind, visitorUid, visitorName, day) {
  const m = FRIEND_PUSH[kind];
  return sendPushToUser(ownerUid, tokens, {
    notification: { title: m.title, body: m.body(visitorName) },
    data: {
      type: "visit",
      emoji: m.emoji,
      tag: `${kind}_${visitorUid}`,
      link: "/friends",
      notifId: `${kind}_${visitorUid}_${day}`,
    },
    webpush: { fcmOptions: { link: "/" } },
  });
}

/**
 * 친구 수조 보기. 하루 방문 상한을 세고, 주인에게 방문 기록(+하루 1번 푸시)을 남긴다.
 * tankId 가 없거나 그 친구의 수조가 아니면 첫 수조를 보여 준다.
 */
exports.visitFriendTank = onCall(async (request) => {
  const uid = requireAuth(request);
  const friendUid = readFriendUid(request, uid);
  const wantedTankId = request.data && typeof request.data.tankId === "string" ? request.data.tankId : null;
  const now = Date.now();
  const day = kstDayKey(now);

  const result = await db.runTransaction(async (tx) => {
    const [meSnap, ownerSnap, fSnap, vSnap] = await tx.getAll(
      userRef(uid),
      userRef(friendUid),
      friendshipRef(uid, friendUid),
      visitRef(friendUid, uid, day),
    );
    if (!meSnap.exists) throw new HttpsError("not-found", "유저 없음");
    assertFriends(fSnap);
    if (!ownerSnap.exists) throw new HttpsError("not-found", "친구를 찾지 못했어요.");
    const me = meSnap.data();
    const owner = ownerSnap.data();

    // 상한은 "오늘 처음 들르는 친구"에만 건다 — 이미 본 친구의 다른 수조로 넘어가거나 다시
    // 들어오는 건 막지 않는다.
    const fv = me.friendVisits && me.friendVisits.day === day ? me.friendVisits : { day, uids: [] };
    const firstToday = !fv.uids.includes(friendUid);
    if (firstToday && fv.uids.length >= FRIEND_VISIT_DAILY_LIMIT) {
      throw new HttpsError(
        "resource-exhausted",
        `오늘은 친구 수조를 ${FRIEND_VISIT_DAILY_LIMIT}곳까지 볼 수 있어요. 내일 또 놀러 가요!`,
      );
    }

    const ids = Array.isArray(owner.tanks) ? owner.tanks : [];
    const tankSnaps = ids.length > 0 ? await tx.getAll(...ids.map((id) => tankRef(id))) : [];
    const tanks = tankSnaps.filter((s) => s.exists && s.data().ownerId === friendUid).map((s) => s.data());
    if (tanks.length === 0) throw new HttpsError("not-found", "친구 수조를 찾지 못했어요.");
    const tank = tanks.find((t) => t.id === wantedTankId) || tanks[0];

    if (firstToday) {
      tx.set(userRef(uid), { friendVisits: { day, uids: [...fv.uids, friendUid] } }, { merge: true });
    }
    const visit = vSnap.exists ? vSnap.data() : null;
    if (!visit) {
      tx.set(vSnap.ref, { visitorUid: uid, day, firstAt: now, at: now, hearted: false, fed: false });
    }

    return {
      response: {
        friend: publicProfile(friendUid, owner),
        tank: friendViewTank(tank, now),
        tanks: tanks.map((t) => ({
          id: t.id,
          name: t.name,
          environment: t.environment,
          fishCount: (t.fish || []).length,
        })),
        today: { hearted: !!(visit && visit.hearted), fed: !!(visit && visit.fed) },
        visitsToday: firstToday ? fv.uids.length + 1 : fv.uids.length,
        visitLimit: FRIEND_VISIT_DAILY_LIMIT,
        serverTime: now,
      },
      // 같은 친구가 하루에 몇 번을 들어와도 푸시는 첫 방문 한 번만 — 알림 폭탄 방지
      push: visit ? null : { tokens: owner.fcmTokens, visitorName: publicProfile(uid, me).displayName },
    };
  });

  if (result.push) {
    await sendFriendPush(friendUid, result.push.tokens, "visit", uid, result.push.visitorName, day);
  }
  return result.response;
});

/**
 * 친구 수조에 하트 · 먹이. 친구마다 하루 1번씩이고, 그날 수조에 먼저 들어가 있어야 한다.
 * 받은 사람에게는 하트·먹이마다 푸시가 간다(각자 하루 1번이라 반복 알림은 생기지 않는다).
 */
exports.friendInteract = onCall(async (request) => {
  const uid = requireAuth(request);
  const friendUid = readFriendUid(request, uid);
  const action = request.data && request.data.action;
  if (action !== "heart" && action !== "feed") throw new HttpsError("invalid-argument", "action 필요");
  const tankId = request.data && typeof request.data.tankId === "string" ? request.data.tankId : null;
  if (action === "feed" && !tankId) throw new HttpsError("invalid-argument", "tankId 필요");
  const now = Date.now();
  const day = kstDayKey(now);

  const result = await db.runTransaction(async (tx) => {
    // 주인 문서는 푸시 토큰, 내 문서는 푸시에 넣을 이름 때문에 읽는다.
    const refs = [friendshipRef(uid, friendUid), visitRef(friendUid, uid, day), userRef(uid), userRef(friendUid)];
    if (action === "feed") refs.push(tankRef(tankId));
    const [fSnap, vSnap, meSnap, ownerSnap, tSnap] = await tx.getAll(...refs);
    assertFriends(fSnap);
    // 오늘 방문 기록은 수조를 열 때(visitFriendTank) 생긴다. 없으면 화면을 거치지 않은 호출이다.
    if (!vSnap.exists) throw new HttpsError("failed-precondition", "친구 수조에 먼저 들어가 주세요.");
    const visit = vSnap.data();
    const flag = action === "heart" ? "hearted" : "fed";
    if (visit[flag]) {
      throw new HttpsError(
        "already-exists",
        action === "heart" ? "오늘은 이미 하트를 보냈어요." : "오늘은 이미 먹이를 줬어요.",
      );
    }

    let tank = null;
    if (action === "feed") {
      if (!tSnap.exists || tSnap.data().ownerId !== friendUid) {
        throw new HttpsError("not-found", "수조를 찾지 못했어요.");
      }
      const data = tSnap.data();
      const grown = withGrownFish(data.fish, now);
      if (grown.length === 0) throw new HttpsError("failed-precondition", "아직 물고기가 없는 수조예요.");
      // feedFish 와 같은 효과를 수조 전체에 주되, 성장 가속은 절반이고 진주 보상·청결도 감소는
      // 없다. 남의 수조를 더럽히거나 남의 먹이로 내가 재화를 버는 구조를 만들지 않으려고.
      const fish = grown.map((f) => {
        const boosted = {
          ...f,
          feedCount: (f.feedCount || 0) + 1,
          lastFedAt: now,
          mood: "happy",
          growthBoostSeconds: (f.growthBoostSeconds || 0) + FRIEND_FEED_BOOST_SECONDS,
        };
        return applyGrowthAdvance(boosted, now) || boosted;
      });
      tank = { ...data, fish, updatedAt: now };
      tx.set(tSnap.ref, tank);
    }
    tx.update(vSnap.ref, { [flag]: true, [`${flag}At`]: now, at: now });

    return {
      response: {
        today: {
          hearted: action === "heart" || !!visit.hearted,
          fed: action === "feed" || !!visit.fed,
        },
        ...(tank ? { tank: friendViewTank(tank, now) } : {}),
        serverTime: now,
      },
      push: {
        tokens: ownerSnap.exists ? ownerSnap.data().fcmTokens : null,
        visitorName: publicProfile(uid, meSnap.exists ? meSnap.data() : {}).displayName,
      },
    };
  });

  // 트랜잭션이 끝난 뒤에 보낸다 — 재시도로 같은 푸시가 두 번 나가지 않게.
  await sendFriendPush(friendUid, result.push.tokens, action, uid, result.push.visitorName, day);
  return result.response;
});

/** 내 수조에 다녀간 친구 기록(최신순). 앱이 이걸 받아 알림함에 넣는다. */
exports.getVisitLog = onCall(async (request) => {
  const uid = requireAuth(request);
  const now = Date.now();
  const col = db.collection(`users/${uid}/visits`);

  // 오래된 기록 청소 — 이 컬렉션을 읽는 곳이 여기뿐이라 스케줄러를 따로 두지 않는다.
  const stale = await col.where("at", "<", now - VISIT_LOG_TTL_MS).limit(100).get();
  if (!stale.empty) {
    const batch = db.batch();
    stale.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }

  const [snap, blockSnap] = await Promise.all([
    col.orderBy("at", "desc").limit(VISIT_LOG_LIMIT).get(),
    db.collection(`users/${uid}/blocks`).get(),
  ]);
  // 차단한 사람이 차단 전에 다녀간 기록은 알림으로 다시 띄우지 않는다.
  const blockedIds = new Set(blockSnap.docs.map((d) => d.id));
  const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((r) => !blockedIds.has(r.visitorUid));
  const visitorIds = [...new Set(rows.map((r) => r.visitorUid))];
  const profiles = new Map();
  if (visitorIds.length > 0) {
    const userSnaps = await db.getAll(...visitorIds.map((id) => userRef(id)));
    userSnaps.forEach((s) => {
      if (s.exists) profiles.set(s.id, publicProfile(s.id, s.data()));
    });
  }

  const visits = rows
    .filter((r) => profiles.has(r.visitorUid))
    .map((r) => {
      const p = profiles.get(r.visitorUid);
      return {
        id: r.id,
        visitor: { uid: p.uid, displayName: p.displayName, photoURL: p.photoURL },
        firstAt: r.firstAt || 0,
        heartedAt: r.heartedAt || 0,
        fedAt: r.fedAt || 0,
      };
    });
  return { visits, serverTime: now };
});

// ─── 차단 · 신고 ─────────────────────────────────────────────────────────────
// 차단은 users/{차단한 사람}/blocks/{차단당한 사람} 문서. 차단하면 친구 관계(요청 포함)를 지우고,
// 이후 어느 쪽에서도 친구 요청·초대 코드로 다시 이어지지 않는다. 차단당한 쪽에는 "찾지 못함"
// 으로만 보여서 차단 사실이 드러나지 않게 한다.
// 신고는 reports 컬렉션에 서버만 쓴다(feedback 과 같이 콘솔에서 확인). 같은 사람을 여러 번
// 신고해도 한 건으로 덮어써 쌓이지 않게 id 를 신고자_대상 으로 고정한다.

const REPORT_REASONS = new Set(["nickname", "harassment", "spam", "other"]);
const REPORT_DETAIL_MAX = 500;

const blockRef = (blocker, blocked) => db.doc(`users/${blocker}/blocks/${blocked}`);

/** a 와 b 사이에 어느 쪽이든 차단이 있는지. 트랜잭션이면 tx 로 읽는다. */
async function readBlocks(reader, a, b) {
  const [ab, ba] = await reader.getAll(blockRef(a, b), blockRef(b, a));
  return { aBlockedB: ab.exists, bBlockedA: ba.exists };
}

/** 친구 삭제 + 차단. report 가 오면 신고도 같이 남긴다(신고하면 보통 다시 마주치고 싶지 않다). */
exports.blockUser = onCall(async (request) => {
  const uid = requireAuth(request);
  const other = readFriendUid(request, uid);
  const rawReport = request.data && request.data.report;
  let report = null;
  if (rawReport && typeof rawReport === "object") {
    const reason = REPORT_REASONS.has(rawReport.reason) ? rawReport.reason : "other";
    const detail = typeof rawReport.detail === "string" ? rawReport.detail.trim().slice(0, REPORT_DETAIL_MAX) : "";
    report = { reason, detail };
  }

  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const [targetSnap, fSnap] = await tx.getAll(userRef(other), friendshipRef(uid, other));
    if (!targetSnap.exists) throw new HttpsError("not-found", "사용자를 찾지 못했어요.");
    if (fSnap.exists) tx.delete(fSnap.ref);
    tx.set(blockRef(uid, other), { blockedUid: other, at: now });
    if (report) {
      const target = targetSnap.data();
      // 신고 뒤에 상대가 이름·사진을 바꿀 수 있어 신고 시점 값을 함께 남긴다(검토용).
      tx.set(db.doc(`reports/${uid}_${other}`), {
        reporterUid: uid,
        targetUid: other,
        targetDisplayName: target.displayName || null,
        targetPhotoURL: target.photoURL || null,
        reason: report.reason,
        detail: report.detail || null,
        createdAt: now,
      });
    }
  });
  return { ok: true, serverTime: now };
});

exports.unblockUser = onCall(async (request) => {
  const uid = requireAuth(request);
  const other = readFriendUid(request, uid);
  await blockRef(uid, other).delete();
  return { ok: true, serverTime: Date.now() };
});

// ─── 친구 초대 보상 ──────────────────────────────────────────────────────────
// 초대 코드는 친구 코드와 같다. 가입 7일 안의 새 유저가 먼저 가입한 사람의 코드를 한 번 넣으면
// 둘 다 희귀 알을 받고 바로 친구가 된다. 초대한 쪽 보상은 10명까지만(가짜 계정으로 알을
// 찍어내는 걸 막는 선). 그 뒤로도 초대 자체와 친구 맺기는 된다.

const INVITE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const INVITE_REWARD_MAX = 10;
const INVITE_REWARD_TIER = "rare";

/** 아직 초대 코드를 넣을 수 있으면 그 마감 시각(ms), 아니면 0 */
function inviteDeadline(user) {
  if (user.invitedBy || !user.createdAt) return 0;
  return user.createdAt + INVITE_WINDOW_MS;
}

exports.redeemInvite = onCall(async (request) => {
  const uid = requireAuth(request);
  const code = normalizeFriendCode(request.data && request.data.code);
  if (!code) throw new HttpsError("invalid-argument", `초대 코드는 ${FRIEND_CODE_LENGTH}자리예요.`);

  const codeSnap = await friendCodeRef(code).get();
  if (!codeSnap.exists) throw new HttpsError("not-found", "그 코드를 가진 유저를 찾지 못했어요.");
  const inviterUid = codeSnap.data().uid;
  if (inviterUid === uid) throw new HttpsError("invalid-argument", "내 코드예요. 초대해 준 친구의 코드를 넣어주세요.");

  // 친구 상한은 트랜잭션 밖에서 센다(sendFriendRequest 와 같은 이유). 꽉 찼으면 보상만 주고
  // 친구 맺기는 건너뛴다 — 보상까지 막으면 새 유저 쪽에서 이유를 알 수 없다.
  const [mine, theirs] = await Promise.all([countFriendships(uid), countFriendships(inviterUid)]);
  const roomForFriend = mine < FRIEND_MAX_COUNT && theirs < FRIEND_MAX_COUNT;
  const now = Date.now();

  const result = await db.runTransaction(async (tx) => {
    const [meSnap, inviterSnap, fSnap] = await tx.getAll(
      userRef(uid),
      userRef(inviterUid),
      friendshipRef(uid, inviterUid),
    );
    const blocks = await readBlocks(tx, uid, inviterUid);
    if (!meSnap.exists) throw new HttpsError("not-found", "유저 없음");
    // 차단 관계는 코드가 없는 것과 똑같이 보이게 한다.
    if (!inviterSnap.exists || blocks.aBlockedB || blocks.bBlockedA) {
      throw new HttpsError("not-found", "그 코드를 가진 유저를 찾지 못했어요.");
    }
    const me = meSnap.data();
    const inviter = inviterSnap.data();

    if (me.invitedBy) throw new HttpsError("already-exists", "초대 코드는 한 번만 넣을 수 있어요.");
    if (!inviteDeadline(me) || now > inviteDeadline(me)) {
      throw new HttpsError("failed-precondition", "초대 코드는 가입하고 7일 안에만 넣을 수 있어요.");
    }
    // 나중에 가입한 사람이 먼저 가입한 사람을 "초대"할 수는 없다. 새 계정 둘이 서로의 코드를
    // 넣어 알을 두 번씩 받는 것도 이걸로 막힌다.
    if (!inviter.createdAt || inviter.createdAt > me.createdAt) {
      throw new HttpsError("failed-precondition", "나보다 먼저 가입한 친구의 초대 코드만 넣을 수 있어요.");
    }

    me.invitedBy = inviterUid;
    me.invitedAt = now;
    me.inventory = [...(me.inventory || []), makeEgg(INVITE_REWARD_TIER)];

    const inviteCount = (inviter.inviteCount || 0) + 1;
    const inviterRewarded = inviteCount <= INVITE_REWARD_MAX;
    const inviterPatch = { inviteCount };
    if (inviterRewarded) inviterPatch.inventory = [...(inviter.inventory || []), makeEgg(INVITE_REWARD_TIER)];

    let friended = false;
    if (fSnap.exists) {
      if (fSnap.data().status !== "accepted") tx.update(fSnap.ref, { status: "accepted", acceptedAt: now });
      friended = true;
    } else if (roomForFriend) {
      tx.set(fSnap.ref, {
        users: [uid, inviterUid],
        status: "accepted",
        requestedBy: inviterUid,
        createdAt: now,
        acceptedAt: now,
      });
      friended = true;
    }

    tx.set(userRef(uid), me);
    tx.set(userRef(inviterUid), inviterPatch, { merge: true });
    return {
      response: {
        user: me,
        friend: publicProfile(inviterUid, inviter),
        friended,
        serverTime: now,
      },
      push: {
        tokens: inviter.fcmTokens,
        name: publicProfile(uid, me).displayName,
        rewarded: inviterRewarded,
      },
    };
  });

  const { push } = result;
  await sendPushToUser(inviterUid, push.tokens, {
    notification: {
      title: "🎁 친구가 내 초대로 들어왔어요",
      body: push.rewarded ? `${push.name}님과 친구가 됐어요. 희귀 알을 받았어요!` : `${push.name}님과 친구가 됐어요.`,
    },
    data: { type: "invite", emoji: "🎁", tag: `invite_${uid}`, link: "/friends", notifId: `invite_${uid}` },
    webpush: { fcmOptions: { link: "/" } },
  });
  return result.response;
});

// ─── 회원 탈퇴 (계정 영구 삭제) ──────────────────────────────────────────────
// users/{uid} 문서(하위 컬렉션 포함) + ownerId==uid 인 모든 tanks 문서 + 친구 관련 흔적 +
// Auth 계정 자체를 삭제. 처리방침 제7조에 따라 30일 이내 영구 삭제 의무를 즉시 이행한다.

/** 질의 결과 문서를 전부 지운다. BulkWriter 가 500건 배치 상한을 알아서 나눈다. */
async function deleteQueryDocs(query) {
  const snap = await query.get();
  if (snap.empty) return;
  const writer = db.bulkWriter();
  snap.docs.forEach((d) => writer.delete(d.ref));
  await writer.close();
}

exports.deleteAccount = onCall(async (request) => {
  const uid = requireAuth(request);
  const uSnap = await userRef(uid).get();
  const friendCode = uSnap.exists ? uSnap.data().friendCode : null;

  // 1. 소유 tanks 일괄 삭제 (개수가 적으므로 단일 batch 로 충분)
  const tanksSnap = await db.collection("tanks").where("ownerId", "==", uid).get();
  if (!tanksSnap.empty) {
    const batch = db.batch();
    tanksSnap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }

  // 2. 친구 흔적 — 다른 사람 쪽에 남는 내 uid 까지 지운다.
  //    (다른 유저 하위 컬렉션을 가로지르는 질의는 firestore.indexes.json 의 컬렉션 그룹 색인이 필요)
  await Promise.all([
    deleteQueryDocs(db.collection("friendships").where("users", "array-contains", uid)),
    deleteQueryDocs(db.collectionGroup("visits").where("visitorUid", "==", uid)),
    deleteQueryDocs(db.collectionGroup("blocks").where("blockedUid", "==", uid)),
    deleteQueryDocs(db.collection("reports").where("reporterUid", "==", uid)),
    deleteQueryDocs(db.collection("reports").where("targetUid", "==", uid)),
  ]);
  if (friendCode) await friendCodeRef(friendCode).delete();

  // 3. user 문서 + 하위 컬렉션(받은 방문 기록, 내 차단 목록, 광고 nonce) 삭제.
  //    문서만 지우면 하위 컬렉션은 남는다.
  await db.recursiveDelete(userRef(uid));

  // 4. Firebase Auth 계정 삭제 (이후 클라이언트의 모든 ID 토큰 무효화)
  try {
    await admin.auth().deleteUser(uid);
  } catch (err) {
    // Auth 계정이 이미 없는 경우(이중 호출 등)는 성공으로 간주
    if (err && err.code !== "auth/user-not-found") throw err;
  }

  return { ok: true };
});

// ─── 웹 푸시(FCM) 토큰 등록 / 해제 ───────────────────────────────────────────

exports.registerPushToken = onCall(async (request) => {
  const uid = requireAuth(request);
  const token = request.data && request.data.token;
  if (!token || typeof token !== "string") {
    throw new HttpsError("invalid-argument", "토큰 필요");
  }
  await userRef(uid).set({ fcmTokens: FieldValue.arrayUnion(token) }, { merge: true });
  return { ok: true };
});

exports.unregisterPushToken = onCall(async (request) => {
  const uid = requireAuth(request);
  const token = request.data && request.data.token;
  if (!token || typeof token !== "string") {
    throw new HttpsError("invalid-argument", "토큰 필요");
  }
  await userRef(uid).set({ fcmTokens: FieldValue.arrayRemove(token) }, { merge: true });
  return { ok: true };
});

// ─── 베타 인앱 피드백 수집 ───────────────────────────────────────────────────
// 의견/버그 리포트를 feedback 컬렉션에 적재한다. 경제와 무관하므로 게스트(미인증)도
// 제출할 수 있게 두되, 입력은 서버에서 검증·절단(slice)하고 메타데이터는 화이트리스트만 저장한다.
// 읽기/쓰기는 Admin 만 가능(firestore.rules 에서 클라 접근 차단) — 콘솔에서 확인.
exports.submitFeedback = onCall(async (request) => {
  const data = request.data || {};
  const type = ["bug", "suggestion", "other"].includes(data.type) ? data.type : "other";
  const message = typeof data.message === "string" ? data.message.trim() : "";
  if (!message) throw new HttpsError("invalid-argument", "내용을 입력해주세요.");
  if (message.length > 2000) {
    throw new HttpsError("invalid-argument", "내용이 너무 깁니다 (최대 2000자).");
  }
  const contact = typeof data.contact === "string" ? data.contact.trim().slice(0, 200) : "";
  const m = data.meta && typeof data.meta === "object" ? data.meta : {};
  const str = (v, n) => (typeof v === "string" ? v.slice(0, n) : null);

  const uid = (request.auth && request.auth.uid) || null;
  let displayName = null;
  if (uid) {
    try {
      const snap = await userRef(uid).get();
      if (snap.exists) displayName = snap.data().displayName || null;
    } catch (_) {
      /* 유저 조회 실패는 무시 — 피드백 본문은 저장한다. */
    }
  }

  await db.collection("feedback").add({
    uid,
    displayName,
    type,
    message: message.slice(0, 2000),
    contact: contact || null,
    meta: {
      platform: str(m.platform, 20),
      native: !!m.native,
      appVersion: str(m.appVersion, 20),
      route: str(m.route, 100),
      userAgent: str(m.userAgent, 300),
      language: str(m.language, 20),
      screen: str(m.screen, 30),
    },
    status: "new",
    createdAt: FieldValue.serverTimestamp(),
  });

  return { ok: true };
});

// ─── 부화 완료 백그라운드 푸시 (1분 주기 스케줄) ─────────────────────────────
// ⚠️ Cloud Scheduler 사용 — Blaze(종량제) 요금제 + `firebase deploy` 필요.

exports.notifyReadyHatches = onSchedule("every 1 minutes", async () => {
  const now = Date.now();
  const snap = await db
    .collection("users")
    .where("nextHatchAt", ">", 0)
    .where("nextHatchAt", "<=", now)
    .limit(200)
    .get();

  for (const docSnap of snap.docs) {
    const user = docSnap.data();
    const ready = (user.inventory || []).filter(
      (e) => e.isHatching && !e.hatchNotified && e.startedAt + e.hatchDuration * 1000 <= now,
    );
    if (ready.length === 0) {
      // nextHatchAt 이 부정확했던 경우 재정렬만 하고 넘어감
      await docSnap.ref.set({ nextHatchAt: computeNextHatchAt(user) }, { merge: true });
      continue;
    }

    const tokens = (user.fcmTokens || []).filter(Boolean);
    if (tokens.length > 0) {
      const title = ready.length > 1 ? `🐣 알 ${ready.length}개 부화 완료!` : "🐣 부화 완료!";
      const body = "수조로 돌아와 새 친구를 만나보세요";
      const res = await admin.messaging().sendEachForMulticast({
        tokens,
        notification: { title, body },
        data: { type: "hatch", emoji: "🐣", tag: "hatch" },
        webpush: { fcmOptions: { link: "/" } },
      });
      // 무효 토큰 정리
      const invalid = [];
      res.responses.forEach((r, i) => {
        if (!r.success) invalid.push(tokens[i]);
      });
      if (invalid.length > 0) {
        await docSnap.ref.set(
          { fcmTokens: FieldValue.arrayRemove(...invalid) },
          { merge: true },
        );
      }
    }

    // 발송 여부와 무관하게 알림 처리 표시 (재발송 방지)
    const readyIds = new Set(ready.map((e) => e.id));
    user.inventory = (user.inventory || []).map((e) =>
      readyIds.has(e.id) ? { ...e, hatchNotified: true } : e,
    );
    user.nextHatchAt = computeNextHatchAt(user);
    await docSnap.ref.set(
      { inventory: user.inventory, nextHatchAt: user.nextHatchAt },
      { merge: true },
    );
  }
});

// ─── 휴면 유저 복귀 유도 푸시 (매일 19:00 KST) ───────────────────────────────
// ⚠️ Cloud Scheduler 사용 — Blaze(종량제) 요금제 + `firebase deploy` 필요.
// lastActiveAt 이 24시간~7일 전인(하루 이상 미접속, 아직 이탈 전) 유저에게 1회 복귀
// 알림을 보낸다. 유저가 다시 앱을 열면 bootstrapUser 가 reengageNotified 를 false 로
// 리셋하므로, 다음 휴면 때 다시 보낼 수 있다(매일 스팸 X — 휴면 구간당 1회).
const REENGAGE_MESSAGES = [
  { title: "🐠 물고기들이 기다려요", body: "수조 친구들이 배고파해요. 잠깐 들러서 먹이를 주세요!" },
  { title: "🐚 오늘의 보상이 쌓였어요", body: "일일 보상과 새 알이 기다리고 있어요. 지금 확인해보세요!" },
  { title: "🌊 수조가 그리워요", body: "잠깐 들러 물고기들과 인사 나눠요. 새 친구가 부화했을지도 몰라요!" },
];

exports.notifyDormantUsers = onSchedule(
  { schedule: "0 19 * * *", timeZone: "Asia/Seoul" },
  async () => {
    const now = Date.now();
    const dayAgo = now - 24 * 60 * 60 * 1000;
    const weekAgo = now - 7 * 24 * 60 * 60 * 1000;

    // 하루 이상 ~ 일주일 이내 미접속(이탈 전) 유저만 대상. (lastActiveAt 단일 필드 범위)
    const snap = await db
      .collection("users")
      .where("lastActiveAt", ">=", weekAgo)
      .where("lastActiveAt", "<=", dayAgo)
      .limit(500)
      .get();

    for (const docSnap of snap.docs) {
      const user = docSnap.data();
      // 이번 휴면 구간에 이미 보냈으면 스킵 (복귀 시 bootstrapUser 가 리셋).
      if (user.reengageNotified) continue;

      const tokens = (user.fcmTokens || []).filter(Boolean);
      if (tokens.length === 0) {
        // 토큰이 없어도 플래그를 세워 매일 재스캔 비용을 줄인다.
        await docSnap.ref.set({ reengageNotified: true }, { merge: true });
        continue;
      }

      const msg = REENGAGE_MESSAGES[Math.floor(Math.random() * REENGAGE_MESSAGES.length)];
      const res = await admin.messaging().sendEachForMulticast({
        tokens,
        notification: { title: msg.title, body: msg.body },
        data: { type: "reengage", emoji: "🐠", tag: "reengage", link: "/" },
        webpush: { fcmOptions: { link: "/" } },
      });

      const invalid = [];
      res.responses.forEach((r, i) => {
        if (!r.success) invalid.push(tokens[i]);
      });

      const patch = { reengageNotified: true };
      if (invalid.length > 0) patch.fcmTokens = FieldValue.arrayRemove(...invalid);
      await docSnap.ref.set(patch, { merge: true });
    }
  },
);

// ─── 보상형 광고 (AdMob Rewarded) ───────────────────────────────────────────
// 흐름:
//   1) 클라가 prepareAdReward 호출 → 서버가 1회용 nonce 발급(타입+payload 동봉)
//   2) 클라가 nonce 를 AdMob.showRewardVideoAd 의 customData 로 실어 광고 시청
//   3a) (정식) AdMob SSV → admobSSV 엔드포인트가 서명 검증 후 보상 지급
//   3b) (폴백) 클라 onReward 이벤트 → claimAdReward Callable 로 nonce 소비
// 안전 장치:
//   - nonce 는 users/{uid}/adNonces/{nonceId} 에 저장, used 플래그로 1회만 사용
//   - 일일 한도 (HATCH_BOOST 10회 / DAILY_DOUBLE 1회) — 어뷰징 차단
//   - SSV 와 Callable 양쪽 모두 같은 applyAdRewardTx 로 수렴

const AD_REWARD_LIMITS = { hatch_boost: 10, daily_double: 1, ad_star_coral: 10 };
const HATCH_BOOST_SECONDS = 300;
// 광고 1회 시청당 지급하는 Star Coral 수량. 클라 payload 를 믿지 않고 서버 상수로 고정해야
// 임의 수량 요청 위변조를 막을 수 있다(반복 보상이므로 daily_double 과 달리 서버 권위 필수).
const AD_STAR_CORAL_AMOUNT = 10;
const AD_NONCE_TTL_MS = 15 * 60 * 1000;

function adNonceRef(uid, nonceId) {
  return db.doc(`users/${uid}/adNonces/${nonceId}`);
}

function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}${(d.getMonth() + 1).toString().padStart(2, "0")}${d.getDate().toString().padStart(2, "0")}`;
}

/** 광고 보상 1건을 실제로 user/관련 알에 적용. tx 내에서 호출. */
async function applyAdRewardTx(tx, uid, nonce) {
  const uSnap = await tx.get(userRef(uid));
  if (!uSnap.exists) throw new HttpsError("not-found", "유저 없음");
  const user = uSnap.data();

  if (nonce.type === "hatch_boost") {
    const eggId = nonce.payload && nonce.payload.eggId;
    const inv = user.inventory || [];
    const egg = inv.find((e) => e.id === eggId);
    if (!egg) throw new HttpsError("not-found", "알을 찾을 수 없습니다.");
    if (!egg.isHatching) throw new HttpsError("failed-precondition", "부화 중이 아닙니다.");
    const newDuration = Math.max(1, (egg.hatchDuration || 0) - HATCH_BOOST_SECONDS);
    user.inventory = inv.map((e) => (e.id === eggId ? { ...e, hatchDuration: newDuration } : e));
    user.nextHatchAt = computeNextHatchAt(user);
    tx.set(userRef(uid), user);
    return { user, applied: { type: "hatch_boost", eggId, boostSeconds: HATCH_BOOST_SECONDS } };
  }

  if (nonce.type === "daily_double") {
    // payload 의 보상 정의를 그대로 한 번 더 적용 (claimDailyReward 가 발급 직후 호출되는 시나리오)
    const def = nonce.payload && nonce.payload.reward;
    if (!def || !def.type) throw new HttpsError("failed-precondition", "보상 정보 없음");
    applyReward(user, def);
    tx.set(userRef(uid), user);
    return { user, applied: { type: "daily_double", reward: def } };
  }

  if (nonce.type === "ad_star_coral") {
    // 지급 수량은 서버 상수로 고정 — 클라 payload 를 신뢰하지 않는다.
    user.starCoral = (user.starCoral || 0) + AD_STAR_CORAL_AMOUNT;
    tx.set(userRef(uid), user);
    return { user, applied: { type: "ad_star_coral", amount: AD_STAR_CORAL_AMOUNT } };
  }

  throw new HttpsError("invalid-argument", "알 수 없는 보상 타입");
}

exports.prepareAdReward = onCall(async (request) => {
  const uid = requireAuth(request);
  const type = request.data && request.data.type;
  const payload = (request.data && request.data.payload) || {};
  const limit = AD_REWARD_LIMITS[type];
  if (!limit) throw new HttpsError("invalid-argument", "잘못된 보상 타입");

  const now = Date.now();
  const today = dayKey(now);

  return db.runTransaction(async (tx) => {
    // 일일 한도 검증 — users/{uid}.adWatchCounters[type][YYYYMMDD] 카운터
    const uSnap = await tx.get(userRef(uid));
    if (!uSnap.exists) throw new HttpsError("not-found", "유저 없음");
    const user = uSnap.data();
    const counters = user.adWatchCounters || {};
    const used = ((counters[type] || {})[today] || 0);
    if (used >= limit) throw new HttpsError("failed-precondition", "오늘 한도를 다 썼습니다.");

    // hatch_boost 는 발급 시점에 알 존재 검증 (UX — 광고 본 뒤 실패하면 짜증)
    if (type === "hatch_boost") {
      const egg = (user.inventory || []).find((e) => e.id === payload.eggId);
      if (!egg) throw new HttpsError("not-found", "알을 찾을 수 없습니다.");
      if (!egg.isHatching) throw new HttpsError("failed-precondition", "부화 중이 아닙니다.");
    }

    const nonceId = genId("ad");
    const nonce = {
      type,
      payload,
      used: false,
      createdAt: now,
      expiresAt: now + AD_NONCE_TTL_MS,
    };
    tx.set(adNonceRef(uid, nonceId), nonce);
    return { nonceId, ttlMs: AD_NONCE_TTL_MS };
  });
});

exports.claimAdReward = onCall(async (request) => {
  const uid = requireAuth(request);
  const nonceId = request.data && request.data.nonceId;
  if (!nonceId) throw new HttpsError("invalid-argument", "nonceId 필요");

  return db.runTransaction(async (tx) => {
    const nRef = adNonceRef(uid, nonceId);
    const nSnap = await tx.get(nRef);
    if (!nSnap.exists) throw new HttpsError("not-found", "nonce 없음");
    const nonce = nSnap.data();
    if (nonce.used) throw new HttpsError("failed-precondition", "이미 사용된 nonce");
    if (Date.now() > (nonce.expiresAt || 0)) {
      throw new HttpsError("failed-precondition", "nonce 만료");
    }

    const { user, applied } = await applyAdRewardTx(tx, uid, nonce);

    // nonce 소비 + 일일 카운터 증가
    const today = dayKey(Date.now());
    const counters = user.adWatchCounters || {};
    const typeCounters = counters[nonce.type] || {};
    typeCounters[today] = (typeCounters[today] || 0) + 1;
    counters[nonce.type] = typeCounters;
    user.adWatchCounters = counters;
    tx.set(userRef(uid), user);
    tx.set(nRef, { ...nonce, used: true, usedAt: Date.now() });
    return { user, applied };
  });
});

// AdMob SSV — Google 의 검증 서버가 GET 으로 호출하는 HTTP 엔드포인트.
// 콘솔에서 콜백 URL 로 `https://<region>-<project>.cloudfunctions.net/admobSSV` 등록.
// 서명 검증 후 nonce 를 소비 → applyAdRewardTx 로 보상 지급.
const AD_VERIFIER_KEYS_URL = "https://gstatic.com/admob/reward/verifier-keys.json";
let verifierKeysCache = { keys: null, fetchedAt: 0 };
async function loadVerifierKeys() {
  const now = Date.now();
  if (verifierKeysCache.keys && now - verifierKeysCache.fetchedAt < 60 * 60 * 1000) {
    return verifierKeysCache.keys;
  }
  const res = await fetch(AD_VERIFIER_KEYS_URL);
  if (!res.ok) throw new Error(`verifier keys fetch failed: ${res.status}`);
  const body = await res.json();
  verifierKeysCache = { keys: body.keys || [], fetchedAt: now };
  return verifierKeysCache.keys;
}

function verifyAdMobSignature(rawQuery, signature, keyId) {
  // AdMob 사양: 쿼리스트링에서 `signature` 와 `key_id` 두 파라미터를 빼고 남은
  // 원본 부분("?" 뒤, "&signature=" 이전)에 대해 ECDSA-SHA256 으로 서명.
  // 같은 입력을 그대로 재구성하기 위해 쿼리 문자열 위치를 보존해야 한다.
  const sigMarker = "&signature=";
  const idx = rawQuery.indexOf(sigMarker);
  if (idx < 0) return false;
  const message = rawQuery.slice(0, idx);
  return loadVerifierKeys().then((keys) => {
    const key = keys.find((k) => String(k.keyId) === String(keyId));
    if (!key || !key.pem) return false;
    const crypto = require("crypto");
    const verify = crypto.createVerify("SHA256");
    verify.update(message);
    verify.end();
    // signature 는 web-safe base64. 표준 base64 로 변환.
    const sigB64 = signature.replace(/-/g, "+").replace(/_/g, "/");
    return verify.verify(key.pem, Buffer.from(sigB64, "base64"));
  });
}

exports.admobSSV = onRequest({ region: "asia-northeast3" }, async (req, res) => {
  try {
    const rawQuery = req.url.includes("?") ? req.url.slice(req.url.indexOf("?") + 1) : "";
    const q = req.query || {};
    const signature = q.signature;
    const keyId = q.key_id;
    const uid = q.user_id;
    const nonceId = q.custom_data;
    const txnId = q.transaction_id;

    if (!signature || !keyId || !uid || !nonceId || !txnId) {
      // AdMob 콘솔 등록 검증 ping (빈 GET) 은 200 으로 받아줘야 등록이 통과된다.
      // 실제 보상 처리는 서명·nonce 검증을 모두 통과해야만 진행되므로 200 응답 자체는 안전.
      res.status(200).send("ok");
      return;
    }

    const valid = await verifyAdMobSignature(rawQuery, signature, keyId);
    if (!valid) {
      res.status(403).send("invalid signature");
      return;
    }

    // 보상 적용은 Callable 폴백과 동일한 1회용 nonce 경로로 수렴
    await db.runTransaction(async (tx) => {
      const nRef = adNonceRef(uid, nonceId);
      const nSnap = await tx.get(nRef);
      if (!nSnap.exists) return; // 이미 폴백이 소비했거나 위조
      const nonce = nSnap.data();
      if (nonce.used) return;
      if (Date.now() > (nonce.expiresAt || 0)) return;
      if (nonce.transactionId && nonce.transactionId !== txnId) return; // 재발사 차단

      const { user } = await applyAdRewardTx(tx, uid, nonce);
      const today = dayKey(Date.now());
      const counters = user.adWatchCounters || {};
      const typeCounters = counters[nonce.type] || {};
      typeCounters[today] = (typeCounters[today] || 0) + 1;
      counters[nonce.type] = typeCounters;
      user.adWatchCounters = counters;
      tx.set(userRef(uid), user);
      tx.set(nRef, { ...nonce, used: true, usedAt: Date.now(), transactionId: txnId, viaSSV: true });
    });

    res.status(200).send("ok");
  } catch (err) {
    console.error("admobSSV error", err);
    res.status(500).send("error");
  }
});
