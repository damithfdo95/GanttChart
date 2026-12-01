import { useEffect, useMemo } from 'react';
import { readStash } from '../lib/sync/device';
import { downloadTextFile } from '../lib/export/download';
import { useSharedSync } from '../app/shared-sync';
import { useAppStateCtx, useReportsStateCtx } from '../app/state-contexts';
import { t, type TranslationKey } from '../i18n';
import { dictionaries } from '../i18n/dictionaries';
import { overPlannedProjects } from '../lib/sync/syncDoctor';
import type { SyncStatus as Status } from '../lib/sync/client';

const STATUS: Record<Status, { key: TranslationKey; symbol: string; tone: string }> = {
  connecting: { key: 'shared.status.connecting', symbol: '…', tone: 'saving' },
  synced: { key: 'shared.status.synced', symbol: '✓', tone: 'saved' },
  syncing: { key: 'shared.status.syncing', symbol: '…', tone: 'saving' },
  offline: { key: 'shared.status.offline', symbol: '⚠', tone: 'saving' },
  readonly: { key: 'shared.status.readonly', symbol: '👁', tone: 'saved' },
  'session-expired': { key: 'shared.status.expired', symbol: '⚠', tone: 'error' },
  'access-revoked': { key: 'shared.status.revoked', symbol: '⚠', tone: 'error' },
  'storage-moved': { key: 'shared.status.moved', symbol: '⚠', tone: 'error' },
  'tenant-deleted': { key: 'shared.status.deleted', symbol: '⚠', tone: 'error' },
  'role-changed': { key: 'shared.status.roleChanged', symbol: '⚠', tone: 'error' },
  error: { key: 'shared.status.error', symbol: '⚠', tone: 'error' },
  stopped: { key: 'shared.status.stopped', symbol: '–', tone: 'saving' },
};

/** Header chip: text + symbol (never colour alone), announced politely to assistive technology. */
export function SyncStatusIndicator() {
  const shared = useSharedSync();
  const { state } = useAppStateCtx();
  const lang = state.language;
  if (!shared.enabled || shared.sync === null) return null;
  const { status, pending } = shared.sync;
  // Silent while healthy: the chip appears only when work is at risk (offline
  // with unsent changes) or something failed. Full banners cover the rest.
  const HIDDEN: readonly Status[] = ['connecting', 'synced', 'syncing', 'readonly', 'stopped'];
  if (HIDDEN.includes(status)) return null;
  const entry = STATUS[status];
  const label =
    status === 'syncing' && pending > 0
      ? t(lang, 'shared.status.syncingPending', { count: pending })
      : status === 'offline' && pending > 0
        ? t(lang, 'shared.status.offlinePending', { count: pending })
        : t(lang, entry.key);
  const who = shared.sync.you ?? shared.identity;
  return (
    <span className={`save-status save-${entry.tone}`} role="status" title={who === null ? undefined : t(lang, 'shared.signedInAs', { email: who.email })}>
      <span aria-hidden="true">{entry.symbol}</span> {label}
    </span>
  );
}

/** Notices that need a person's attention: conflicts, read-only, ended sign-in, sync errors. */
export function SyncBanners() {
  const shared = useSharedSync();
  const { state } = useAppStateCtx();
  const reports = useReportsStateCtx();
  const lang = state.language;
  // A role change ends the connection on purpose; with nothing waiting to be sent the page simply reloads into the new role.
  const roleChanged = shared.sync?.status === 'role-changed';
  const waiting = shared.sync?.pending ?? 0;
  useEffect(() => {
    if (!roleChanged || waiting > 0) return;
    const id = window.setTimeout(() => window.location.reload(), 1500);
    return () => window.clearTimeout(id);
  }, [roleChanged, waiting]);

  // The server says WHY it refused a change (a short code). Known codes get a plain explanation; anything else
  // (a newer server rule, an unmapped code) still shows its RAW code — the reason must never be invisible.
  const lastError = [...shared.notices].reverse().find((n) => n.kind === 'error');
  const reasonKey = lastError?.kind === 'error' ? (`shared.reject.${lastError.message}` as TranslationKey) : null;
  const reasonText =
    lastError === undefined
      ? null
      : t(lang, 'shared.banner.errorWhy', {
          reason: reasonKey !== null && reasonKey in dictionaries.en ? t(lang, reasonKey) : lastError.message,
        });
  // The sync doctor: for the over-plan refusal, name the exact projects (from
  // THIS device's local state — the refused change was built from it), so the
  // SV knows which project to fix without a console command.
  const overPlanned = useMemo(
    () => (lastError?.message === 'executed_exceeds_planned' ? overPlannedProjects(reports.state.projects) : []),
    [lastError?.message, reports.state.projects],
  );

  if (!shared.enabled) return null;
  const status = shared.sync?.status;

  const downloadStash = (): void => {
    void readStash().then((edits) => {
      downloadTextFile('ganttchart-my-versions.json', 'application/json', JSON.stringify({ app: 'ganttchart', kind: 'conflict-stash', exportedAt: new Date().toISOString(), edits }, null, 2));
    });
  };

  return (
    <>
      {status === 'session-expired' ? (
        <div className="app-banner" role="alert">
          <div className="app-banner-body">
            <strong>{t(lang, 'shared.banner.expiredTitle')}</strong>
            <span>{t(lang, 'shared.banner.expiredBody')}</span>
          </div>
          <div className="app-banner-actions">
            <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
              {t(lang, 'shared.banner.reload')}
            </button>
          </div>
        </div>
      ) : null}
      {status === 'access-revoked' || status === 'storage-moved' || status === 'tenant-deleted' ? (
        <div className="app-banner" role="alert">
          <div className="app-banner-body">
            <strong>{t(lang, status === 'access-revoked' ? 'shared.banner.revokedTitle' : status === 'storage-moved' ? 'shared.banner.movedTitle' : 'shared.banner.deletedTitle')}</strong>
            <span>{t(lang, status === 'access-revoked' ? 'shared.banner.revokedBody' : status === 'storage-moved' ? 'shared.banner.movedBody' : 'shared.banner.deletedBody')}</span>
          </div>
          <div className="app-banner-actions">
            <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
              {t(lang, 'shared.banner.reload')}
            </button>
          </div>
        </div>
      ) : null}
      {status === 'role-changed' ? (
        <div className="app-banner" role="alert">
          <div className="app-banner-body">
            <strong>{t(lang, 'shared.banner.roleChangedTitle')}</strong>
            <span>{t(lang, 'shared.banner.roleChangedBody')}</span>
          </div>
          <div className="app-banner-actions">
            <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
              {t(lang, 'shared.banner.reload')}
            </button>
          </div>
        </div>
      ) : null}
      {status === 'readonly' ? (
        <div className="app-banner" role="status">
          <div className="app-banner-body">
            <strong>{t(lang, 'shared.banner.readonlyTitle')}</strong>
            <span>{t(lang, 'shared.banner.readonlyBody')}</span>
          </div>
        </div>
      ) : null}
      {status === 'error' ? (
        <div className="app-banner" role="alert">
          <div className="app-banner-body">
            <strong>{t(lang, 'shared.banner.errorTitle')}</strong>
            {reasonText === null ? null : <span>{reasonText}</span>}
            {overPlanned.length > 0 ? (
              <span>
                {t(lang, 'shared.banner.overPlan', {
                  projects: overPlanned.map((p) => `${p.projectId} "${p.name}": ${p.completed}/${p.totalCases}`).join(' / '),
                })}
              </span>
            ) : null}
          </div>
          <div className="app-banner-actions">
            <button type="button" className="btn" onClick={shared.retryNow}>
              {t(lang, 'shared.banner.retry')}
            </button>
          </div>
        </div>
      ) : null}
      {shared.notices.map((notice, index) =>
        notice.kind === 'conflict' ? (
          <div className="app-banner" role="alert" key={`c${index}`}>
            <div className="app-banner-body">
              <strong>{t(lang, 'shared.banner.conflictTitle')}</strong>
              <span>{t(lang, 'shared.banner.conflictBody', { count: notice.keys.length })}</span>
            </div>
            <div className="app-banner-actions">
              <button type="button" className="btn" onClick={downloadStash}>
                {t(lang, 'shared.banner.downloadMine')}
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => shared.dismissNotice(index)}>
                {t(lang, 'persistence.dismiss')}
              </button>
            </div>
          </div>
        ) : null,
      )}
    </>
  );
}

