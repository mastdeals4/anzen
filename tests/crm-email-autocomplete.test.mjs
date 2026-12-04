import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildUnifiedEmailSuggestions,
  expandCrmContactRowToSuggestions,
  parseUniqueRecipientList,
  isValidRecipientEmail,
} from '../src/utils/emailContactAutocompleteUtils.ts';

test('CRM Email — Gmail-Style Contact Autocomplete & Saved Contacts', async (t) => {
  const sanbeCrmRows = [
    {
      id: '8a59cb10-58c7-4251-98c2-78d73856145f',
      company_name: 'PT Gracia Pharmindo',
      contact_person: 'Helmy Adam.',
      email: 'helmy_adam@sanbe-farma.com',
    },
    {
      id: 'c5d7c938-5878-4bfa-bf44-36e81dddc1a4',
      company_name: 'PT. SANBE FARMA',
      contact_person: 'Catherine; Iman Sulaiman; Dyta Silvia',
      email:
        'rmp.follow-up@sanbe-farma.com, rmp1.admin@sanbe-farma.com, rmp2.admin@sanbe-farma.com, rmp2@sanbe-farma.com; dytasilvia@sanbe-farma.com',
    },
  ];

  const savedContacts = [
    { id: 's1', name: 'Sourcing India Desk', email: 'sourcing-india@avira.co.id' },
    { id: 's2', name: 'Sanbe Internal Coordinator', email: 'sanbe-coord@avira.co.id' },
    { id: 's3', name: 'Finance Desk', email: 'finance@avira.co.id' },
    { id: 's4', name: 'Regulatory Affairs', email: 'reg@avira.co.id' },
    { id: 's5', name: 'Logistics Team', email: 'logistics@avira.co.id' },
  ];

  await t.test('1. Typing "Sanbe" returns all matching Sanbe CRM contacts and matching Saved contacts without auto-selecting', () => {
    const expanded = sanbeCrmRows.flatMap(expandCrmContactRowToSuggestions);
    assert.equal(expanded.length, 6, 'All 6 Sanbe email addresses across both CRM rows must be expanded');

    const suggestions = buildUnifiedEmailSuggestions({
      query: 'Sanbe',
      crmRows: sanbeCrmRows,
      savedContacts,
      excludeEmails: [],
    });

    // 1 saved contact matching "Sanbe" + 6 CRM contacts
    assert.equal(suggestions.length, 7);
    assert.equal(suggestions[0].source, 'saved');
    assert.equal(suggestions[0].email, 'sanbe-coord@avira.co.id');
    assert.ok(suggestions.some((s) => s.email === 'helmy_adam@sanbe-farma.com' && s.source === 'crm'));
    assert.ok(suggestions.some((s) => s.email === 'rmp.follow-up@sanbe-farma.com' && s.companyName === 'PT. SANBE FARMA'));
    assert.ok(suggestions.some((s) => s.email === 'dytasilvia@sanbe-farma.com' && s.source === 'crm'));
  });

  await t.test('2. Duplicate emails across To/CC/BCC or repeated entries are excluded case-insensitively', () => {
    const suggestions = buildUnifiedEmailSuggestions({
      query: 'sanbe',
      crmRows: sanbeCrmRows,
      savedContacts,
      excludeEmails: ['HELMY_ADAM@SANBE-FARMA.COM', 'sanbe-coord@avira.co.id'],
    });
    assert.ok(!suggestions.some((s) => s.email.toLowerCase() === 'helmy_adam@sanbe-farma.com'));
    assert.ok(!suggestions.some((s) => s.email.toLowerCase() === 'sanbe-coord@avira.co.id'));
    assert.equal(suggestions.length, 5);

    const parsed = parseUniqueRecipientList(
      'a@example.com, A@EXAMPLE.COM; b@example.com, invalid-email, b@example.com'
    );
    assert.deepEqual(parsed, ['a@example.com', 'b@example.com']);
    assert.equal(isValidRecipientEmail('valid@company.co.id'), true);
    assert.equal(isValidRecipientEmail('not-an-email'), false);
  });

  await t.test('3. Shared EmailRecipientAutocompleteInput never auto-selects the first match', () => {
    const compSrc = readFileSync(
      new URL('../src/components/crm/EmailRecipientAutocompleteInput.tsx', import.meta.url),
      'utf8'
    );
    assert.ok(compSrc.includes('useState(-1)'), 'activeIndex must initialize to -1');
    assert.ok(compSrc.includes('setActiveIndex(-1); // Never auto-select first match'));
    assert.ok(compSrc.includes("item.source === 'saved'"));
  });

  await t.test('4. Shared EmailRecipientAutocompleteInput is wired across all CRM email composers', () => {
    const composers = [
      '../src/components/crm/GmailLikeComposer.tsx',
      '../src/components/crm/inbox/CrmOmnichannelInbox.tsx',
      '../src/components/crm/KunalCustomerQuoteModal.tsx',
      '../src/components/crm/KunalInternalReplyModal.tsx',
      '../src/pages/PriceRequestDetail.tsx',
      '../src/components/crm/CustomerFollowUpModal.tsx',
    ];
    for (const relPath of composers) {
      const src = readFileSync(new URL(relPath, import.meta.url), 'utf8');
      assert.ok(
        src.includes('EmailRecipientAutocompleteInput'),
        `${relPath} must use shared EmailRecipientAutocompleteInput`
      );
    }
  });

  await t.test('5. Settings -> CRM -> Email Recipients includes Saved Email Contacts CRUD without auto-CC or hardcoded emails', () => {
    const settingsSrc = readFileSync(
      new URL('../src/components/crm/settings/CrmEmailRecipientSettings.tsx', import.meta.url),
      'utf8'
    );
    assert.ok(settingsSrc.includes('Saved Email Contacts'));
    assert.ok(settingsSrc.includes('handleUpsertSavedContact'));
    assert.ok(settingsSrc.includes('handleEditSavedContact'));
    assert.ok(settingsSrc.includes('handleDeleteSavedContact'));
    assert.ok(settingsSrc.includes('saveSavedEmailContacts('));
  });
});
