const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extractHeaders, renderRawPreview, MAX_PREVIEW_CHARS } = require('../app/emailRawPreview');

test('extractHeaders returns lines before the first blank line', function () {
  const raw = 'From: a@example.com\r\nSubject: Hi\r\n\r\nBody text\r\nSecond line';
  assert.strictEqual(extractHeaders(raw), 'From: a@example.com\r\nSubject: Hi');
});

test('extractHeaders handles LF-only line endings', function () {
  const raw = 'From: a@example.com\nSubject: Hi\n\nBody text';
  assert.strictEqual(extractHeaders(raw), 'From: a@example.com\nSubject: Hi');
});

test('extractHeaders returns the whole message when there is no blank line', function () {
  const raw = 'From: a@example.com\r\nSubject: Hi';
  assert.strictEqual(extractHeaders(raw), raw);
});

test('renderRawPreview escapes HTML in the raw message', function () {
  const html = renderRawPreview('<script>alert("x")</script> & more');
  assert.ok(html.includes('&lt;script&gt;alert("x")&lt;/script&gt; &amp; more'));
  assert.ok(!html.includes('<script>'));
});

test('renderRawPreview shows only headers when requested', function () {
  const html = renderRawPreview('From: a@example.com\r\n\r\nSecret body', true);
  assert.ok(html.includes('From: a@example.com'));
  assert.ok(!html.includes('Secret body'));
});

test('renderRawPreview truncates content over the size limit', function () {
  const html = renderRawPreview('<'.repeat(MAX_PREVIEW_CHARS + 10));
  assert.ok(html.includes('Preview truncated'));
  assert.strictEqual((html.match(/&lt;/g) || []).length, MAX_PREVIEW_CHARS);
});
