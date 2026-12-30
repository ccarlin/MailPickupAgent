const express = require('express');
const router = express.Router();
const tools = require('../app/tools');

function parseSession(row) {
  try {
    const raw = row.sess ? (typeof row.sess === 'string' ? JSON.parse(row.sess) : row.sess) : row;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
}

function toTimestamp(value) {
  if (!value) return NaN;
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  return Date.parse(value);
}

function isExpired(row, data, now) {
  const expires = row.expire || (data && data.cookie && data.cookie.expires);
  const time = toTimestamp(expires);
  return !Number.isNaN(time) && time <= now;
}

function isPreferred(candidate, current) {
  if (candidate.currentUser !== current.currentUser) return candidate.currentUser;
  const candidateLogin = toTimestamp(candidate.loginTime) || 0;
  const currentLogin = toTimestamp(current.loginTime) || 0;
  if (candidateLogin !== currentLogin) return candidateLogin > currentLogin;
  return (toTimestamp(candidate.expires) || 0) > (toTimestamp(current.expires) || 0);
}

function normalizeSessions(sessions, currentSid, now = Date.now()) {
  if (!Array.isArray(sessions)) return [];

  const bySid = new Map();
  for (const row of sessions) {
    const data = parseSession(row);
    if (!data || data.authenticated !== true) continue;
    if (isExpired(row, data, now)) continue;
    const meta = data.loginMeta || {};
    const sid = row.sid || 'unknown';
    bySid.set(sid, {
      sid,
      ip: meta.ip || 'unknown',
      deviceId: meta.deviceId || null,
      userAgent: meta.userAgent || 'unknown',
      loginTime: meta.loginTime || null,
      expires: row.expire || (data.cookie && data.cookie.expires) || null,
      identifier: meta.identifier || null,
      currentUser: sid === currentSid
    });
  }

  const byDevice = new Map();
  for (const entry of bySid.values()) {
    if (!entry.deviceId) continue;
    const existing = byDevice.get(entry.deviceId);
    if (!existing || isPreferred(entry, existing)) byDevice.set(entry.deviceId, entry);
  }
  const preferredSids = new Set(Array.from(byDevice.values(), entry => entry.sid));
  return Array.from(bySid.values()).filter(entry => !entry.deviceId || preferredSids.has(entry.sid));
}

router.get('/', async (req, res) => {
  const store = req.sessionStore;
  const sessions = await new Promise((resolve) => {
    if (typeof store.all !== 'function') return resolve([]);
    store.all((err, rows) => {
      if (err) {
        tools.logError(`Error fetching sessions: ${err.message}`);
        return resolve([]);
      }
      resolve(rows || []);
    });
  });

  res.render('sessions', { title: 'Active Sessions', sessions: normalizeSessions(sessions, req.sessionID) });
});

router.post('/:sid/destroy', async (req, res) => {
  const store = req.sessionStore;
  const targetSid = req.params.sid;

  if (!targetSid) {
    return res.status(400).json({ error: 'Missing session ID' });
  }

  if (targetSid === req.sessionID) {
    return res.status(400).json({ error: 'Cannot destroy your own session. Use the Logout link instead.' });
  }

  await new Promise((resolve) => {
    store.destroy(targetSid, (err) => {
      if (err) {
        tools.logError(`Error destroying session ${targetSid}: ${err.message}`, req.ip || req.socket.remoteAddress || '127.0.0.1');
        resolve(false);
      } else {
        tools.logData(`Session ${targetSid} destroyed by ${req.sessionID}`, 'INFO', req.ip || req.socket.remoteAddress || '127.0.0.1');
        resolve(true);
      }
    });
  });

  res.redirect('/sessions');
});

module.exports = router;
module.exports.normalizeSessions = normalizeSessions;
