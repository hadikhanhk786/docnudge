import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { formatDate } from '../../shared/messages';
import { ClientActions } from '../components/ClientActions';
import { ProgressRail, segmentsFromCounts } from '../components/ProgressRail';
import { useI18n } from '../i18n';
import { useApi } from '../lib/api';
import { downloadCsv, requestsToCsv } from '../lib/csv';
import { todayIso } from '../lib/format';
import type { Firm, RequestRow } from '../lib/types';

export default function Dashboard() {
  const { t, lang } = useI18n();
  const api = useApi();
  const [firm, setFirm] = useState<Firm | null>(null);
  const [emailsLeft, setEmailsLeft] = useState<number | null>(null);
  const [rows, setRows] = useState<RequestRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [params, setParams] = useSearchParams();
  const q = params.get('filter');
  const filter: 'all' | 'open' | 'complete' | 'overdue' =
    q === 'open' || q === 'complete' || q === 'overdue' ? q : 'all';
  const setFilter = (f: typeof filter) => setParams(f === 'all' ? {} : { filter: f }, { replace: true });

  const load = useCallback(async () => {
    try {
      const [me, list] = await Promise.all([
        api.get<{ firm: Firm; emailsLeft: number }>('/me'),
        api.get<{ requests: RequestRow[] }>('/requests'),
      ]);
      setFirm(me.firm);
      setEmailsLeft(me.emailsLeft);
      setRows(list.requests);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  if (failed) return <p className="hint bad" role="alert">{t('error_generic')}</p>;
  if (!rows || !firm) return <p className="hint">…</p>;

  const today = todayIso();
  const isOverdue = (r: RequestRow) => r.status === 'open' && r.due_date !== null && r.due_date < today;
  const shown = rows.filter((r) => filter === 'all' || (filter === 'overdue' ? isOverdue(r) : r.status === filter));

  return (
    <>
      <div className="page-head">
        <h1>{t('dash_title')}</h1>
        <div className="head-actions">
          {rows.length > 0 && (
            <button type="button" className="btn ghost" onClick={() => downloadCsv(`requests-${todayIso()}.csv`, requestsToCsv(shown))}>
              {t('btn_export_csv')}
            </button>
          )}
          <Link className="btn primary" to="/new">
            {t('btn_new_request')}
          </Link>
        </div>
      </div>
      {emailsLeft !== null && <p className="hint">{t('emails_left', { n: emailsLeft })}</p>}

      {rows.length === 0 ? (
        <section className="empty">
          <h2>{t('dash_empty_title')}</h2>
          <p>{t('dash_empty_body')}</p>
        </section>
      ) : (
        <>
        <select aria-label={t('filter_label')} value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)}>
          <option value="all">{t('filter_all')}</option>
          <option value="open">{t('filter_open')}</option>
          <option value="complete">{t('status_complete')}</option>
          <option value="overdue">{t('filter_overdue')}</option>
        </select>
        <span className="hint">{t('filter_count', { n: shown.length, total: rows.length })}</span>
        {shown.length === 0 && <p className="hint">{t('filter_none')}</p>}
        <ul className="list">
          {shown.map((r) => {
            const total = r.required_total ?? 0;
            const done = r.required_done ?? 0;
            const overdue = isOverdue(r);
            return (
              <li className="row" key={r.id}>
                <div className="row-main">
                  <Link to={`/request/${r.id}`} className="row-title">
                    {r.client_name}
                  </Link>
                  <p className="row-sub">{r.title}</p>
                  <p className="row-meta">
                    {r.status === 'complete' ? (
                      <span className="chip ok">{t('status_complete')}</span>
                    ) : r.due_date ? (
                      <span className={overdue ? 'chip bad' : 'chip off'}>
                        {overdue ? t('overdue', { date: formatDate(r.due_date, lang) }) : t('due', { date: formatDate(r.due_date, lang) })}
                      </span>
                    ) : (
                      <span className="chip off">{t('no_deadline')}</span>
                    )}
                  </p>
                </div>
                <div className="row-progress">
                  <ProgressRail segments={segmentsFromCounts(total, done)} />
                  <p className="row-count">{t('progress', { done, total })}</p>
                </div>
                <ClientActions req={r} firmName={firm.name} onChanged={load} />
              </li>
            );
          })}
        </ul>
        </>
      )}
    </>
  );
}
