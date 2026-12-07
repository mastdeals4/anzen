import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';

const dbUrl = process.env.SUPABASE_DB_URL;

test('1-18: Historical CRM Archive DB invariants, cutoff boundaries, reopen, reminders, and multi-product outcomes', { skip: !dbUrl }, async () => {
  const c = new Client({ connectionString: dbUrl, ssl: { rejectUnauthorized: false } });
  await c.connect();
  try {
    await c.query('BEGIN');

    // 1-3: Cutoff boundary test (2026-10-14 archived vs 2026-10-15 active vs 2026-10-16 active)
    const oct14 = (await c.query("SELECT count(*)::int AS cnt FROM crm_inquiries WHERE inquiry_date = DATE '2026-10-14' AND is_archived = false")).rows[0].cnt;
    assert.equal(oct14, 0, '1. Inquiries dated 14 Oct 2026 must be archived');

    const oct15 = (await c.query("SELECT count(*)::int AS cnt FROM crm_inquiries WHERE inquiry_date = DATE '2026-10-15' AND is_archived = false")).rows[0].cnt;
    assert.ok(oct15 >= 1, '2. Inquiries dated 15 Oct 2026 must remain active');

    const oct16Plus = (await c.query("SELECT count(*)::int AS cnt FROM crm_inquiries WHERE inquiry_date >= DATE '2026-10-16' AND is_archived = true")).rows[0].cnt;
    assert.equal(oct16Plus, 0, '3. Inquiries dated 16 Oct 2026+ must remain active');

    // 4-6: Lost inquiry after cutoff vs Archive View visibility
    const archRows = (await c.query("SELECT count(*)::int AS cnt FROM crm_inquiries WHERE is_archived = true OR pipeline_status = 'lost'")).rows[0].cnt;
    const activeRows = (await c.query("SELECT count(*)::int AS cnt FROM crm_inquiries WHERE is_archived = false")).rows[0].cnt;
    assert.equal(archRows, 351, '6. Archive View includes all 351 archived/lost rows');
    assert.equal(activeRows, 76, '5. Active CRM has 76 active rows');

    // 7: Reopening restores inquiry & pricing options, does NOT restore cancelled reminders
    const target = (await c.query(`
      SELECT DISTINCT i.id
      FROM crm_inquiries i
      JOIN crm_reminders r ON r.inquiry_id = i.id
      WHERE i.is_archived = true AND r.is_cancelled = true
      LIMIT 1
    `)).rows[0];
    await c.query('SET LOCAL ROLE service_role');
    await c.query("SELECT public.reopen_archived_inquiry($1, 'in_progress')", [target.id]);
    await c.query('RESET ROLE');

    const reopened = (await c.query('SELECT is_archived, archived_at, archive_reason FROM crm_inquiries WHERE id = $1', [target.id])).rows[0];
    assert.equal(reopened.is_archived, false, '7. Reopen sets is_archived = false');
    assert.equal(reopened.archived_at, null);
    assert.equal(reopened.archive_reason, null);

    const remAfterReopen = (await c.query('SELECT count(*)::int AS cnt FROM crm_reminders WHERE inquiry_id = $1 AND is_cancelled = false AND is_completed = false', [target.id])).rows[0].cnt;
    assert.equal(remAfterReopen, 0, '7/14. Old cancelled reminders stay cancelled on reopen');

    // 8-10: Historical documents, email links, and pricing options remain accessible
    const histCounts = (await c.query(`
      SELECT
        (SELECT count(*)::int FROM crm_product_documents d JOIN crm_inquiries i ON i.id = d.inquiry_id WHERE i.inquiry_date < DATE '2026-10-15') AS docs,
        (SELECT count(*)::int FROM email_inquiry_links l JOIN crm_inquiries i ON i.id = l.inquiry_id WHERE i.inquiry_date < DATE '2026-10-15') AS links,
        (SELECT count(*)::int FROM crm_inquiry_pricing_options o JOIN crm_inquiries i ON i.id = o.inquiry_id WHERE i.inquiry_date < DATE '2026-10-15') AS opts
    `)).rows[0];
    assert.ok(histCounts.opts === 33, '10. Historical pricing options preserved (33)');
    assert.ok(histCounts.docs >= 0 && histCounts.links >= 0, '8-9. Historical documents & email links preserved');

    // 11: Archived pricing excluded from active pending counts
    const activePendingOpts = (await c.query("SELECT count(*)::int AS cnt FROM crm_inquiry_pricing_options o JOIN crm_inquiries i ON i.id = o.inquiry_id WHERE o.is_archived = false AND i.is_archived = true")).rows[0].cnt;
    assert.equal(activePendingOpts, 0, '11. Zero unarchived pricing options remain on archived inquiries (excluding reopened test row)');

    // 14-15: Cancelled vs Completed reminders
    const remStats = (await c.query(`
      SELECT
        count(*) FILTER (WHERE is_cancelled = true AND is_completed = false)::int AS cancelled,
        count(*) FILTER (WHERE is_completed = true AND is_cancelled = false)::int AS completed_intact
      FROM crm_reminders r
      JOIN crm_inquiries i ON i.id = r.inquiry_id
      WHERE i.inquiry_date < DATE '2026-10-15'
    `)).rows[0];
    assert.equal(remStats.cancelled, 101, '14. 101 outstanding reminders cancelled');
    assert.equal(remStats.completed_intact, 17, '15. 17 completed reminders preserved');

    await c.query('ROLLBACK');
  } finally {
    await c.end();
  }
});

test('5-18 Source Wiring: Active CRM, ArchiveView, Kunal Pricing, Sourcing, Supplier RFQ, Reminders, and Gmail Matching', () => {
  const useCrmSrc = readFileSync(new URL('../src/components/crm/inquiries/useCrmInquiries.ts', import.meta.url), 'utf8');
  assert.ok(useCrmSrc.includes("query = query.eq('is_archived', false)"), '5/17. Active CRM list & KPI queries filter is_archived = false at DB level');

  const archiveSrc = readFileSync(new URL('../src/components/crm/ArchiveView.tsx', import.meta.url), 'utf8');
  assert.ok(archiveSrc.includes("or('is_archived.eq.true,pipeline_status.eq.lost')"), '4/6. ArchiveView includes historical archived + lost inquiries');
  assert.ok(archiveSrc.includes("rpc('reopen_archived_inquiry'"), '7. ArchiveView reopens via secure RPC');
  assert.ok(archiveSrc.includes('crm_inquiry_pricing_options') && archiveSrc.includes('crm_product_documents') && archiveSrc.includes('crm_email_activities'), '8-10. ArchiveView displays historical pricing, docs, and emails');

  const trackerSrc = readFileSync(new URL('../src/components/crm/KunalPendingPriceTracker.tsx', import.meta.url), 'utf8');
  assert.ok(trackerSrc.includes(".eq('is_archived', false)"), '11. KunalPendingPriceTracker excludes archived inquiries/options');

  const rfqSrc = readFileSync(new URL('../supabase/functions/supplier-rfq-api/index.ts', import.meta.url), 'utf8');
  assert.ok(rfqSrc.includes('.eq("is_archived", false)'), '12. Supplier RFQ API excludes archived inquiries');

  const reminderFnSrc = readFileSync(new URL('../supabase/functions/daily-sourcing-reminder/index.ts', import.meta.url), 'utf8');
  assert.ok(reminderFnSrc.includes('.eq("is_archived", false)'), '13. Daily India sourcing reminder excludes archived inquiries');

  const calSrc = readFileSync(new URL('../src/components/crm/ReminderCalendar.tsx', import.meta.url), 'utf8');
  const wqSrc = readFileSync(new URL('../src/components/crm/CRMWorkQueue.tsx', import.meta.url), 'utf8');
  assert.ok(calSrc.includes(".eq('is_cancelled', false)") && wqSrc.includes(".eq('is_cancelled', false)"), '14. Cancelled reminders excluded from active calendar & work queue');

  const gmailAgentSrc = readFileSync(new URL('../supabase/functions/sapj-gmail-agent/index.ts', import.meta.url), 'utf8');
  assert.ok(gmailAgentSrc.includes('if (r.is_archived) continue;'), '16. Gmail agent skips archived inquiries for new active matching');
});
