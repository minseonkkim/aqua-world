import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useUserStore } from '@/store/useUserStore';
import { useModalStore } from '@/store/useModalStore';
import { playSFX } from '@/services/audio';
import { analytics } from '@/services/analytics';
import { serverNow } from '@/services/clock';
import {
  isCloudUser,
  getFriends,
  sendFriendRequest,
  acceptFriendRequest,
  removeFriend,
  blockUser,
  unblockUser,
  redeemInvite,
} from '@/services/firebase/functions';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { friendErrorMessage as errorMessage, inviteLink, shareInvite } from '@/utils/friends';
import { BlockedUser, FriendProfile, FriendsOverview, ReportReason } from '@/types';

const FRIEND_CODE_LENGTH = 8;

/** 마지막 접속 시각을 "3시간 전 접속" 꼴로. 서버 시계 기준이라 기기 시계가 틀려도 흔들리지 않는다. */
function formatLastActive(ms: number): string {
  if (!ms) return '접속 기록 없음';
  const min = Math.max(0, Math.floor((serverNow() - ms) / 60000));
  if (min < 5) return '방금 전 접속';
  if (min < 60) return `${min}분 전 접속`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour}시간 전 접속`;
  const day = Math.floor(hour / 24);
  if (day < 7) return `${day}일 전 접속`;
  if (day < 30) return `${Math.floor(day / 7)}주 전 접속`;
  return '한 달 넘게 미접속';
}

/** 목록 한 줄에 필요한 최소 정보 — 친구·요청·차단 목록이 같이 쓴다 */
type RowProfile = Pick<FriendProfile, 'displayName' | 'photoURL'>;

function Avatar({ profile }: { profile: RowProfile }) {
  const [broken, setBroken] = useState(false);
  const size = 40;
  if (profile.photoURL && !broken) {
    return (
      <img
        src={profile.photoURL}
        alt=""
        // 구글 프로필 이미지는 리퍼러가 붙으면 403 이 나는 경우가 있다
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
        style={{ width: size, height: size, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }}
      />
    );
  }
  return (
    <div style={{
      width: size, height: size, borderRadius: '50%', flexShrink: 0,
      background: 'var(--color-surface-light)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 20,
    }}>🐟</div>
  );
}

function Section({ title }: { title: string }) {
  return (
    <p style={{ color: 'var(--color-text-secondary)', fontSize: 12, letterSpacing: 1, padding: '16px 16px 6px' }}>
      {title}
    </p>
  );
}

const listBox: React.CSSProperties = {
  background: 'var(--color-surface)', margin: '0 16px', borderRadius: 12, overflow: 'hidden',
};

const smallBtn = (variant: 'primary' | 'ghost'): React.CSSProperties => ({
  padding: '6px 12px', borderRadius: 8, fontSize: 13, fontWeight: 600, flexShrink: 0,
  background: variant === 'primary' ? 'var(--color-primary)' : 'transparent',
  border: variant === 'primary' ? 'none' : '1px solid var(--color-text-disabled)',
  color: '#fff', cursor: 'pointer',
});

const moreBtn: React.CSSProperties = {
  ...smallBtn('ghost'), border: 'none', color: 'var(--color-text-secondary)', fontSize: 18, padding: '4px 8px',
};

const codeInputStyle = (value: string): React.CSSProperties => ({
  flex: 1, minWidth: 0, padding: '10px 12px', borderRadius: 8,
  background: 'var(--color-bg-light)', border: '1px solid rgba(255,255,255,0.1)',
  color: '#fff', fontSize: 16,
  // 코드 글자 간격은 입력값에만 — 안내 문구(placeholder)까지 벌어지면 읽기 어렵다.
  ...(value ? { letterSpacing: 2, fontFamily: 'monospace' } : {}),
});

const REPORT_REASONS: { id: ReportReason; label: string }[] = [
  { id: 'nickname', label: '부적절한 닉네임·프로필 사진' },
  { id: 'harassment', label: '괴롭힘·불쾌한 행동' },
  { id: 'spam', label: '스팸·반복 요청' },
  { id: 'other', label: '기타' },
];

/** 화면 아래에서 올라오는 선택지 목록. 바깥을 누르면 닫힌다. */
function ActionSheet({ title, options, onClose }: {
  title: string;
  options: { label: string; danger?: boolean; onSelect: () => void }[];
  onClose: () => void;
}) {
  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 200, background: 'rgba(0,0,0,0.55)',
        display: 'flex', alignItems: 'flex-end', justifyContent: 'center',
      }}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{
          width: '100%', maxWidth: 480, background: 'var(--color-surface)',
          borderRadius: '16px 16px 0 0', padding: '12px 12px calc(12px + var(--safe-bottom, 0px))',
        }}
      >
        <p style={{ fontSize: 13, color: 'var(--color-text-secondary)', textAlign: 'center', padding: '6px 0 10px' }}>
          {title}
        </p>
        {[...options, { label: '닫기', onSelect: onClose }].map(o => (
          <button
            key={o.label}
            onClick={o.onSelect}
            style={{
              display: 'block', width: '100%', padding: '14px 0', fontSize: 15, fontWeight: 600,
              borderTop: '1px solid rgba(255,255,255,0.06)',
              color: 'danger' in o && o.danger ? 'var(--color-error)' : '#fff',
            }}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function ProfileRow({ profile, sub, children }: {
  profile: RowProfile;
  sub: string;
  children?: React.ReactNode;
}) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px',
      borderBottom: '1px solid rgba(255,255,255,0.05)',
    }}>
      <Avatar profile={profile} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontWeight: 600, fontSize: 15, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {profile.displayName}
        </div>
        <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginTop: 2 }}>{sub}</div>
      </div>
      {children}
    </div>
  );
}

export default function FriendsPage() {
  const navigate = useNavigate();
  const user = useUserStore(s => s.user);
  const cloud = isCloudUser();
  const [overview, setOverview] = useState<FriendsOverview | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [codeInput, setCodeInput] = useState('');
  const [inviteInput, setInviteInput] = useState('');
  const [toast, setToast] = useState('');
  // ⋯ 메뉴: 친구면 삭제·차단·신고, 받은 요청이면 차단·신고. 신고는 사유 고르기로 한 번 더 들어간다.
  const [menu, setMenu] = useState<{ profile: FriendProfile; kind: 'friend' | 'incoming' } | null>(null);
  const [reportTarget, setReportTarget] = useState<FriendProfile | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(''), 2500);
  };

  const load = useCallback(async () => {
    try {
      const res = await getFriends();
      setOverview(res);
      setLoadError(false);
    } catch (err) {
      console.error('getFriends failed', err);
      setLoadError(true);
    }
  }, []);

  // 계정이 바뀌면(로그아웃 후 다른 계정) 이전 계정 목록이 남지 않게 다시 불러온다.
  useEffect(() => {
    if (!cloud) return;
    setOverview(null);
    void load();
  }, [cloud, user?.id, load]);

  const [handleSend, sending] = useAsyncAction(async () => {
    const code = codeInput.toUpperCase().replace(/[\s-]/g, '');
    if (code.length !== FRIEND_CODE_LENGTH) {
      showToast(`친구 코드는 ${FRIEND_CODE_LENGTH}자리예요`);
      return;
    }
    try {
      const res = await sendFriendRequest({ code });
      playSFX('confirm');
      analytics.friendRequest(res.status);
      setCodeInput('');
      showToast(res.status === 'accepted'
        ? `🎉 ${res.friend.displayName}님과 친구가 됐어요!`
        : `📨 ${res.friend.displayName}님에게 친구 요청을 보냈어요`);
      await load();
    } catch (err) {
      playSFX('error');
      showToast(errorMessage(err, '요청을 보내지 못했어요 — 다시 시도해주세요'));
    }
  });

  const [handleAccept, accepting] = useAsyncAction(async (p: FriendProfile) => {
    try {
      await acceptFriendRequest({ uid: p.uid });
      playSFX('reward');
      analytics.friendAccept();
      showToast(`🎉 ${p.displayName}님과 친구가 됐어요!`);
    } catch (err) {
      playSFX('error');
      showToast(errorMessage(err, '수락하지 못했어요 — 다시 시도해주세요'));
    }
    await load();
  });

  // 거절·취소·삭제는 서버에서 같은 동작(관계 문서 삭제)이다. 문구만 다르게 확인받는다.
  const [handleRemove, removing] = useAsyncAction(async (
    p: FriendProfile,
    kind: 'decline' | 'cancel' | 'unfriend',
  ) => {
    if (kind === 'unfriend') {
      const ok = await useModalStore.getState().confirm({
        emoji: '👋',
        title: '친구 삭제',
        message: `${p.displayName}님을 친구 목록에서 삭제할까요?\n상대에게 따로 알림은 가지 않아요.`,
        confirmText: '삭제',
        tone: 'danger',
      });
      if (!ok) return;
    }
    try {
      await removeFriend({ uid: p.uid });
      playSFX('click');
      if (kind === 'unfriend') showToast('친구를 삭제했어요');
      else if (kind === 'cancel') showToast('요청을 취소했어요');
    } catch (err) {
      playSFX('error');
      showToast(errorMessage(err, '처리하지 못했어요 — 다시 시도해주세요'));
    }
    await load();
  });

  const handleCopyCode = async () => {
    if (!overview) return;
    playSFX('click');
    try {
      await navigator.clipboard.writeText(overview.friendCode);
      showToast('📋 친구 코드를 복사했어요');
    } catch {
      // 클립보드 권한이 없는 환경 — 코드를 크게 보여 줘서 직접 옮겨 적게 한다.
      await useModalStore.getState().alert({
        emoji: '📋',
        title: '내 친구 코드',
        message: overview.friendCode,
        tone: 'info',
      });
    }
  };

  // 차단은 친구 삭제를 겸한다. report 가 있으면 신고까지 한 번에 남긴다.
  const [handleBlock, blocking] = useAsyncAction(async (p: FriendProfile, reason?: ReportReason) => {
    const ok = await useModalStore.getState().confirm({
      emoji: reason ? '🚨' : '🚫',
      title: reason ? '신고하고 차단' : '차단',
      message: `${p.displayName}님을 ${reason ? '신고하고 ' : ''}차단할까요?\n친구에서 삭제되고, 서로 친구 요청을 보낼 수 없어요.\n차단은 이 화면 맨 아래에서 풀 수 있어요.`,
      confirmText: reason ? '신고하고 차단' : '차단',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await blockUser({ uid: p.uid, ...(reason ? { report: { reason } } : {}) });
      playSFX('click');
      analytics.friendBlock(!!reason);
      showToast(reason ? '신고를 접수하고 차단했어요' : '차단했어요');
    } catch (err) {
      playSFX('error');
      showToast(errorMessage(err, '처리하지 못했어요 — 다시 시도해주세요'));
    }
    await load();
  });

  const [handleUnblock, unblocking] = useAsyncAction(async (b: BlockedUser) => {
    try {
      await unblockUser({ uid: b.uid });
      playSFX('click');
      showToast(`${b.displayName}님 차단을 풀었어요`);
    } catch (err) {
      playSFX('error');
      showToast(errorMessage(err, '처리하지 못했어요 — 다시 시도해주세요'));
    }
    await load();
  });

  const [handleShareInvite, sharingInvite] = useAsyncAction(async () => {
    if (!overview) return;
    playSFX('click');
    const result = await shareInvite(overview.friendCode);
    analytics.inviteShare(result);
    if (result === 'copied') showToast('📋 초대 링크를 복사했어요');
    else if (result === 'failed') {
      // 공유도 복사도 안 되는 환경 — 링크를 보여 줘서 직접 옮기게 한다(코드 복사 실패 때와 같은 방식).
      await useModalStore.getState().alert({
        emoji: '📨',
        title: '초대 링크',
        message: inviteLink(overview.friendCode),
        tone: 'info',
      });
    }
  });

  const [handleRedeem, redeeming] = useAsyncAction(async () => {
    const code = inviteInput.toUpperCase().replace(/[\s-]/g, '');
    if (code.length !== FRIEND_CODE_LENGTH) {
      showToast(`초대 코드는 ${FRIEND_CODE_LENGTH}자리예요`);
      return;
    }
    try {
      const res = await redeemInvite({ code });
      playSFX('reward');
      analytics.inviteRedeem();
      setInviteInput('');
      await useModalStore.getState().alert({
        emoji: '🎁',
        title: '초대 보상',
        message: res.friended
          ? `희귀 알을 받았어요! ${res.friend.displayName}님과 친구가 됐어요.\n알은 수조 화면 인큐베이터에 있어요.`
          : '희귀 알을 받았어요! 알은 수조 화면 인큐베이터에 있어요.',
        tone: 'info',
      });
    } catch (err) {
      playSFX('error');
      showToast(errorMessage(err, '코드를 넣지 못했어요 — 다시 시도해주세요'));
    }
    await load();
  });

  // 상한에 걸릴 게 뻔하면 수조 화면까지 가지 않고 여기서 알려 준다(최종 판정은 서버).
  const handleVisit = (p: FriendProfile) => {
    if (!overview) return;
    const visited = overview.visitedToday.includes(p.uid);
    if (!visited && overview.visitedToday.length >= overview.visitLimit) {
      playSFX('error');
      showToast(`오늘은 친구 수조를 ${overview.visitLimit}곳까지 볼 수 있어요`);
      return;
    }
    playSFX('click');
    navigate(`/friends/${encodeURIComponent(p.uid)}`);
  };

  const busy = sending || accepting || removing || blocking || unblocking || redeeming;
  const inviteDaysLeft = overview && overview.invite.redeemDeadline > 0
    ? Math.max(1, Math.ceil((overview.invite.redeemDeadline - serverNow()) / 86_400_000))
    : 0;

  if (!cloud) {
    return (
      <div className="page" style={{ display: 'flex', flexDirection: 'column' }}>
        <div className="page-header">친구</div>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16, padding: 24 }}>
          <span style={{ fontSize: 64 }}>👥</span>
          <h2 style={{ fontSize: 18, fontWeight: 600 }}>로그인하면 친구를 만들 수 있어요</h2>
          <p style={{ color: 'var(--color-text-secondary)', textAlign: 'center', lineHeight: 1.6 }}>
            게스트 데이터는 이 기기에만 저장돼서<br />친구와 수조를 주고받을 수 없어요.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="page" style={{ paddingBottom: 24 }}>
      <div className="page-header">친구</div>

      {!overview && !loadError && (
        <p style={{ textAlign: 'center', color: 'var(--color-text-secondary)', padding: 40 }}>불러오는 중...</p>
      )}

      {loadError && !overview && (
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, padding: 40 }}>
          <p style={{ color: 'var(--color-text-secondary)' }}>친구 목록을 불러오지 못했어요.</p>
          <button className="btn btn-ghost" style={{ padding: '10px 20px', fontSize: 14 }} onClick={() => void load()}>
            다시 시도
          </button>
        </div>
      )}

      {overview && (
        <>
          {/* 내 친구 코드 */}
          <div style={{
            ...listBox, padding: 16,
            display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
          }}>
            <div>
              <div style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>내 친구 코드</div>
              <div style={{ fontSize: 24, fontWeight: 700, letterSpacing: 3, fontFamily: 'monospace', marginTop: 4 }}>
                {overview.friendCode}
              </div>
            </div>
            <button style={smallBtn('ghost')} onClick={() => void handleCopyCode()}>📋 복사</button>
          </div>

          {/* 친구 초대 — 내 코드가 곧 초대 코드 */}
          <div style={{ ...listBox, marginTop: 8, padding: 16, display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 600, fontSize: 14 }}>🥚 친구 초대하고 희귀 알 받기</div>
              <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginTop: 4, lineHeight: 1.5 }}>
                새로 가입한 친구가 7일 안에 내 코드를 넣으면 둘 다 받아요
                <br />초대 {overview.invite.count}명 · 보상 {Math.min(overview.invite.count, overview.invite.rewardMax)}/{overview.invite.rewardMax}
              </div>
            </div>
            <button
              style={{ ...smallBtn('primary'), opacity: sharingInvite ? 0.5 : 1 }}
              disabled={sharingInvite}
              onClick={handleShareInvite}
            >
              📨 초대하기
            </button>
          </div>

          {/* 초대 코드 넣기 — 가입 7일 안, 아직 안 넣은 사람만 */}
          {inviteDaysLeft > 0 && (
            <>
              <Section title={`초대받았나요? · ${inviteDaysLeft}일 남음`} />
              <div style={{ ...listBox, padding: 12 }}>
                <p style={{ fontSize: 12, color: 'var(--color-text-secondary)', margin: '0 4px 8px', lineHeight: 1.5 }}>
                  초대해 준 친구의 코드를 넣으면 둘 다 희귀 알을 받고 바로 친구가 돼요. 한 번만 넣을 수 있어요.
                </p>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    value={inviteInput}
                    onChange={e => setInviteInput(e.target.value.toUpperCase())}
                    onKeyDown={e => { if (e.key === 'Enter') handleRedeem(); }}
                    placeholder="초대 코드 8자리"
                    maxLength={FRIEND_CODE_LENGTH + 2}
                    autoCapitalize="characters"
                    autoComplete="off"
                    spellCheck={false}
                    style={codeInputStyle(inviteInput)}
                  />
                  <button
                    style={{ ...smallBtn('primary'), padding: '10px 16px', opacity: busy ? 0.5 : 1 }}
                    disabled={busy}
                    onClick={handleRedeem}
                  >
                    받기
                  </button>
                </div>
              </div>
            </>
          )}

          {/* 친구 추가 */}
          <Section title="친구 추가" />
          <div style={{ ...listBox, padding: 12, display: 'flex', gap: 8 }}>
            <input
              value={codeInput}
              onChange={e => setCodeInput(e.target.value.toUpperCase())}
              onKeyDown={e => { if (e.key === 'Enter') handleSend(); }}
              placeholder="친구 코드 8자리"
              maxLength={FRIEND_CODE_LENGTH + 2}
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
              style={codeInputStyle(codeInput)}
            />
            <button
              style={{ ...smallBtn('primary'), padding: '10px 16px', opacity: busy ? 0.5 : 1 }}
              disabled={busy}
              onClick={handleSend}
            >
              요청
            </button>
          </div>

          {/* 받은 요청 */}
          {overview.incoming.length > 0 && (
            <>
              <Section title={`받은 요청 ${overview.incoming.length}`} />
              <div style={listBox}>
                {overview.incoming.map(p => (
                  <ProfileRow key={p.uid} profile={p} sub={`Lv.${p.level} · 도감 ${p.speciesCount}종`}>
                    <button style={smallBtn('primary')} disabled={busy} onClick={() => handleAccept(p)}>수락</button>
                    <button style={smallBtn('ghost')} disabled={busy} onClick={() => handleRemove(p, 'decline')}>거절</button>
                    <button
                      style={moreBtn}
                      disabled={busy}
                      aria-label="더보기"
                      onClick={() => { playSFX('click'); setMenu({ profile: p, kind: 'incoming' }); }}
                    >
                      ⋯
                    </button>
                  </ProfileRow>
                ))}
              </div>
            </>
          )}

          {/* 친구 목록 */}
          <Section title={overview.friends.length > 0
            ? `친구 ${overview.friends.length} · 오늘 ${overview.visitedToday.length}/${overview.visitLimit}곳 방문`
            : '친구 0'} />
          <div style={listBox}>
            {overview.friends.length === 0 ? (
              <p style={{ padding: '20px 16px', fontSize: 13, color: 'var(--color-text-secondary)', textAlign: 'center', lineHeight: 1.6 }}>
                아직 친구가 없어요.<br />내 친구 코드를 알려 주거나 친구의 코드를 입력해 보세요.
              </p>
            ) : overview.friends.map(p => (
              <ProfileRow
                key={p.uid}
                profile={p}
                sub={`Lv.${p.level} · ${formatLastActive(p.lastActiveAt)}`}
              >
                <button
                  style={smallBtn(overview.visitedToday.includes(p.uid) ? 'ghost' : 'primary')}
                  disabled={busy}
                  onClick={() => handleVisit(p)}
                >
                  {overview.visitedToday.includes(p.uid) ? '다시 보기' : '놀러 가기'}
                </button>
                <button
                  style={moreBtn}
                  disabled={busy}
                  aria-label="더보기"
                  onClick={() => { playSFX('click'); setMenu({ profile: p, kind: 'friend' }); }}
                >
                  ⋯
                </button>
              </ProfileRow>
            ))}
          </div>

          {/* 보낸 요청 */}
          {overview.outgoing.length > 0 && (
            <>
              <Section title={`보낸 요청 ${overview.outgoing.length}`} />
              <div style={listBox}>
                {overview.outgoing.map(p => (
                  <ProfileRow key={p.uid} profile={p} sub="수락을 기다리는 중">
                    <button style={smallBtn('ghost')} disabled={busy} onClick={() => handleRemove(p, 'cancel')}>취소</button>
                  </ProfileRow>
                ))}
              </div>
            </>
          )}

          {/* 차단한 사용자 */}
          {overview.blocked.length > 0 && (
            <>
              <Section title={`차단한 사용자 ${overview.blocked.length}`} />
              <div style={listBox}>
                {overview.blocked.map(b => (
                  <ProfileRow key={b.uid} profile={b} sub="서로 친구 요청을 보낼 수 없어요">
                    <button style={smallBtn('ghost')} disabled={busy} onClick={() => handleUnblock(b)}>차단 해제</button>
                  </ProfileRow>
                ))}
              </div>
            </>
          )}
        </>
      )}

      {menu && (
        <ActionSheet
          title={menu.profile.displayName}
          onClose={() => setMenu(null)}
          options={[
            ...(menu.kind === 'friend'
              ? [{ label: '친구 삭제', onSelect: () => { setMenu(null); handleRemove(menu.profile, 'unfriend'); } }]
              : []),
            { label: '차단', danger: true, onSelect: () => { setMenu(null); handleBlock(menu.profile); } },
            { label: '신고', danger: true, onSelect: () => { setMenu(null); setReportTarget(menu.profile); } },
          ]}
        />
      )}

      {reportTarget && (
        <ActionSheet
          title={`${reportTarget.displayName}님을 신고하는 이유`}
          onClose={() => setReportTarget(null)}
          options={REPORT_REASONS.map(r => ({
            label: r.label,
            onSelect: () => { setReportTarget(null); handleBlock(reportTarget, r.id); },
          }))}
        />
      )}

      {toast && (
        <div style={{
          position: 'fixed', bottom: 90, left: '50%', transform: 'translateX(-50%)',
          background: 'rgba(0,0,0,0.85)', color: '#fff', padding: '10px 20px', borderRadius: 20,
          fontSize: 14, fontWeight: 600, zIndex: 100, whiteSpace: 'nowrap', pointerEvents: 'none',
        }}>
          {toast}
        </div>
      )}
    </div>
  );
}
