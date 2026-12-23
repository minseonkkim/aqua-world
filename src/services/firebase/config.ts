import { initializeApp, getApps, FirebaseApp } from 'firebase/app';
import { getAuth, Auth, connectAuthEmulator } from 'firebase/auth';
import { initializeFirestore, getFirestore, Firestore, connectFirestoreEmulator } from 'firebase/firestore';
import { getStorage, FirebaseStorage } from 'firebase/storage';
import { getFunctions, Functions, connectFunctionsEmulator } from 'firebase/functions';
import type { Analytics } from 'firebase/analytics';

// 로컬 Firebase 에뮬레이터 연결 — 개발 서버 전용.
// 서버 함수를 운영 데이터 없이 시험하려고 둔다. import.meta.env.DEV 가 false 인 빌드(웹 배포·앱)에서는
// 값이 무엇이든 꺼진다. 쓰는 법은 .env.example 의 VITE_USE_EMULATORS 참고.
const useEmulators = import.meta.env.DEV && import.meta.env.VITE_USE_EMULATORS === 'true';
// demo- 로 시작하는 프로젝트는 CLI 가 실제 프로젝트에 절대 접속하지 않는다 — 실수로 운영을 칠 일이 없다.
const EMULATOR_PROJECT_ID = 'demo-aquaworld';

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY ?? '',
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN ?? '',
  // 함수 에뮬레이터 주소에 프로젝트 id 가 들어가므로 에뮬레이터 쪽 id 와 맞춘다.
  projectId: useEmulators ? EMULATOR_PROJECT_ID : import.meta.env.VITE_FIREBASE_PROJECT_ID ?? '',
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET ?? '',
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID ?? '',
  appId: import.meta.env.VITE_FIREBASE_APP_ID ?? '',
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID ?? '',
};

const isConfigured = !!firebaseConfig.apiKey && firebaseConfig.apiKey !== 'your_api_key_here';

/** 웹 푸시(FCM) VAPID 공개키. Firebase 콘솔 → 프로젝트 설정 → Cloud Messaging → 웹 푸시 인증서. */
const vapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY ?? '';

let app: FirebaseApp | null = null;
let auth: Auth | null = null;
let db: Firestore | null = null;
let storage: FirebaseStorage | null = null;
let functions: Functions | null = null;
let analytics: Analytics | null = null;

if (isConfigured) {
  const alreadyInitialized = getApps().length > 0;
  app = alreadyInitialized ? getApps()[0]! : initializeApp(firebaseConfig);
  auth = getAuth(app);
  // initializeFirestore는 최초 1회만 호출 가능 — HMR 재호출 방지
  db = alreadyInitialized
    ? getFirestore(app)
    : initializeFirestore(app, { ignoreUndefinedProperties: true });
  storage = getStorage(app);
  functions = getFunctions(app, 'asia-northeast3');

  // HMR 로 모듈이 다시 돌 때 두 번 연결하면 SDK 가 예외를 던진다 — 최초 초기화 때만 붙인다.
  if (useEmulators && !alreadyInitialized) {
    connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    connectFirestoreEmulator(db, '127.0.0.1', 8080);
    connectFunctionsEmulator(functions, '127.0.0.1', 5001);
  }

  // Analytics 는 브라우저 환경 + measurementId 가 있을 때만 동작.
  // 에뮬레이터로 시험할 때는 가짜 계정의 이벤트가 운영 통계에 섞이지 않게 끈다.
  // SSR/Node, 일부 in-app 브라우저, DNT 등에서는 isSupported() 가 false 를 반환한다.
  // firebase/analytics 모듈은 동적 import — 초기 firebase 청크에서 분리(번들 절감).
  // idle 시점에 로드해 첫 페인트를 차단하지 않는다.
  if (firebaseConfig.measurementId && !useEmulators) {
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void) => number })
      .requestIdleCallback;
    const idle = (cb: () => void) => (ric ? ric(cb) : setTimeout(cb, 300));
    idle(() => {
      void import('firebase/analytics')
        .then(async ({ isSupported, getAnalytics }) => {
          const ok = await isSupported();
          if (ok && app) analytics = getAnalytics(app);
        })
        .catch(() => { /* 미지원 환경은 조용히 무시 */ });
    });
  }
} else {
  console.warn('[Firebase] .env 파일에 실제 Firebase 설정값을 입력해주세요. 현재 게스트 모드로 동작합니다.');
}

/** Analytics 핸들 (비동기 초기화 — 처음 몇 초간은 null 일 수 있음). */
function getAnalyticsInstance(): Analytics | null {
  return analytics;
}

export {
  app, auth, db, storage, functions, isConfigured, firebaseConfig, vapidKey,
  getAnalyticsInstance,
};
