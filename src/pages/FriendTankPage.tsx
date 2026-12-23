import React, { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { playSFX } from '@/services/audio';
import { analytics } from '@/services/analytics';
import { visitFriendTank, friendInteract } from '@/services/firebase/functions';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { getTankScale, TANK_ENVIRONMENTS } from '@/constants';
import { FriendTankVisit } from '@/types';
import { friendErrorMessage } from '@/utils/friends';
// TankPage 와 같은 3D 씬. three.js 묶음이 커서 여기서도 lazy load 한다.
const TankScene = lazy(() => import('@/components/3d/TankScene'));

const hudPill: React.CSSProperties = {
  background: 'rgba(0,0,0,0.5)', borderRadius: 20, color: '#fff',
  border: '1px solid rgba(255,255,255,0.15)',
};

/** 친구 수조 구경(읽기 전용). 하트·먹이만 할 수 있다. */
export default function FriendTankPage() {
  const { uid = '' } = useParams<{ uid: string }>();
  const navigate = useNavigate();
  const [visit, setVisit] = useState<FriendTankVisit | null>(null);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(''), 2500);
  };

  const load = useCallback(async (tankId?: string) => {
    try {
      const res = await visitFriendTank({ uid, tankId });
      setVisit(res);
      setError('');
    } catch (err) {
      console.error('visitFriendTank failed', err);
      // 첫 진입 실패(상한·친구 아님)는 화면 전체로, 수조 전환 실패는 토스트로 알린다.
      const msg = friendErrorMessage(err, '수조를 불러오지 못했어요 — 다시 시도해주세요');
      if (tankId) showToast(msg);
      else setError(msg);
    }
  }, [uid]);

  useEffect(() => {
    setVisit(null);
    setError('');
    void load();
  }, [load]);

  const [handleInteract, interacting] = useAsyncAction(async (action: 'heart' | 'feed') => {
    if (!visit) return;
    try {
      const res = await friendInteract({ uid, action, tankId: visit.tank.id });
      setVisit(v => v && { ...v, today: res.today, tank: res.tank ?? v.tank });
      playSFX(action === 'heart' ? 'reward' : 'confirm');
      analytics.friendInteract(action);
      showToast(action === 'heart'
        ? `❤️ ${visit.friend.displayName}님에게 하트를 보냈어요`
        : '🍖 물고기들이 맛있게 먹었어요');
    } catch (err) {
      playSFX('error');
      showToast(friendErrorMessage(err, '보내지 못했어요 — 다시 시도해주세요'));
    }
  });

  const [handleSwitchTank, switching] = useAsyncAction(async (tankId: string) => {
    if (!visit || tankId === visit.tank.id) return;
    playSFX('click');
    await load(tankId);
  });

  const goBack = () => {
    playSFX('click');
    navigate('/friends');
  };

  if (error) {
    return (
      <div className="page" style={{ display: 'flex', flexDirection: 'column' }}>
        <div className="page-header">친구 수조</div>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16, padding: 24 }}>
          <span style={{ fontSize: 56 }}>🐠</span>
          <p style={{ color: 'var(--color-text-secondary)', textAlign: 'center', lineHeight: 1.6 }}>{error}</p>
          <button className="btn btn-ghost" style={{ padding: '10px 20px', fontSize: 14 }} onClick={goBack}>
            친구 목록으로
          </button>
        </div>
      </div>
    );
  }

  if (!visit) {
    return (
      <div style={{ flex: 1, background: '#000', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <span style={{ color: 'var(--color-text-secondary)' }}>친구 수조로 가는 중...</span>
      </div>
    );
  }

  const { friend, tank, tanks, today } = visit;
  const busy = interacting || switching;
  const noFish = tank.fish.length === 0;

  return (
    <div style={{ position: 'relative', flex: 1, overflow: 'hidden', background: '#000' }}>
      <Suspense fallback={<div style={{ position: 'absolute', inset: 0, background: '#000' }} />}>
        <TankScene
          // 수조를 바꾸면 씬을 새로 만든다 — 이전 수조 물고기의 위치·애니메이션 상태가 섞이지 않게.
          key={tank.id}
          environment={tank.environment}
          fish={tank.fish}
          decorations={tank.decorations}
          lightOn={tank.lightOn ?? false}
          tankScale={getTankScale(tank.capacityLevel)}
          style={{ position: 'absolute', inset: 0 }}
        />
      </Suspense>

      {/* 상단: 뒤로 + 누구 수조인지 + 오늘 방문 수 */}
      <div style={{
        position: 'absolute', top: 0, left: 0, right: 0,
        padding: 'calc(var(--safe-top) + 12px) 12px 8px',
        display: 'flex', alignItems: 'center', gap: 8, pointerEvents: 'none',
      }}>
        <button
          onClick={goBack}
          aria-label="뒤로"
          style={{ ...hudPill, width: 34, height: 34, fontSize: 16, pointerEvents: 'auto', flexShrink: 0 }}
        >
          ←
        </button>
        <div style={{ ...hudPill, padding: '6px 12px', fontSize: 13, fontWeight: 700, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {friend.displayName}님의 수조
        </div>
        <div style={{ flex: 1 }} />
        <div className="currency-pill" title="오늘 둘러본 친구 수조" style={{ flexShrink: 0 }}>
          👣 {visit.visitsToday}/{visit.visitLimit}
        </div>
      </div>

      {/* 수조가 여러 개면 전환 */}
      {tanks.length > 1 && (
        <div style={{
          position: 'absolute', left: 0, right: 0, top: 'calc(var(--safe-top) + 56px)',
          display: 'flex', justifyContent: 'center', gap: 6, padding: '0 12px',
        }}>
          {tanks.map(t => {
            const active = t.id === tank.id;
            return (
              <button
                key={t.id}
                disabled={busy}
                onClick={() => handleSwitchTank(t.id)}
                style={{
                  ...hudPill, padding: '4px 10px', fontSize: 12, fontWeight: 600,
                  display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap',
                  background: active ? 'rgba(77, 208, 225, 0.25)' : hudPill.background,
                  borderColor: active ? 'rgba(77, 208, 225, 0.6)' : 'rgba(255,255,255,0.15)',
                }}
              >
                <span>{TANK_ENVIRONMENTS[t.environment]?.emoji ?? '🐠'}</span>
                <span style={{ maxWidth: 90, overflow: 'hidden', textOverflow: 'ellipsis' }}>{t.name}</span>
                <span style={{ fontSize: 10, color: 'var(--color-text-secondary)' }}>🐟{t.fishCount}</span>
              </button>
            );
          })}
        </div>
      )}

      {noFish && (
        <div style={{
          position: 'absolute', left: '50%', top: '45%', transform: 'translate(-50%, -50%)',
          ...hudPill, padding: '8px 16px', fontSize: 13, pointerEvents: 'none',
        }}>
          아직 물고기가 없는 수조예요
        </div>
      )}

      {/* 하단: 하트 · 먹이 (친구마다 하루 1번씩) */}
      <div style={{
        position: 'absolute', left: 0, right: 0, bottom: 16,
        display: 'flex', justifyContent: 'center', gap: 12, padding: '0 16px',
      }}>
        <button
          className="btn btn-primary"
          disabled={busy || today.hearted}
          onClick={() => handleInteract('heart')}
          style={{ flex: 1, maxWidth: 170, padding: '12px 0', fontSize: 15, opacity: today.hearted ? 0.5 : 1 }}
        >
          {today.hearted ? '❤️ 하트 보냄' : '❤️ 하트'}
        </button>
        <button
          className="btn btn-primary"
          disabled={busy || today.fed || noFish}
          onClick={() => handleInteract('feed')}
          style={{ flex: 1, maxWidth: 170, padding: '12px 0', fontSize: 15, opacity: today.fed || noFish ? 0.5 : 1 }}
        >
          {today.fed ? '🍖 먹이 줌' : '🍖 먹이 주기'}
        </button>
      </div>

      {toast && (
        <div style={{
          position: 'absolute', bottom: 80, left: '50%', transform: 'translateX(-50%)',
          background: 'rgba(0,0,0,0.85)', color: '#fff', padding: '10px 20px', borderRadius: 20,
          fontSize: 14, fontWeight: 600, zIndex: 100, whiteSpace: 'nowrap', pointerEvents: 'none',
        }}>
          {toast}
        </div>
      )}
    </div>
  );
}
