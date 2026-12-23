import React, { Suspense, lazy, useEffect } from 'react';
import { Routes, Route, Navigate, useNavigate, useLocation } from 'react-router-dom';
import TankPage from './TankPage';
import CompendiumPage from './CompendiumPage';
import ShopPage from './ShopPage';
import FriendsPage from './FriendsPage';
import FriendTankPage from './FriendTankPage';
import SettingsPage from './SettingsPage';
import PrivacyPage from './PrivacyPage';
import TermsPage from './TermsPage';
import { useUiStore } from '@/store/useUiStore';
import { useUserStore } from '@/store/useUserStore';
import { syncVisitNotifications } from '@/services/visitNotifications';
// LicensesPage는 130KB 라이선스 JSON을 import하므로 lazy load
const LicensesPage = lazy(() => import('./LicensesPage'));

const TABS = [
  { path: '/tank', label: '수조', icon: '🐠' },
  { path: '/compendium', label: '도감', icon: '📖' },
  { path: '/shop', label: '상점', icon: '🛍️' },
  { path: '/friends', label: '친구', icon: '👥' },
  { path: '/settings', label: '설정', icon: '⚙️' },
];

export default function MainLayout() {
  const navigate = useNavigate();
  const location = useLocation();
  // 전체화면 감상 모드에서는 하단 탭바까지 숨긴다.
  const immersive = useUiStore(s => s.immersive);
  const userId = useUserStore(s => s.user?.id);

  // 친구 방문 기록 → 알림함. 앱을 열 때와 백그라운드에서 돌아올 때 받는다
  // (푸시를 꺼 둔 사람도 들어오면 누가 다녀갔는지 보이게). 게스트는 함수 안에서 건너뛴다.
  useEffect(() => {
    if (!userId) return;
    const sync = () => {
      syncVisitNotifications(userId).catch(err => console.warn('visit log sync failed', err));
    };
    sync();
    const onVisible = () => {
      if (document.visibilityState === 'visible') sync();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [userId]);

  return (
    <>
      <div style={{ flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        <Routes>
          <Route path="/tank" element={<TankPage />} />
          <Route path="/compendium" element={<CompendiumPage />} />
          <Route path="/shop" element={<ShopPage />} />
          <Route path="/friends" element={<FriendsPage />} />
          <Route path="/friends/:uid" element={<FriendTankPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/privacy" element={<PrivacyPage />} />
          <Route path="/terms" element={<TermsPage />} />
          <Route path="/licenses" element={
            <Suspense fallback={<div className="page"><div className="page-header">오픈소스 라이선스</div></div>}>
              <LicensesPage />
            </Suspense>
          } />
          <Route path="*" element={<Navigate to="/tank" replace />} />
        </Routes>
      </div>

      {!immersive && (
      <nav className="tab-bar">
        {TABS.map(tab => (
          <button
            key={tab.path}
            // 하위 화면(친구 수조 /friends/:uid)에서도 해당 탭이 켜져 있게
            className={`tab-item ${location.pathname === tab.path || location.pathname.startsWith(`${tab.path}/`) ? 'active' : ''}`}
            onClick={() => navigate(tab.path)}
          >
            <span>{tab.icon}</span>
            {tab.label}
          </button>
        ))}
      </nav>
      )}
    </>
  );
}
