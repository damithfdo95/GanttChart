import { useState } from 'react';
import { useReportsStateCtx } from '../../app/state-contexts';
import { useAccess } from '../../app/access';
import type { Language, LeaveRequestRecord } from '../../types';

/**
 * One entry per business day of the range (the shared-workspace SERVER derives
 * the real per-day minutes from the member's work schedule and discards these;
 * the local mode keeps them, so it approximates the standard Mon–Fri 450-minute
 * template the server falls back to).
 */
function leaveDays(from: string, to: string): Array<{ date: string; requestedMinutes: number }> {
  const days: Array<{ date: string; requestedMinutes: number }> = [];
  for (let ms = Date.parse(`${from}T00:00:00Z`); ms < Date.parse(`${to}T00:00:00Z`); ms += 86_400_000) {
    const weekday = new Date(ms).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    days.push({ date: new Date(ms).toISOString().slice(0, 10), requestedMinutes: 450 });
  }
  return days;
}

/** POST to the tenant API the way the Worker requires: same-origin credentials AND the CSRF intent header. */
async function postTenant(path: string, body: unknown): Promise<Response> {
  return fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', Accept: 'application/json', 'X-GC-Intent': 'ui' },
    body: JSON.stringify(body),
  });
}

export function CalendarTab({ lang, today }: { lang: Language; today: string }) {
  const reports = useReportsStateCtx(); const access = useAccess(); const s = reports.state;
  const [start, setStart] = useState(today); const [end, setEnd] = useState(today); const [type, setType] = useState(s.settings.leaveTypes?.[0]?.id ?? 'annual');
  const [error, setError] = useState<string | null>(null);
  // In a shared workspace the request must be the person's OWN member profile
  // (the server rejects anything else): without one there is nothing to file,
  // so submit stays disabled instead of silently targeting someone else.
  const ownMemberId = access.ownMemberId;
  const memberId = ownMemberId ?? (access.role === null ? s.rcsMembers?.[0]?.id ?? '' : '');
  const submit = async () => {
    if (!memberId || end < start) return;
    const exclusive = new Date(Date.parse(`${end}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    const request: LeaveRequestRecord = { id: `LV-${crypto.randomUUID()}`, memberId, leaveTypeId: type, startDate: start, endDate: exclusive, status: 'PENDING', submittedAt: new Date().toISOString(), days: leaveDays(start, exclusive) };
    setError(null);
    if (access.role === null) { reports.upsertLeaveRequest(request); return; }
    // Shared workspace: the record arrives back through live sync; a failure must be SEEN, not swallowed.
    try {
      const res = await postTenant('/api/tenant/leave', request);
      if (!res.ok) setError(`leave_submit_failed_${res.status}`);
    } catch {
      setError('leave_submit_offline');
    }
  };
  const decide = async (id: string, status: 'APPROVED' | 'REJECTED') => {
    const row = (s.leaveRequests ?? []).find((x) => x.id === id);
    if (!row) return;
    setError(null);
    if (access.role === null) { reports.upsertLeaveRequest({ ...row, status, decidedAt: new Date().toISOString() }); return; }
    try {
      const res = await postTenant(`/api/tenant/leave/${encodeURIComponent(id)}/decide`, { status });
      if (!res.ok) setError(`leave_decide_failed_${res.status}`);
    } catch {
      setError('leave_decide_offline');
    }
  };
  const member = new Map((s.rcsMembers ?? []).map((m) => [m.id, m.name]));
  return <section className="dr-section"><h2>{lang === 'ja' ? 'カレンダーと休暇' : 'Calendar & Leave'}</h2>
    {error !== null ? <p role="alert" className="dr-message error">{lang === 'ja' ? '保存できませんでした: ' : 'Could not save: '}{error}</p> : null}
    <div className="form-grid"><label>{lang === 'ja' ? '休暇種別' : 'Leave type'}<select value={type} onChange={(e) => setType(e.target.value)}>{(s.settings.leaveTypes ?? [{ id: 'annual', name: 'Annual', paid: true }, { id: 'sick', name: 'Sick', paid: true }, { id: 'unpaid', name: 'Unpaid', paid: false }]).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label><label>{lang === 'ja' ? '開始' : 'From'}<input type="date" value={start} onChange={(e) => setStart(e.target.value)} /></label><label>{lang === 'ja' ? '終了' : 'To'}<input type="date" value={end} onChange={(e) => setEnd(e.target.value)} /></label><button type="button" className="btn btn-primary" disabled={memberId === ''} onClick={submit}>{lang === 'ja' ? '休暇を申請' : 'Request leave'}</button></div><table className="data-table"><thead><tr><th>{lang === 'ja' ? 'メンバー' : 'Member'}</th><th>{lang === 'ja' ? '期間' : 'Period'}</th><th>{lang === 'ja' ? '種別' : 'Type'}</th><th>{lang === 'ja' ? 'ステータス' : 'Status'}</th><th /></tr></thead><tbody>{(s.leaveRequests ?? []).map((x) => <tr key={x.id}><td>{member.get(x.memberId) ?? x.memberId}</td><td>{x.startDate} – {x.endDate}</td><td>{x.leaveTypeId}</td><td>{x.status}</td><td>{access.canManage && x.status === 'PENDING' ? <><button type="button" className="btn" onClick={() => decide(x.id, 'APPROVED')}>{lang === 'ja' ? '承認' : 'Approve'}</button><button type="button" className="btn" onClick={() => decide(x.id, 'REJECTED')}>{lang === 'ja' ? '却下' : 'Reject'}</button></> : null}</td></tr>)}</tbody></table></section>;
}
