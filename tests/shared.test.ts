import { Webhook } from 'standardwebhooks';
import { describe, expect, it } from 'vitest';
import { planForEvent, verifyWebhook } from '../shared/billing';
import { completeEmail, requestEmail } from '../shared/emailTemplates';
import { requestsToCsv } from '../src/lib/csv';
import type { RequestRow } from '../src/lib/types';
import { buildLink, capRemaining, type Sql } from '../shared/mailer';
import { formatDate, waLink, waMessage } from '../shared/messages';
import { ALL_TEMPLATES, REGIONS, getTemplate, suggestDueDate, templatesForRegion } from '../shared/packs';
import { MAX_REMINDERS, nextReminderAt } from '../shared/reminders';
import { inSendWindow, SEND_WINDOWS } from '../shared/schedule';
import { makeToken, verifyToken } from '../shared/tokens';
import arDict from '../src/locales/ar.json';
import enDict from '../src/locales/en.json';

const SECRET = 'test-secret';
const ID = '3f2b8c1e-7a4d-4e9b-8c55-0d1f2a3b4c5d';

describe('client link tokens', () => {
  it('round-trips', async () => {
    const token = await makeToken(SECRET, ID, 1);
    expect(await verifyToken(SECRET, token)).toEqual({ requestId: ID, version: 1 });
  });

  it('rejects wrong secret, tampered signature, tampered version and junk', async () => {
    const token = await makeToken(SECRET, ID, 1);
    expect(await verifyToken('another-secret', token)).toBeNull();
    expect(await verifyToken(SECRET, token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a'))).toBeNull();
    expect(await verifyToken(SECRET, token.replace('.1.', '.2.'))).toBeNull();
    expect(await verifyToken(SECRET, 'nonsense')).toBeNull();
    expect(await verifyToken(SECRET, `${ID}.1.`)).toBeNull();
    expect(await verifyToken(SECRET, `not-a-uuid.1.abc`)).toBeNull();
  });

  it('gives every link version a different signature (so rotating revokes old links)', async () => {
    expect(await makeToken(SECRET, ID, 1)).not.toBe(await makeToken(SECRET, ID, 2));
  });

  it('rejects a valid signature reused with a different request id', async () => {
    const [, version, sig] = (await makeToken(SECRET, ID, 1)).split('.');
    const otherId = ID.replace('3f2b8c1e', '3f2b8c1f');
    expect(await verifyToken(SECRET, `${otherId}.${version}.${sig}`)).toBeNull();
    expect(await verifyToken(SECRET, `${ID.toUpperCase()}.${version}.${sig}`)).toBeNull();
  });

  it('is deterministic and rejects malformed shapes', async () => {
    const token = await makeToken(SECRET, ID, 3);
    expect(await makeToken(SECRET, ID, 3)).toBe(token);
    expect(await verifyToken(SECRET, `${token}.extra`)).toBeNull();
    expect(await verifyToken(SECRET, `${ID}.1234567.${token.split('.')[2]}`)).toBeNull();
    expect(await verifyToken(SECRET, `${ID}.-1.${token.split('.')[2]}`)).toBeNull();
  });
});

describe('reminder cadence', () => {
  const now = new Date('2026-10-03T00:00:00Z');
  const inDays = (n: number) => new Date(now.getTime() + n * 86_400_000);

  it('every 3 days when there is no due date or it is far away', () => {
    expect(nextReminderAt({ now, dueDate: null, sent: 0 })).toEqual(inDays(3));
    expect(nextReminderAt({ now, dueDate: inDays(30), sent: 2 })).toEqual(inDays(3));
  });
  it('every 2 days in the last week', () => {
    expect(nextReminderAt({ now, dueDate: inDays(6), sent: 1 })).toEqual(inDays(2));
  });
  it('daily in the last 2 days and after the due date', () => {
    expect(nextReminderAt({ now, dueDate: inDays(1), sent: 1 })).toEqual(inDays(1));
    expect(nextReminderAt({ now, dueDate: inDays(-4), sent: 1 })).toEqual(inDays(1));
  });
  it('stops after the maximum number of reminders', () => {
    expect(nextReminderAt({ now, dueDate: null, sent: MAX_REMINDERS })).toBeNull();
  });
  it('still sends the last allowed reminder', () => {
    expect(nextReminderAt({ now, dueDate: null, sent: MAX_REMINDERS - 1 })).toEqual(inDays(3));
  });
  it('switches cadence exactly at the 7 and 2 day boundaries', () => {
    expect(nextReminderAt({ now, dueDate: inDays(7), sent: 1 })).toEqual(inDays(2));
    expect(nextReminderAt({ now, dueDate: inDays(8), sent: 1 })).toEqual(inDays(3));
    expect(nextReminderAt({ now, dueDate: inDays(2), sent: 1 })).toEqual(inDays(1));
    expect(nextReminderAt({ now, dueDate: inDays(3), sent: 1 })).toEqual(inDays(2));
  });
  it('rounds a part-day remainder up to the next cadence tier', () => {
    const justOver = (days: number) => new Date(now.getTime() + days * 86_400_000 + 1);
    expect(nextReminderAt({ now, dueDate: justOver(2), sent: 0 })).toEqual(inDays(2));
    expect(nextReminderAt({ now, dueDate: justOver(7), sent: 0 })).toEqual(inDays(3));
  });
  it('is daily when due right now or long overdue', () => {
    expect(nextReminderAt({ now, dueDate: now, sent: 1 })).toEqual(inDays(1));
    expect(nextReminderAt({ now, dueDate: inDays(-365), sent: 1 })).toEqual(inDays(1));
  });
  it('still schedules daily for an overdue request one reminder below the cap', () => {
    expect(nextReminderAt({ now, dueDate: inDays(-2), sent: MAX_REMINDERS - 1 })).toEqual(inDays(1));
  });
  it('is daily when the due date is only minutes away', () => {
    const soon = new Date(now.getTime() + 5 * 60_000);
    expect(nextReminderAt({ now, dueDate: soon, sent: 0 })).toEqual(inDays(1));
  });
  it('does not mutate the now date it is given', () => {
    const before = now.getTime();
    nextReminderAt({ now, dueDate: null, sent: 0 });
    expect(now.getTime()).toBe(before);
  });
});

describe('daily email cap', () => {
  const sqlWith = (n: number) => (async () => [{ n }]) as unknown as Sql;

  it('subtracts emails already sent from the cap', async () => {
    expect(await capRemaining(sqlWith(4), '10')).toBe(6);
  });
  it('never goes below zero', async () => {
    expect(await capRemaining(sqlWith(25), '10')).toBe(0);
  });
  it('defaults to 90 when no cap is configured', async () => {
    expect(await capRemaining(sqlWith(0))).toBe(90);
  });
  it('is zero when sent equals the cap', async () => {
    expect(await capRemaining(sqlWith(10), '10')).toBe(0);
  });
  it('treats an empty result as nothing sent', async () => {
    expect(await capRemaining((async () => []) as unknown as Sql, '10')).toBe(10);
  });
  it('treats a null count as nothing sent', async () => {
    expect(await capRemaining((async () => [{ n: null }]) as unknown as Sql, '10')).toBe(10);
  });
  it('is always zero when the cap is 0', async () => {
    expect(await capRemaining(sqlWith(0), '0')).toBe(0);
    expect(await capRemaining(sqlWith(7), '0')).toBe(0);
  });
  it('honours a cap larger than the default of 90', async () => {
    expect(await capRemaining(sqlWith(100), '500')).toBe(400);
  });
  it('falls back to the default cap when the configured value is not a number', async () => {
    expect(await capRemaining(sqlWith(10), 'abc')).toBe(80);
  });
  it('is zero for a negative cap', async () => {
    expect(await capRemaining(sqlWith(0), '-5')).toBe(0);
  });
});

describe('send windows', () => {
  const at = (h: number) => new Date(Date.UTC(2026, 9, 3, h, 30));
  it('UAE: 05:00-14:00 UTC', () => {
    expect(inSendWindow('ae', at(5))).toBe(true);
    expect(inSendWindow('ae', at(13))).toBe(true);
    expect(inSendWindow('ae', at(14))).toBe(false);
    expect(inSendWindow('ae', at(4))).toBe(false);
  });
  it('Australia wraps past midnight UTC', () => {
    expect(inSendWindow('au', at(23))).toBe(true);
    expect(inSendWindow('au', at(0))).toBe(true);
    expect(inSendWindow('au', at(7))).toBe(true);
    expect(inSendWindow('au', at(8))).toBe(false);
    expect(inSendWindow('au', at(12))).toBe(false);
  });
  it('window edges are decided by the UTC hour, not the minute', () => {
    const atMin = (h: number, m: number) => new Date(Date.UTC(2026, 9, 3, h, m));
    expect(inSendWindow('ae', atMin(4, 59))).toBe(false);
    expect(inSendWindow('ae', atMin(5, 0))).toBe(true);
    expect(inSendWindow('ae', atMin(13, 59))).toBe(true);
    expect(inSendWindow('ae', atMin(14, 0))).toBe(false);
    expect(inSendWindow('au', atMin(22, 59))).toBe(false);
    expect(inSendWindow('au', atMin(23, 0))).toBe(true);
    expect(inSendWindow('au', atMin(7, 59))).toBe(true);
    expect(inSendWindow('au', atMin(8, 0))).toBe(false);
    expect(inSendWindow('us', atMin(14, 59))).toBe(false);
    expect(inSendWindow('us', atMin(15, 0))).toBe(true);
    expect(inSendWindow('us', atMin(22, 59))).toBe(true);
    expect(inSendWindow('us', atMin(23, 0))).toBe(false);
  });
  it('every region window uses integer UTC hours in 0-23', () => {
    for (const [start, end] of Object.values(SEND_WINDOWS)) {
      for (const h of [start, end]) {
        expect(Number.isInteger(h)).toBe(true);
        expect(h).toBeGreaterThanOrEqual(0);
        expect(h).toBeLessThanOrEqual(23);
      }
    }
  });
  it('midnight UTC is inside the Australian window only', () => {
    const midnight = new Date(Date.UTC(2026, 9, 3, 0, 0));
    expect(inSendWindow('au', midnight)).toBe(true);
    expect(inSendWindow('ae', midnight)).toBe(false);
    expect(inSendWindow('us', midnight)).toBe(false);
  });
  it('every region in REGIONS has a send window', () => {
    expect(Object.keys(SEND_WINDOWS).sort()).toEqual(Object.keys(REGIONS).sort());
  });
  it('the ae and us windows never overlap', () => {
    for (let h = 0; h < 24; h++) {
      const t = new Date(Date.UTC(2026, 9, 3, h, 0));
      expect(inSendWindow('ae', t) && inSendWindow('us', t)).toBe(false);
    }
  });
  it('US: 15:00-23:00 UTC', () => {
    expect(inSendWindow('us', at(15))).toBe(true);
    expect(inSendWindow('us', at(23))).toBe(false);
    expect(inSendWindow('us', at(3))).toBe(false);
  });
});

describe('region packs', () => {
  it('every template is well formed and has Arabic labels', () => {
    const ids = new Set<string>();
    for (const t of ALL_TEMPLATES) {
      expect(ids.has(t.id)).toBe(false);
      ids.add(t.id);
      expect(t.id.startsWith(`${t.region}.`)).toBe(true);
      expect(/[\u0600-\u06FF]/.test(t.ar)).toBe(true);
      expect(t.items.some((i) => i.required)).toBe(true);
      expect(new Set(t.items.map((i) => i.key)).size).toBe(t.items.length);
      for (const i of t.items) {
        expect(i.key).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
        expect(i.en.length).toBeGreaterThan(0);
        expect(/[\u0600-\u06FF]/.test(i.ar)).toBe(true);
      }
    }
  });
  it('covers every region', () => {
    for (const r of Object.keys(REGIONS)) expect(ALL_TEMPLATES.some((t) => t.region === r)).toBe(true);
  });
});

describe('suggestDueDate', () => {
  const us = getTemplate('us.individual')!.deadline;
  const bas = getTemplate('au.bas')!.deadline;
  const vat = getTemplate('ae.vat')!.deadline;
  const d = (s: string) => new Date(`${s}T00:00:00Z`);

  it('does not mutate the passed-in Date', () => {
    const from = d('2026-10-03');
    suggestDueDate(us, from);
    suggestDueDate(bas, from);
    expect(from.toISOString()).toBe('2026-10-03T00:00:00.000Z');
  });

  it('annual rules roll over after the date has passed', () => {
    expect(suggestDueDate(us, d('2026-02-01'))).toBe('2026-04-15');
    expect(suggestDueDate(us, d('2026-04-15'))).toBe('2026-04-15');
    expect(suggestDueDate(us, d('2026-10-03'))).toBe('2027-04-15');
  });
  it('quarterly rules keep a deadline that falls today and roll from the last day of the year', () => {
    expect(suggestDueDate(vat, d('2026-10-28'))).toBe('2026-10-28');
    expect(suggestDueDate(vat, d('2026-12-31'))).toBe('2027-01-28');
  });
  it('quarterly rules pick the next date, including across a year end', () => {
    expect(suggestDueDate(vat, d('2026-10-03'))).toBe('2026-10-28');
    expect(suggestDueDate(vat, d('2026-10-29'))).toBe('2027-01-28');
    expect(suggestDueDate(bas, d('2026-11-02'))).toBe('2027-02-28');
  });
  it('a deadline falling on the current day is still suggested', () => {
    expect(suggestDueDate(vat, d('2026-10-28'))).toBe('2026-10-28');
  });
  it('manual rules never suggest a date', () => {
    const manual = ALL_TEMPLATES.filter((t) => t.deadline.type === 'manual');
    expect(manual.length).toBeGreaterThan(0);
    for (const t of manual) expect(suggestDueDate(t.deadline, d('2026-06-15'))).toBeNull();
  });
  it('rolls over on the last day of the year', () => {
    expect(suggestDueDate(us, d('2026-12-31'))).toBe('2027-04-15');
    expect(suggestDueDate(vat, d('2026-12-31'))).toBe('2027-01-28');
  });
  it('manual rules give no suggestion', () => {
    expect(suggestDueDate(getTemplate('ae.corporate_tax')!.deadline, d('2026-10-03'))).toBeNull();
  });
});

describe('emails and WhatsApp', () => {
  const base = {
    lang: 'en' as const,
    clientName: 'Sam <b>',
    firmName: 'Acme CPA',
    title: '2026 return',
    link: 'https://docnudge.test/r/abc',
    dueDate: '2027-04-15',
    remaining: 3,
  };

  it('escapes HTML and includes the link in both parts', () => {
    const m = requestEmail({ ...base, kind: 'initial' });
    expect(m.html).toContain('Sam &lt;b&gt;');
    expect(m.html).not.toContain('Sam <b>');
    expect(m.html).toContain(base.link);
    expect(m.text).toContain(base.link);
    expect(m.subject).toContain('Acme CPA');
  });
  it('reminders say how many items are missing', () => {
    const m = requestEmail({ ...base, kind: 'reminder' });
    expect(m.subject.startsWith('Reminder')).toBe(true);
    expect(m.text).toContain('3 required items');
  });
  it('Arabic emails are right-to-left', () => {
    const m = requestEmail({ ...base, lang: 'ar', kind: 'initial' });
    expect(m.html).toContain('dir="rtl"');
    expect(/[\u0600-\u06FF]/.test(m.subject)).toBe(true);
  });
  it('reminder subject does not include the firm name', () => {
    expect(requestEmail({ ...base, kind: 'reminder' }).subject).not.toContain('Acme CPA');
    expect(requestEmail({ ...base, lang: 'ar', kind: 'reminder' }).subject).not.toContain('Acme CPA');
  });

  it('initial email subject includes the request title in en and ar', () => {
    expect(requestEmail({ ...base, kind: 'initial' }).subject).toContain('2026 return');
    expect(requestEmail({ ...base, lang: 'ar', title: 'إقرار 2026', kind: 'initial' }).subject).toContain('إقرار 2026');
  });
  it('completion email subjects do not include the request title', () => {
    const i = { clientName: 'Sam', title: '2026 return', link: 'https://docnudge.test/request/1' };
    expect(completeEmail({ ...i, lang: 'en' }).subject).not.toContain(i.title);
    expect(completeEmail({ ...i, lang: 'ar' }).subject).not.toContain(i.title);
  });
  it('completion email links to the request', () => {
    const m = completeEmail({ lang: 'en', clientName: 'Sam', title: '2026 return', link: 'https://docnudge.test/request/1' });
    expect(m.html).toContain('https://docnudge.test/request/1');
  });
  it('builds WhatsApp links with and without a phone number', () => {
    const text = waMessage('en', { clientName: 'Sam', firmName: 'Acme CPA', title: '2026 return', link: base.link, dueDate: null });
    expect(text).toContain(base.link);
    expect(waLink('971501234567', text).startsWith('https://wa.me/971501234567?text=')).toBe(true);
    expect(waLink(null, text).startsWith('https://wa.me/?text=')).toBe(true);
  });
  it('omits the due-date sentence when there is no due date', () => {
    const input = { clientName: 'Sam', firmName: 'Acme CPA', title: '2026 return', link: base.link };
    const without = waMessage('en', { ...input, dueDate: null });
    const withDue = waMessage('en', { ...input, dueDate: '2026-04-15' });
    expect(without).not.toContain('Please send them by');
    expect(withDue).toContain('Please send them by');
    expect(withDue.startsWith(without)).toBe(true);
  });
  it('round-trips Arabic text, quotes and ampersands through the WhatsApp link', () => {
    const text = waMessage('ar', { clientName: 'سامي & أحمد', firmName: 'مكتب "النور"', title: 'إقرار 2026', link: base.link, dueDate: '2026-04-15' });
    const url = waLink('971501234567', text);
    expect(url).not.toMatch(/[\s"&]/);
    expect(new URL(url).searchParams.get('text')).toBe(text);
  });
});

describe('email wording edge cases', () => {
  const base = {
    kind: 'reminder' as const,
    lang: 'en' as const,
    clientName: 'Sam',
    firmName: 'Acme CPA',
    title: '2026 return',
    link: 'https://docnudge.test/r/abc',
    dueDate: null,
    remaining: 1,
  };

  it('uses the singular "item" when one item is missing', () => {
    const m = requestEmail(base);
    expect(m.text).toContain('1 required item for');
    expect(m.text).not.toContain('1 required items');
  });
  it('reminder text with nothing remaining says 0 items', () => {
    const en = requestEmail({ ...base, kind: 'reminder', remaining: 0 });
    expect(en.text).toContain('0 required items for');
    const ar = requestEmail({ ...base, lang: 'ar', kind: 'reminder', remaining: 0 });
    expect(ar.text).toContain('0 من المستندات المطلوبة');
  });
  it('Arabic completion email text contains the title in quotes', () => {
    const m = completeEmail({ lang: 'ar', clientName: 'سامي', title: 'إقرار', link: base.link });
    expect(m.text).toContain('"إقرار"');
  });
  it('omits the due-date sentence when there is no due date', () => {
    expect(requestEmail(base).text).not.toContain('Please send everything by');
    expect(requestEmail({ ...base, dueDate: '2027-04-15' }).text).toContain('Please send everything by');
  });
  it('initial text without a due date has no due-date sentence in en or ar', () => {
    const en = requestEmail({ ...base, kind: 'initial' });
    expect(en.text).toContain('needs a few documents from you');
    expect(en.text).not.toContain('Please send everything by');
    const ar = requestEmail({ ...base, lang: 'ar', kind: 'initial' });
    expect(ar.text).toContain('تحتاج Acme CPA إلى بعض المستندات');
    expect(ar.text).not.toContain('يرجى إرسالها قبل');
  });
  it('escapes quotes in the link attribute', () => {
    const m = requestEmail({ ...base, link: 'https://docnudge.test/r/a"b' });
    expect(m.html).toContain('href="https://docnudge.test/r/a&quot;b"');
  });
  it('html link href matches the request link', () => {
    expect(requestEmail(base).html).toContain(`href="${base.link}"`);
  });
  it('html escapes HTML in the request title', () => {
    const m = requestEmail({ ...base, title: '<b>Return</b>' });
    expect(m.html).toContain('&lt;b&gt;Return&lt;/b&gt;');
    expect(m.html).not.toContain('<b>Return</b>');
  });
  it('Arabic html escapes HTML in the request title', () => {
    const m = requestEmail({ ...base, lang: 'ar', title: '<b>إقرار</b>' });
    expect(m.html).toContain('&lt;b&gt;إقرار&lt;/b&gt;');
    expect(m.html).not.toContain('<b>إقرار</b>');
  });
  it('text contains no HTML tags', () => {
    expect(requestEmail(base).text).not.toMatch(/<[a-z!/][^>]*>/i);
  });
  it('Arabic html uses rtl direction and ar lang', () => {
    const m = requestEmail({ ...base, lang: 'ar' });
    expect(m.html).toContain('lang="ar" dir="rtl"');
  });
  it('html contains the button label for en and ar', () => {
    expect(requestEmail(base).html).toContain('Upload documents');
    expect(requestEmail({ ...base, lang: 'ar' }).html).toContain('رفع المستندات');
  });
  it('Arabic reminder subject starts with the reminder prefix', () => {
    const m = requestEmail({ ...base, lang: 'ar' });
    expect(m.subject.startsWith('تذكير')).toBe(true);
  });
  it('Arabic reminder subject includes the request title', () => {
    const m = requestEmail({ ...base, lang: 'ar', title: 'إقرار 2026', kind: 'reminder' });
    expect(m.subject).toContain('إقرار 2026');
  });
  it('Arabic reminder html includes the missing item count', () => {
    const m = requestEmail({ ...base, lang: 'ar', kind: 'reminder', remaining: 3 });
    expect(m.html).toContain('ما زال ينقصنا 3 من المستندات');
  });
  it('Arabic initial html includes the firm name', () => {
    const m = requestEmail({ ...base, lang: 'ar', kind: 'initial', firmName: 'مكتب النور' });
    expect(m.html).toContain('تحتاج مكتب النور إلى بعض المستندات');
  });
  it('completion email escapes HTML in client name and title', () => {
    const m = completeEmail({ lang: 'en', clientName: 'Sam <i>', title: 'A & B', link: base.link });
    expect(m.html).toContain('Sam &lt;i&gt;');
    expect(m.html).toContain('A &amp; B');
    expect(m.html).not.toContain('Sam <i>');
  });
  it('Arabic completion email subject starts with the client name', () => {
    const m = completeEmail({ lang: 'ar', clientName: 'سامي', title: 'إقرار', link: base.link });
    expect(m.subject.startsWith('سامي ')).toBe(true);
  });
  it('English completion email subject starts with the client name', () => {
    const m = completeEmail({ lang: 'en', clientName: 'Sam', title: '2026 return', link: base.link });
    expect(m.subject.startsWith('Sam ')).toBe(true);
  });
  it('English reminder text uses singular "item" when one remains', () => {
    const m = requestEmail({ ...base, kind: 'reminder', remaining: 1 });
    expect(m.text).toContain('1 required item for');
    expect(m.text).not.toContain('1 required items');
  });
  it('Arabic reminder text uses the plain count when one item remains', () => {
    const m = requestEmail({ ...base, lang: 'ar', kind: 'reminder', remaining: 1 });
    expect(m.text).toContain('ما زال ينقصنا 1 من المستندات');
  });
  it('request email html escapes HTML in the firm name', () => {
    const m = requestEmail({ ...base, kind: 'initial', firmName: 'A&B <b>CPA</b>' });
    expect(m.html).toContain('A&amp;B &lt;b&gt;CPA&lt;/b&gt;');
    expect(m.html).not.toContain('<b>CPA</b>');
  });
  it('Arabic request email html escapes HTML in the firm name', () => {
    const m = requestEmail({ ...base, lang: 'ar', kind: 'initial', firmName: 'مكتب <b>النور</b>' });
    expect(m.html).toContain('&lt;b&gt;النور&lt;/b&gt;');
    expect(m.html).not.toContain('<b>النور</b>');
  });
  it('Arabic completion email html escapes HTML in the client name', () => {
    const m = completeEmail({ lang: 'ar', clientName: 'سامي <i>', title: 'إقرار', link: base.link });
    expect(m.html).toContain('سامي &lt;i&gt;');
    expect(m.html).not.toContain('سامي <i>');
  });
  it('completion email English subject includes the client name', () => {
    const m = completeEmail({ lang: 'en', clientName: 'Sam', title: '2026 return', link: base.link });
    expect(m.subject).toBe('Sam uploaded all required documents');
  });
  it('completion email English text contains the title in quotes', () => {
    const m = completeEmail({ lang: 'en', clientName: 'Sam', title: '2026 return', link: base.link });
    expect(m.text).toContain('"2026 return"');
  });
  it('Arabic request email text keeps raw characters unescaped', () => {
    const m = requestEmail({ ...base, lang: 'ar', title: 'إقرار & <ضريبة>' });
    expect(m.text).toContain('إقرار & <ضريبة>');
  });
  it('Arabic initial email text includes the due-date sentence', () => {
    const m = requestEmail({ ...base, kind: 'initial', lang: 'ar', dueDate: '2027-04-15' });
    expect(m.text).toContain(`يرجى إرسالها قبل ${formatDate('2027-04-15', 'ar')}.`);
    expect(requestEmail({ ...base, kind: 'initial', lang: 'ar' }).text).not.toContain('يرجى إرسالها قبل');
  });
  it('English initial email text includes the firm name and title', () => {
    const m = requestEmail({ ...base, kind: 'initial' });
    expect(m.text).toContain('Acme CPA needs a few documents from you for "2026 return"');
    expect(m.subject).toBe('Acme CPA: documents needed for 2026 return');
  });
  it('English initial email html includes the formatted due date', () => {
    const m = requestEmail({ ...base, kind: 'initial', dueDate: '2027-04-15' });
    expect(m.html).toContain('Please send everything by 15 Apr 2027.');
  });
  it('English reminder html includes the missing item count', () => {
    const m = requestEmail({ ...base, kind: 'reminder', remaining: 3 });
    expect(m.html).toContain('still missing 3 required items');
  });
  it('waLink with an empty-string phone falls back to the contact picker', () => {
    expect(waLink('', 'hi')).toBe('https://wa.me/?text=hi');
  });
  it('Arabic WhatsApp message omits the due-date sentence without a due date', () => {
    const input = { clientName: 'سامي', firmName: 'مكتب النور', title: 'إقرار 2026', link: base.link };
    const without = waMessage('ar', { ...input, dueDate: null });
    const withDue = waMessage('ar', { ...input, dueDate: '2027-04-15' });
    expect(without).not.toContain('يرجى إرسالها قبل');
    expect(withDue.startsWith(without)).toBe(true);
  });
  it('Arabic completion email is right-to-left', () => {
    const m = completeEmail({ lang: 'ar', clientName: 'سامي', title: 'إقرار 2026', link: base.link });
    expect(m.html).toContain('dir="rtl"');
    expect(m.text).toContain(base.link);
  });
  it('English reminder subject is "Reminder: documents still needed for <title>"', () => {
    const m = requestEmail({ ...base, kind: 'reminder' });
    expect(m.subject).toBe('Reminder: documents still needed for 2026 return');
  });
  it('English completion email text includes the request link', () => {
    const m = completeEmail({ lang: 'en', clientName: 'Sam', title: '2026 return', link: base.link });
    expect(m.text).toContain(base.link);
  });
  it('English completion email text lists the review instruction', () => {
    const m = completeEmail({ lang: 'en', clientName: 'Sam', title: '2026 return', link: base.link });
    expect(m.text).toContain('Open the request to review and approve the files.');
  });
  it('Arabic completion email text lists the review instruction', () => {
    const m = completeEmail({ lang: 'ar', clientName: 'سامي', title: 'إقرار', link: base.link });
    expect(m.text).toContain('افتح الطلب لمراجعة الملفات واعتمادها.');
  });
  it('English completion email html escapes the request title', () => {
    const m = completeEmail({ lang: 'en', clientName: 'Sam', title: '<b>A</b> & B', link: base.link });
    expect(m.html).toContain('&lt;b&gt;A&lt;/b&gt; &amp; B');
    expect(m.html).not.toContain('<b>A</b>');
  });
  it('completion email html link href matches the request link', () => {
    const m = completeEmail({ lang: 'en', clientName: 'Sam', title: '2026 return', link: base.link });
    expect(m.html).toContain(`href="${base.link}"`);
  });
  it('English completion email text separates paragraphs and link with blank lines', () => {
    const m = completeEmail({ lang: 'en', clientName: 'Sam', title: '2026 return', link: base.link });
    expect(m.text.split('\n\n')).toHaveLength(3);
  });
  it('Arabic completion email text ends with the request link', () => {
    const m = completeEmail({ lang: 'ar', clientName: 'سامي', title: 'إقرار', link: base.link });
    expect(m.text.endsWith(base.link)).toBe(true);
  });
  it('Arabic completion email html link href matches the request link', () => {
    const m = completeEmail({ lang: 'ar', clientName: 'سامي', title: 'إقرار', link: base.link });
    expect(m.html).toContain(`href="${base.link}"`);
  });
});

describe('formatDate', () => {
  it('formats en dates in UTC without day shifting', () => {
    expect(formatDate('2026-04-15', 'en')).toBe('15 Apr 2026');
    expect(formatDate('2026-12-31', 'en')).toBe('31 Dec 2026');
  });
  it('keeps year-boundary and leap-day dates on the same calendar day', () => {
    expect(formatDate('2026-01-01', 'en')).toBe('1 Jan 2026');
    expect(formatDate('2028-02-29', 'en')).toBe('29 Feb 2028');
    expect(formatDate('2028-03-01', 'en')).toBe('1 Mar 2028');
  });
  it('formats ar dates in the ar-AE style, differing from en', () => {
    const out = formatDate('2026-04-15', 'ar');
    expect(out.replace(/[\u200e\u200f]/g, '')).toBe('15/04/2026');
    expect(out).not.toBe(formatDate('2026-04-15', 'en'));
  });
});

describe('Dodo webhooks', () => {
  const secret = `whsec_${btoa('unit-test-signing-key-0123456789')}`;
  const body = '{"type":"subscription.active","data":{}}';
  const at = new Date('2026-10-03T10:00:00Z');
  const now = at.getTime() / 1000;
  const headers = (signature: string, timestamp = String(now)) => ({ id: 'msg_1', timestamp, signature });

  it('accepts a signature made by the Standard Webhooks reference library', async () => {
    const sig = new Webhook(secret).sign('msg_1', at, body);
    expect(await verifyWebhook(secret, headers(sig), body, now)).toBe(true);
    expect(await verifyWebhook(secret, headers(`v1,AAAA ${sig}`), body, now)).toBe(true); // any listed signature may match
  });

  it('rejects a changed body, a wrong key, a missing header or an old timestamp', async () => {
    const sig = new Webhook(secret).sign('msg_1', at, body);
    expect(await verifyWebhook(secret, headers(sig), body.replace('active', 'expired'), now)).toBe(false);
    expect(await verifyWebhook(`whsec_${btoa('another-key-another-key-another')}`, headers(sig), body, now)).toBe(false);
    expect(await verifyWebhook(secret, { id: 'msg_1', timestamp: String(now), signature: undefined }, body, now)).toBe(false);
    expect(await verifyWebhook(secret, headers(sig), body, now + 301)).toBe(false);
  });

  it('maps subscription events to plans', () => {
    expect(planForEvent('subscription.renewed', 'active')).toBe('active');
    expect(planForEvent('subscription.past_due', 'past_due')).toBe('past_due');
    expect(planForEvent('subscription.on_hold', 'on_hold')).toBe('canceled');
    expect(planForEvent('subscription.updated', 'expired')).toBe('canceled');
    expect(planForEvent('subscription.updated', 'paused')).toBeNull();
    expect(planForEvent('payment.failed', undefined)).toBeNull();
  });

  it('covers every subscription event type', () => {
    const cases: [string, unknown, string | null][] = [
      ['subscription.active', undefined, 'active'],
      ['subscription.plan_changed', undefined, 'active'],
      ['subscription.cancelled', undefined, 'canceled'],
      ['subscription.expired', undefined, 'canceled'],
      ['subscription.updated', 'active', 'active'],
      ['subscription.updated', 'cancelled', 'canceled'],
      ['subscription.updated', undefined, null],
      ['subscription.unknown', 'active', null],
    ];
    for (const [type, status, plan] of cases) expect(planForEvent(type, status), `${type}/${String(status)}`).toBe(plan);
  });
});

describe('requests CSV export', () => {
  const row = (over: Partial<RequestRow>) =>
    ({ client_name: 'Ann', client_email: 'a@x.com', title: '2026 return', status: 'open', due_date: '2026-04-15', required_done: 2, required_total: 5, reminders_sent: 1, created_at: '2026-03-01T10:00:00Z', ...over }) as RequestRow;

  it('writes a header and one line per request', () => {
    expect(requestsToCsv([row({})])).toBe(
      'client,email,title,status,due_date,required_done,required_total,reminders_sent,created\r\n' + 'Ann,a@x.com,2026 return,open,2026-04-15,2,5,1,2026-03-01\r\n',
    );
  });
  it('quotes commas and quotes, leaves empty fields blank, defuses formulas', () => {
    const csv = requestsToCsv([row({ client_name: 'Smith, "Bob"', client_email: null, due_date: null, title: '=SUM(A1)' })]);
    expect(csv.split('\r\n')[1]).toBe(`"Smith, ""Bob""",,'=SUM(A1),open,,2,5,1,2026-03-01`);
  });
  it('quotes a client_name containing a newline and keeps it as one record', () => {
    const csv = requestsToCsv([row({ client_name: 'Ann\nLee' })]);
    expect(csv.split('\r\n')[1]).toBe('"Ann\nLee",a@x.com,2026 return,open,2026-04-15,2,5,1,2026-03-01');
  });
  it('keeps a whitespace-only field unquoted and unchanged', () => {
    const csv = requestsToCsv([row({ title: '  ' })]);
    expect(csv.split('\r\n')[1]).toBe('Ann,a@x.com,  ,open,2026-04-15,2,5,1,2026-03-01');
  });
  it('writes only the header for an empty list', () => {
    expect(requestsToCsv([])).toBe('client,email,title,status,due_date,required_done,required_total,reminders_sent,created\r\n');
  });
  it('keeps only the date of created_at and preserves row order', () => {
    const csv = requestsToCsv([row({ title: 'A', created_at: '2026-03-01T23:59:59.999Z' }), row({ title: 'B', created_at: '2026-12-31T00:00:00+05:00' })]);
    const lines = csv.split('\r\n');
    expect(lines[1].endsWith(',2026-03-01')).toBe(true);
    expect(lines[2].endsWith(',2026-12-31')).toBe(true);
    expect(lines[1]).toContain(',A,');
    expect(lines[2]).toContain(',B,');
  });
  it('header column order and count match every data row', () => {
    const lines = requestsToCsv([row({})]).trimEnd().split('\r\n');
    const head = lines[0].split(',');
    expect(head).toEqual(['client', 'email', 'title', 'status', 'due_date', 'required_done', 'required_total', 'reminders_sent', 'created']);
    expect(lines[1].split(',')).toHaveLength(head.length);
  });
  it('keeps non-ASCII (Arabic) client names and titles intact', () => {
    const csv = requestsToCsv([row({ client_name: 'أحمد، علي', title: 'إقرار ضريبي' })]);
    expect(csv.split('\r\n')[1]).toBe('أحمد، علي,a@x.com,إقرار ضريبي,open,2026-04-15,2,5,1,2026-03-01');
  });
  it('writes reminders_sent 0 as 0, not blank', () => {
    const csv = requestsToCsv([row({ reminders_sent: 0 })]);
    expect(csv.trim().split('\r\n')[1].split(',')[7]).toBe('0');
  });
  it('keeps due_date blank for every row with a null due date', () => {
    const csv = requestsToCsv([row({ due_date: null }), row({ client_name: 'Bob', due_date: '2026-05-01' }), row({ client_name: 'Cy', due_date: null })]);
    const cols = csv.trim().split('\r\n').slice(1).map((l) => l.split(',')[4]);
    expect(cols).toEqual(['', '2026-05-01', '']);
  });
  it('quotes embedded newlines, defuses leading -/@, and treats missing counts as 0', () => {
    const csv = requestsToCsv([row({ client_name: 'Line1\nLine2', title: '-5 refund', client_email: '@evil', required_done: null, required_total: null } as Partial<RequestRow>)]);
    expect(csv.slice(csv.indexOf('\r\n') + 2)).toBe(`"Line1\nLine2",'@evil,'-5 refund,open,2026-04-15,0,0,1,2026-03-01\r\n`);
  });
});

describe('requests CSV leading whitespace', () => {
  it('defuses a leading tab or carriage return in a field', () => {
    const r = { client_name: '\tTab', client_email: 'a@x.com', title: '\rCR', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    const line = requestsToCsv([r]).split('\r\n')[1];
    expect(line.startsWith(`'\tTab,`)).toBe(true);
    expect(line).toContain(`,"'\rCR",`);
  });
  it('quotes and defuses a field that is only a carriage return', () => {
    const r = { client_name: '\r', client_email: 'a@x.com', title: 'T', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe(`"'\r",a@x.com,T,open,,0,0,0,2026-03-01`);
  });
});

describe('requests CSV comma-only field', () => {
  it('quotes a title that is only a comma', () => {
    const r = { client_name: 'A', client_email: 'a@x.com', title: ',', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe('A,a@x.com,",",open,,0,0,0,2026-03-01');
  });
});

describe('requests CSV quote-only field', () => {
  it('quotes and escapes a title that is only a double quote', () => {
    const r = { client_name: 'A', client_email: 'a@x.com', title: '"', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe('A,a@x.com,"""",open,,0,0,0,2026-03-01');
  });
});

describe('requests CSV single-quote field', () => {
  it('keeps a title that is only a single quote unchanged', () => {
    const r = { client_name: 'A', client_email: 'a@x.com', title: "'", status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe("A,a@x.com,',open,,0,0,0,2026-03-01");
  });
});

describe('requests CSV quote and comma order', () => {
  it('doubles embedded quotes and wraps a field that also has a comma', () => {
    const r = { client_name: 'A', client_email: 'a@x.com', title: 'Say "hi", Bob', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe('A,a@x.com,"Say ""hi"", Bob",open,,0,0,0,2026-03-01');
  });
});

describe('requests CSV null counters', () => {
  it('writes an empty field for a null reminders_sent', () => {
    const r = { client_name: 'A', client_email: 'a@x.com', title: 'T', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: null, created_at: '2026-03-01T10:00:00Z' } as unknown as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe('A,a@x.com,T,open,,0,0,,2026-03-01');
  });
});

describe('requests CSV leading plus and minus', () => {
  it('defuses a leading plus or minus sign in a field', () => {
    const r = { client_name: '+1 Co', client_email: 'a@x.com', title: '-5 refund', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe("'+1 Co,a@x.com,'-5 refund,open,,0,0,0,2026-03-01");
  });
});

describe('requests CSV leading at-sign', () => {
  it('defuses a leading at-sign in a field', () => {
    const r = { client_name: '@Co', client_email: 'a@x.com', title: '@SUM(A1)', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe("'@Co,a@x.com,'@SUM(A1),open,,0,0,0,2026-03-01");
  });
});

describe('requests CSV leading equals sign', () => {
  it('keeps a leading-space field unchanged', () => {
    const r = { client_name: ' Co', client_email: 'a@x.com', title: 'T', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe(' Co,a@x.com,T,open,,0,0,0,2026-03-01');
  });
  it('defuses a leading equals sign in a field', () => {
    const r = { client_name: '=Co', client_email: 'a@x.com', title: '=1+1', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe("'=Co,a@x.com,'=1+1,open,,0,0,0,2026-03-01");
  });
  it('defuses a leading equals sign in client_email', () => {
    const r = { client_name: 'Co', client_email: '=cmd@x.com', title: 'T', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe("Co,'=cmd@x.com,T,open,,0,0,0,2026-03-01");
  });
  it('defuses a leading minus sign in client_email', () => {
    const r = { client_name: 'Co', client_email: '-cmd@x.com', title: 'T', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe("Co,'-cmd@x.com,T,open,,0,0,0,2026-03-01");
  });
  it('defuses a leading plus sign in client_email', () => {
    const r = { client_name: 'Co', client_email: '+cmd@x.com', title: 'T', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe("Co,'+cmd@x.com,T,open,,0,0,0,2026-03-01");
  });
  it('defuses a leading at-sign in client_email', () => {
    const r = { client_name: 'Co', client_email: '@cmd.com', title: 'T', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe("Co,'@cmd.com,T,open,,0,0,0,2026-03-01");
  });
  it('defuses a leading tab in client_email', () => {
    const r = { client_name: 'Co', client_email: '\tcmd@x.com', title: 'T', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe("Co,'\tcmd@x.com,T,open,,0,0,0,2026-03-01");
  });
  it('keeps a plain ASCII client_email unchanged', () => {
    const r = { client_name: 'Co', client_email: 'jane.doe@example.com', title: 'T', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe('Co,jane.doe@example.com,T,open,,0,0,0,2026-03-01');
  });
  it('leaves a leading pipe or percent sign unchanged', () => {
    const r = { client_name: '|Co', client_email: null, title: '%T', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe('|Co,,%T,open,,0,0,0,2026-03-01');
  });
  it('defuses and quotes a leading equals sign in a field with a comma', () => {
    const r = { client_name: '=A,B', client_email: null, title: 'T', status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    expect(requestsToCsv([r]).split('\r\n')[1]).toBe(`"'=A,B",,T,open,,0,0,0,2026-03-01`);
  });
});

describe('requests CSV long fields', () => {
  it('keeps a very long title on one unquoted CSV line', () => {
    const title = 'x'.repeat(5000);
    const r = { client_name: 'A', client_email: 'a@x.com', title, status: 'open', due_date: null, required_done: 0, required_total: 0, reminders_sent: 0, created_at: '2026-03-01T10:00:00Z' } as RequestRow;
    const lines = requestsToCsv([r]).split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe(`A,a@x.com,${title},open,,0,0,0,2026-03-01`);
  });
});

describe('pack deadline rules', () => {
  it('every template has a non-empty deadline note', () => {
    for (const t of ALL_TEMPLATES) expect(t.deadline.note.trim().length, t.id).toBeGreaterThan(0);
  });
  it('annual and quarterly rules use valid months and days', () => {
    for (const t of ALL_TEMPLATES) {
      const d = t.deadline;
      if (d.type === 'manual') continue;
      expect(d.day, t.id).toBeGreaterThanOrEqual(1);
      expect(d.day, t.id).toBeLessThanOrEqual(31);
      for (const m of d.type === 'annual' ? [d.month] : d.months) {
        expect(m, t.id).toBeGreaterThanOrEqual(1);
        expect(m, t.id).toBeLessThanOrEqual(12);
      }
    }
  });
});

describe('getTemplate lookup', () => {
  it('returns undefined for an unknown or empty id', () => {
    expect(getTemplate('zz.unknown')).toBeUndefined();
    expect(getTemplate('')).toBeUndefined();
  });
});

describe('templatesForRegion', () => {
  it('returns exactly the templates of that region', () => {
    for (const r of Object.keys(REGIONS) as (keyof typeof REGIONS)[]) {
      const list = templatesForRegion(r);
      expect(list.length).toBeGreaterThan(0);
      expect(list.every((t) => t.region === r)).toBe(true);
      expect(list).toEqual(ALL_TEMPLATES.filter((t) => t.region === r));
    }
  });
});

describe('locale files', () => {
  it('en and ar define the same keys', () => {
    expect(Object.keys(arDict).sort()).toEqual(Object.keys(enDict).sort());
  });
  it('ar values differ from en except brand and language names', () => {
    const same = Object.keys(enDict).filter((k) => (arDict as Record<string, unknown>)[k] === (enDict as Record<string, unknown>)[k]);
    expect(same.sort()).toEqual(['app_name', 'lang_ar', 'lang_en']);
  });
  it('en and ar values keep the same {placeholders}', () => {
    const names = (v: unknown) => (String(v).match(/\{\w+\}/g) ?? []).sort();
    const ar = arDict as Record<string, unknown>;
    for (const [key, value] of Object.entries(enDict as Record<string, unknown>)) {
      expect(names(ar[key]), key).toEqual(names(value));
    }
  });
  it('no locale value is an empty string', () => {
    for (const [name, dict] of [['en', enDict], ['ar', arDict]] as const) {
      const empty = Object.entries(dict).filter(([, v]) => typeof v === 'string' && v.trim() === '');
      expect(empty, `${name} empty values`).toEqual([]);
    }
  });
  it('no locale value has leading or trailing whitespace', () => {
    for (const [name, dict] of [['en', enDict], ['ar', arDict]] as const) {
      const padded = Object.entries(dict).filter(([, v]) => typeof v === 'string' && v !== v.trim());
      expect(padded.map(([k]) => k), `${name} padded values`).toEqual([]);
    }
  });
  it('no locale value contains a raw newline', () => {
    for (const [name, dict] of [['en', enDict], ['ar', arDict]] as const) {
      const multi = Object.entries(dict).filter(([, v]) => typeof v === 'string' && /[\r\n]/.test(v));
      expect(multi.map(([k]) => k), `${name} multiline values`).toEqual([]);
    }
  });
  it('no locale value contains a raw tab or doubled space', () => {
    for (const [name, dict] of [['en', enDict], ['ar', arDict]] as const) {
      const bad = Object.entries(dict).filter(([, v]) => typeof v === 'string' && /\t| {2}/.test(v));
      expect(bad.map(([k]) => k), `${name} tab/doubled-space values`).toEqual([]);
    }
  });
  it('no locale value contains a zero-width or BOM character', () => {
    for (const [name, dict] of [['en', enDict], ['ar', arDict]] as const) {
      const bad = Object.entries(dict).filter(([, v]) => typeof v === 'string' && /[\u200B-\u200D\u2060\uFEFF]/.test(v));
      expect(bad.map(([k]) => k), `${name} zero-width values`).toEqual([]);
    }
  });
  it('locale keys are lowercase snake_case', () => {
    for (const [name, dict] of [['en', enDict], ['ar', arDict]] as const) {
      const bad = Object.keys(dict).filter((k) => !/^[a-z0-9]+(_[a-z0-9]+)*$/.test(k));
      expect(bad, `${name} keys`).toEqual([]);
    }
  });
});

describe('buildLink', () => {
  const ENV = { APP_URL: 'https://app.example.com///', LINK_SECRET: 'link-secret' };
  const RID = '3f2b8c1e-9d4a-4e6b-8a7c-1b2d3e4f5a6b';

  it('strips trailing slashes from APP_URL', async () => {
    const link = await buildLink(ENV, RID, 1);
    expect(link.startsWith('https://app.example.com/r/')).toBe(true);
  });

  it('embeds the link version in a token that verifies', async () => {
    const link = await buildLink(ENV, RID, 3);
    const token = link.slice(link.indexOf('/r/') + 3);
    expect(await verifyToken(ENV.LINK_SECRET, token)).toEqual({ requestId: RID, version: 3 });
  });

  it('produces different links for different link versions', async () => {
    expect(await buildLink(ENV, RID, 1)).not.toBe(await buildLink(ENV, RID, 2));
  });

  it('leaves an APP_URL without a trailing slash unchanged', async () => {
    const link = await buildLink({ ...ENV, APP_URL: 'https://app.example.com' }, RID, 1);
    expect(link.startsWith('https://app.example.com/r/')).toBe(true);
  });

  it('does not verify a link against a different secret', async () => {
    const link = await buildLink(ENV, RID, 1);
    const token = link.slice(link.indexOf('/r/') + 3);
    expect(await verifyToken('other-secret', token)).toBeNull();
  });
});
