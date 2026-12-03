const webpush = require('web-push');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const tools = require('./tools');
const db = require('./db');

const keysFile = path.join(__dirname, '..', 'config', '.vapid-keys.json');
let vapidKeys;

if (fs.existsSync(keysFile)) {
  try {
    vapidKeys = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
  } catch (err) {
    tools.logError(`Error reading VAPID keys from ${keysFile}: ${err.message}`, null, err);
  }
}

if (!vapidKeys || !vapidKeys.publicKey || !vapidKeys.privateKey) {
  vapidKeys = webpush.generateVAPIDKeys();
  try {
    fs.mkdirSync(path.dirname(keysFile), { recursive: true });
    fs.writeFileSync(keysFile, JSON.stringify(vapidKeys), 'utf8');
    tools.logWarn(`Generated new VAPID keys at ${keysFile}; existing push subscriptions will need to re-subscribe`);
  } catch (err) {
    tools.logError(`Error saving VAPID keys to ${keysFile}: ${err.message}. Keys are in-memory only and will change on restart, invalidating existing subscriptions.`, null, err);
  }
}

function applyVapidDetails() {
  const vapidSubject = (config.VAPID_SUBJECT && String(config.VAPID_SUBJECT).trim()) || 'mailto:admin@localhost';
  try {
    webpush.setVapidDetails(vapidSubject, vapidKeys.publicKey, vapidKeys.privateKey);
  } catch (err) {
    tools.logError(`Error setting VAPID details: ${err.message}`, null, err);
  }
}

applyVapidDetails();

// Initialize the notifications table
db.prepare(`
  CREATE TABLE IF NOT EXISTS notification_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subscription TEXT NOT NULL,
    email_filter TEXT,
    ip_address TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`).run();

// Migration: add ip_address column if it doesn't exist (for databases created before this column was added)
try {
  db.prepare('ALTER TABLE notification_subscriptions ADD COLUMN ip_address TEXT').run();
} catch {
  // Column already exists — ignore
}

module.exports = {
  publicKey: vapidKeys.publicKey,
  db,
  reload: applyVapidDetails,

  getAll: () => {
    return db.prepare('SELECT * FROM notification_subscriptions ORDER BY created_at DESC').all();
  },

  deleteById: (id) => {
    const stmt = db.prepare('DELETE FROM notification_subscriptions WHERE id = ?');
    return stmt.run(id);
  },

  subscribe: (subscription, emailFilter, ipAddress) => {
    const stmt = db.prepare('INSERT INTO notification_subscriptions (subscription, email_filter, ip_address) VALUES (?, ?, ?)');
    return stmt.run(JSON.stringify(subscription), emailFilter, ipAddress || null);
  },

  checkSubscription: (endpoint) => {
    const row = db.prepare('SELECT COUNT(*) AS count FROM notification_subscriptions WHERE subscription LIKE ?').get(`%${endpoint}%`);
    return row.count > 0;
  },

  unsubscribe: (endpoint) => {
    const stmt = db.prepare('DELETE FROM notification_subscriptions WHERE subscription LIKE ?');
    return stmt.run(`%${endpoint}%`);
  },

  getSubscriptionsForRecipients: (recipientEmails) => {
    if (!recipientEmails || recipientEmails.length === 0) {
      return db.prepare('SELECT * FROM notification_subscriptions WHERE email_filter IS NULL').all();
    }
    const placeholders = recipientEmails.map(() => '?').join(',');
    const stmt = db.prepare(`SELECT * FROM notification_subscriptions WHERE email_filter IS NULL OR email_filter IN (${placeholders})`);
    return stmt.all(...recipientEmails);
  },

  sendNotification: async (subscription, payload, attempt = 1) => {
    let parsed;
    try {
      parsed = typeof subscription === 'string' ? JSON.parse(subscription) : subscription;
    } catch (err) {
      tools.logError(`Invalid stored push subscription (not JSON): ${err.message}`, null, err);
      return;
    }

    try {
      await webpush.sendNotification(parsed, JSON.stringify(payload));
    } catch (err) {
      const statusCode = err.statusCode;
      const endpoint = err.endpoint || parsed.endpoint;
      const responseBody = err.body ? ` response: ${err.body}` : '';

      if (statusCode === 404 || statusCode === 410) {
        // Subscription has expired or is no longer valid — remove it.
        module.exports.unsubscribe(parsed.endpoint);
        return;
      }

      if (statusCode === 401 || statusCode === 403) {
        // VAPID key mismatch, invalid subject, or revoked subscription.
        // This subscription can never succeed with the current keys, so remove it
        // and let the client re-subscribe with the current public key.
        tools.logError(`Push notification rejected (HTTP ${statusCode}); removing subscription so client can re-subscribe. Endpoint: ${endpoint},${responseBody || ' response: (empty)'}`, null, err);
        module.exports.unsubscribe(parsed.endpoint);
        return;
      }

      // Retry transient failures: rate limiting, push-service errors, network errors.
      const retryableNetworkCodes = ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE'];
      const retryable = statusCode === 429
        || (statusCode >= 500 && statusCode <= 599)
        || (!statusCode && retryableNetworkCodes.includes(err.code));

      if (retryable && attempt < 3) {
        await tools.sleep(attempt * 2000);
        return module.exports.sendNotification(parsed, payload, attempt + 1);
      }

      tools.logError(`Error sending push notification (HTTP ${statusCode || 'n/a'}): ${err.message}. Endpoint: ${endpoint},${responseBody || ' response: (empty)'}`, null, err);
    }
  },

  notifyQuarantine: async (emailInfo) => {
    const recipients = (emailInfo.recipientAddresses || []).map(r => r.toLowerCase());

    // Find all subscriptions that either have no filter or match one of the recipient emails
    const relevantSubscriptions = module.exports.getSubscriptionsForRecipients(recipients);

    const notificationPromises = relevantSubscriptions.map(sub => {
      return module.exports.sendNotification(sub.subscription, {
        title: 'Email Quarantined',
        body: `From: ${emailInfo.from}\nSubject: ${emailInfo.subject}`,
        url: `/mailq?user=${sub.email_filter || 'all'}`
      });
    });

    await Promise.allSettled(notificationPromises);
  }
};
