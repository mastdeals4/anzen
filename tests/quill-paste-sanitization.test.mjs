import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';

let sanitizerBundlePromise;
async function getSanitizerBundleCode() {
  if (!sanitizerBundlePromise) {
    sanitizerBundlePromise = (async () => {
      const result = await build({
        entryPoints: ['src/utils/quillPasteSanitizer.ts'],
        bundle: true,
        write: false,
        format: 'iife',
        globalName: 'QuillPasteSanitizer',
        platform: 'browser',
      });
      return result.outputFiles[0].text;
    })();
  }
  return sanitizerBundlePromise;
}

test('Quill paste sanitizer strips malicious payloads and preserves safe email formatting in real browser DOM', async () => {
  const bundleCode = await getSanitizerBundleCode();
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch {
    browser = await chromium.launch({ channel: 'chrome', headless: true });
  }

  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><html><body><div id="probe"></div></body></html>');
    await page.addScriptTag({ content: bundleCode });

    const results = await page.evaluate(() => {
      const { sanitizeQuillHtml, pasteSanitizedHtmlIntoQuill } = window.QuillPasteSanitizer;
      window.__xssExecuted = 0;

      // 1. Ordinary formatted email paste
      const formatted = sanitizeQuillHtml(
        '<p>Dear <strong>Customer</strong>,</p><ul><li><em>Item 1</em></li><li><u>Item 2</u></li></ul><table><tr><th>Product</th><th>Price</th></tr><tr><td>Zinc Oxide</td><td>USD 6.14</td></tr></table>'
      );

      // 2. Malicious IMG event-handler paste
      const imgXss = sanitizeQuillHtml(
        '<p>Hello</p><img src="https://avira.co.id/logo.png" onerror="window.__xssExecuted++" onload="window.__xssExecuted++" alt="Logo">'
      );

      // 3. javascript: URL paste
      const jsUrl = sanitizeQuillHtml(
        '<p><a href="javascript:window.__xssExecuted++">Click</a> and <img src="javascript:alert(1)"></p>'
      );

      // 4. Malicious SVG paste
      const svgXss = sanitizeQuillHtml(
        '<p>Before</p><svg onload="window.__xssExecuted++"><script>window.__xssExecuted++</script></svg><p>After</p>'
      );

      // 5. Safe hyperlink and safe image paste
      const safeMedia = sanitizeQuillHtml(
        '<p><a href="https://www.avira.co.id" target="_blank">Avira</a> <a href="mailto:sales@avira.co.id">Email</a> <img src="https://www.avira.co.id/logo.png" alt="Avira"></p>'
      );

      // Verify none of the sanitized outputs execute when inserted into DOM
      const probe = document.getElementById('probe');
      probe.innerHTML = `${imgXss}${jsUrl}${svgXss}`;

      // 6. Verify pasteSanitizedHtmlIntoQuill uses clipboard.convert + updateContents (never dangerouslyPasteHTML)
      let convertArg = null;
      let updatedDelta = null;
      let insertedPlain = null;
      let dangerouslyCalled = false;

      class FakeDelta {
        constructor(ops = []) { this.ops = ops; }
        retain(n) { return new FakeDelta([...this.ops, { retain: n }]); }
        delete(n) { return new FakeDelta([...this.ops, { delete: n }]); }
        concat(other) { return new FakeDelta([...this.ops, ...(other.ops || [])]); }
        length() { return 5; }
      }
      class FakeQuill {
        constructor() {
          this.root = { innerHTML: '<p>Initial</p>' };
          this.clipboard = {
            convert: (html) => {
              convertArg = html;
              return new FakeDelta([{ insert: 'Converted' }]);
            },
            dangerouslyPasteHTML: () => {
              dangerouslyCalled = true;
            },
          };
        }
        getSelection() { return { index: 0, length: 0 }; }
        getLength() { return 8; }
        updateContents(delta) {
          updatedDelta = delta;
          this.root.innerHTML = convertArg || this.root.innerHTML;
        }
        setSelection() {}
        insertText(_idx, text) { insertedPlain = text; }
      }
      FakeQuill.import = (name) => (name === 'delta' ? FakeDelta : null);

      const q1 = new FakeQuill();
      const afterMaliciousPaste = pasteSanitizedHtmlIntoQuill(
        q1,
        '<p>Quotation</p><img src="x" onerror="window.__xssExecuted++"><svg onload="alert(1)"></svg><a href="javascript:alert(1)">Bad</a>',
        'Quotation'
      );

      // 7. Plain-text fallback when HTML strips to empty
      const q2 = new FakeQuill();
      pasteSanitizedHtmlIntoQuill(q2, '<svg onload="alert(1)"></svg>', 'Plain fallback text');

      return {
        xssExecuted: window.__xssExecuted,
        formatted,
        imgXss,
        jsUrl,
        svgXss,
        safeMedia,
        convertArg,
        dangerouslyCalled,
        hasUpdatedDelta: Boolean(updatedDelta),
        afterMaliciousPaste,
        insertedPlain,
      };
    });

    assert.equal(results.xssExecuted, 0);
    assert.match(results.formatted, /<strong>Customer<\/strong>/);
    assert.match(results.formatted, /<table>/);
    assert.doesNotMatch(results.imgXss, /onerror|onload/i);
    assert.doesNotMatch(results.jsUrl, /javascript:/i);
    assert.doesNotMatch(results.svgXss, /<svg|<script/i);
    assert.match(results.svgXss, /<p>Before<\/p>/);
    assert.match(results.svgXss, /<p>After<\/p>/);
    assert.match(results.safeMedia, /href="https:\/\/www\.avira\.co\.id"/);
    assert.match(results.safeMedia, /href="mailto:sales@avira\.co\.id"/);
    assert.match(results.safeMedia, /<img[^>]+src="https:\/\/www\.avira\.co\.id\/logo\.png"/);
    assert.equal(results.dangerouslyCalled, false);
    assert.equal(results.hasUpdatedDelta, true);
    assert.doesNotMatch(results.convertArg || '', /onerror|javascript:|<svg/i);
    assert.doesNotMatch(results.afterMaliciousPaste || '', /onerror|javascript:|<svg/i);
    assert.equal(results.insertedPlain, 'Plain fallback text');
  } finally {
    await browser.close();
  }
});

test('GmailLikeComposer intercepts clipboard paste in capture phase before Quill processes it', () => {
  const composerSrc = readFileSync(new URL('../src/components/crm/GmailLikeComposer.tsx', import.meta.url), 'utf8');

  assert.match(composerSrc, /onPasteCapture=\{handleQuillPasteCapture\}/);
  assert.match(composerSrc, /pasteSanitizedHtmlIntoQuill\(quill,\s*html,\s*plainText\)/);
  assert.match(composerSrc, /value=\{sanitizedQuillBody\}/);
  assert.match(composerSrc, /const sanitizedBody = DOMPurify\.sanitize\(body/);
  assert.doesNotMatch(composerSrc, /dangerouslyPasteHTML/);
});
