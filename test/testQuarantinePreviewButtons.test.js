const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const pug = require('pug');

const email = {
  filepath: 'ABC123',
  date: '11/23/2026, 10:00:00 AM',
  recipients: 'recipient@example.com',
  sender: 'sender@example.com',
  subject: 'Test',
  spamScore: '1.0',
  antiSpam: 'none',
  clientip: '127.0.0.1',
  dkim: 'false',
  safe: false,
  reason: ''
};

const locals = {
  title: 'Mail Quarentine',
  emails: [email],
  currentTime: '11/23/2026, 10:00:00 AM',
  filterUser: null,
  csrfToken: 'test-token',
  version: 'test'
};

test('quarantine grid renders raw and headers preview buttons', function () {
  const html = pug.renderFile(path.join(__dirname, '../views/MailqGrid.pug'), locals);
  assert.ok(html.includes('data-view="raw"'), 'grid should render a Raw preview button');
  assert.ok(html.includes('data-view="headers"'), 'grid should render a Headers preview button');
});

test('quarantine card renders raw and headers preview buttons', function () {
  const html = pug.renderFile(path.join(__dirname, '../views/mailqCard.pug'), locals);
  assert.ok(html.includes('data-view="raw"'), 'grid should render a Raw preview button');
  assert.ok(html.includes('data-view="headers"'), 'grid should render a Headers preview button');
});
