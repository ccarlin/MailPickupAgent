'use strict';

process.env.NODE_ENV = 'development';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const cookieParser = require('cookie-parser');
const sessionsRouter = require('../routes/sessions');
const authRouter = require('../routes/auth');

const { normalizeSessions } = sessionsRouter;
const { destroySessionsForDevice } = authRouter;

function makeRow({ sid, deviceId, loginTime, expire, authenticated = true, ip = '127.0.0.1' }) {
  return {
    sid,
    expire,
    sess: JSON.stringify({
      authenticated,
      cookie: { originalMaxAge: 2592000000, expires: expire },
      csrfToken: 'token',
      loginMeta: { ip, deviceId, loginTime, identifier: 'Laptop', userAgent: 'Chrome' }
    })
  };
}

function makeStore(rows) {
  const list = rows.slice();
  return {
    rows: list,
    all(cb) { cb(null, list.map(r => ({ ...r }))); },
    destroy(sid, cb) {
      const index = list.findIndex(r => r.sid === sid);
      if (index !== -1) list.splice(index, 1);
      cb(null);
    }
  };
}

async function getSessions(store, sessionID) {
  const app = express();
  app.use((req, res, next) => {
    req.sessionStore = store;
    req.sessionID = sessionID;
    res.render = (view, options) => res.json(options);
    next();
  });
  app.use('/sessions', sessionsRouter);
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/sessions`);
    return await res.json();
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('expired sessions are excluded and active sessions expose their expiration date', async () => {
  const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const future = new Date(Date.now() + 29 * 24 * 60 * 60 * 1000).toISOString();
  const rows = [
    makeRow({ sid: 'expired', deviceId: 'dev-a', loginTime: past, expire: past }),
    makeRow({ sid: 'active', deviceId: 'dev-a', loginTime: future, expire: future })
  ];

  const payload = await getSessions(makeStore(rows), 'active');

  assert.equal(payload.sessions.length, 1);
  assert.equal(payload.sessions[0].sid, 'active');
  assert.equal(payload.sessions[0].expires, future);
  assert.equal(payload.sessions[0].currentUser, true);
});

test('sessions from the same device are deduplicated, keeping the current session', () => {
  const future = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const earlier = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const later = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const rows = [
    makeRow({ sid: 'old', deviceId: 'dev-a', loginTime: earlier, expire: future }),
    makeRow({ sid: 'new', deviceId: 'dev-a', loginTime: later, expire: future }),
    makeRow({ sid: 'other', deviceId: 'dev-b', loginTime: earlier, expire: future }),
    makeRow({ sid: 'legacy-1', deviceId: undefined, loginTime: earlier, expire: future }),
    makeRow({ sid: 'legacy-2', deviceId: undefined, loginTime: later, expire: future })
  ];

  const result = normalizeSessions(rows, 'old');
  assert.deepEqual(result.map(r => r.sid).sort(), ['legacy-1', 'legacy-2', 'old', 'other']);
});

test('destroySessionsForDevice removes prior sessions for the same device only', async () => {
  const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const future = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const deviceId = '11111111-2222-3333-4444-555555555555';
  const store = makeStore([
    makeRow({ sid: 'expired-same-device', deviceId, loginTime: past, expire: past }),
    makeRow({ sid: 'active-same-device', deviceId, loginTime: past, expire: future }),
    makeRow({ sid: 'current', deviceId, loginTime: future, expire: future }),
    makeRow({ sid: 'other-device', deviceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', loginTime: past, expire: future })
  ]);

  await destroySessionsForDevice(store, deviceId, 'current');

  assert.deepEqual(store.rows.map(r => r.sid).sort(), ['current', 'other-device']);
});

test('login replaces prior sessions from the same device', async () => {
  const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const future = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const deviceId = '11111111-2222-3333-4444-555555555555';
  const store = makeStore([
    makeRow({ sid: 'expired-same-device', deviceId, loginTime: past, expire: past }),
    makeRow({ sid: 'active-same-device', deviceId, loginTime: past, expire: future }),
    makeRow({ sid: 'other-device', deviceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', loginTime: past, expire: future })
  ]);

  const app = express();
  app.use(cookieParser());
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => {
    req.cookies.mpa_device = deviceId;
    req.sessionStore = store;
    req.sessionID = 'pre-login';
    req.session = {
      regenerate(cb) {
        req.sessionID = 'new-session';
        cb(null);
      }
    };
    const redirect = res.redirect.bind(res);
    res.redirect = (...args) => {
      store.rows.push({
        sid: req.sessionID,
        expire: future,
        sess: JSON.stringify({ authenticated: req.session.authenticated, loginMeta: req.session.loginMeta })
      });
      return redirect(...args);
    };
    next();
  });
  app.use(authRouter);
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'username=admin&password=admin&identifier=Laptop'
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/');
    assert.deepEqual(store.rows.map(r => r.sid).sort(), ['new-session', 'other-device']);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('sessions view displays an Expires column and uses its index for actions', () => {
  const template = fs.readFileSync(path.join(__dirname, '..', 'views', 'sessions.pug'), 'utf8');
  assert.match(template, /name: 'Expires'/);
  assert.match(template, /var isCurrent = row\.cells\[7\]\.data;/);
});
