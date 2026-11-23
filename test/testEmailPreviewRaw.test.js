const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const config = require('../config');
const router = require('../routes/emailPreview');

let server;
let baseUrl;
let tempDir;

before(async function () {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpa-email-preview-'));
  config.QUARANTINE_DIR = tempDir;
  fs.writeFileSync(
    path.join(tempDir, 'ABC123.MAI'),
    'From: a@example.com\r\nSubject: <b>Hi</b>\r\n\r\nBody line & more'
  );
  const app = express();
  app.use('/', router);
  server = await new Promise(function (resolve) {
    const listener = app.listen(0, '127.0.0.1', function () { resolve(listener); });
  });
  baseUrl = 'http://127.0.0.1:' + server.address().port;
});

after(async function () {
  await new Promise(function (resolve) { server.close(resolve); });
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('RAW view returns escaped source with a sandbox CSP', async function () {
  const response = await fetch(baseUrl + '/?view=RAW&mailKey=ABC123');
  assert.strictEqual(response.status, 200);
  const body = await response.text();
  assert.ok(body.includes('&lt;b&gt;Hi&lt;/b&gt;'));
  assert.ok(body.includes('Body line &amp; more'));
  assert.match(response.headers.get('content-security-policy'), /sandbox allow-same-origin/);
});

test('HEADERS view returns only the header block', async function () {
  const response = await fetch(baseUrl + '/?view=HEADERS&mailKey=ABC123');
  assert.strictEqual(response.status, 200);
  const body = await response.text();
  assert.ok(body.includes('From: a@example.com'));
  assert.ok(!body.includes('Body line'));
});
