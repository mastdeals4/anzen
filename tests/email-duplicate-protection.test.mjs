import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { build } from 'esbuild';

async function loadSendAttempt() {
  const abs = path.resolve('src/utils/emailSendAttempt.ts');
  const result = await build({
    entryPoints: [abs],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
}

const mod = await loadSendAttempt();

test('Duplicate resend guard requires explicit confirmation for identical delivered payload', () => {
  const fp1 = mod.buildEmailPayloadFingerprint({
    to: ['sonal@shubham.co.in', 'aanvi@anzen.co.in'],
    cc: [],
    bcc: [],
    subject: 'Pricing Request – PT. Mahakam Beta Farma – Non GMO Soy Lecithin – INQ-26-0159',
    body: '<p>Please share price for 500 kg.</p>',
  });

  // Same recipients in different order / casing still match
  const fp2 = mod.buildEmailPayloadFingerprint({
    to: ['AANVI@anzen.co.in', 'sonal@shubham.co.in'],
    subject: 'Pricing Request – PT. Mahakam Beta Farma – Non GMO Soy Lecithin – INQ-26-0159',
    body: '<p>Please share price for 500 kg.</p>',
  });
  assert.equal(fp1, fp2);

  assert.equal(
    mod.shouldConfirmDuplicateResend({
      lastDelivery: { delivered: true },
      deliveredFingerprint: fp1,
      currentFingerprint: fp2,
    }),
    true
  );

  // Modified subject/body is treated as a deliberate new email
  const fpEdited = mod.buildEmailPayloadFingerprint({
    to: ['sonal@shubham.co.in', 'aanvi@anzen.co.in'],
    subject: 'Pricing Request – PT. Mahakam Beta Farma – Revised Qty',
    body: '<p>Please share price for 1000 kg.</p>',
  });
  assert.equal(
    mod.shouldConfirmDuplicateResend({
      lastDelivery: { delivered: true },
      deliveredFingerprint: fp1,
      currentFingerprint: fpEdited,
    }),
    false
  );
});

test('Uncertain attempt blocks automatic retry and reuses same sendAttemptId', () => {
  assert.equal(
    mod.isAttemptBlockedByUncertainty({ delivered: false, uncertain: true }),
    true
  );
  assert.equal(
    mod.resolveSendAttemptId({ sendAttemptId: 'attempt-123', delivered: false }),
    'attempt-123'
  );
});
