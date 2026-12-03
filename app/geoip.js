'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const axios = require('axios');
const tar = require('tar');
const MMDBReader = require('mmdb-reader');
const config = require('../config');
const tools = require('./tools');

const DOWNLOAD_BASE_URL = 'https://download.maxmind.com';
const DEFAULT_INTERVAL_HOURS = 168;
const DEFAULT_DB_PATH = 'GeoLite2-Country.mmdb';
const DEFAULT_SEED_DB_PATH = path.join(__dirname, '..', 'assets', 'GeoLite2-Country.mmdb');

const RESTART_KEYS = [
  'MAXMIND_UPDATE_ENABLED',
  'MAXMIND_ACCOUNT_ID',
  'MAXMIND_KEY',
  'MAXMIND_EDITION_ID',
  'MAXMIND_UPDATE_INTERVAL_HOURS',
  'MAXMIND_DB_PATH',
];

const UPDATE_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

function buildDownloadUrl(editionId = 'GeoLite2-Country', baseUrl = DOWNLOAD_BASE_URL) {
  const edition = String(editionId || 'GeoLite2-Country').trim();
  return `${baseUrl}/geoip/databases/${encodeURIComponent(edition)}/download?suffix=tar.gz`;
}

function resolveDbPath(value) {
  const configured = String(value ?? '').trim() || DEFAULT_DB_PATH;
  return path.isAbsolute(configured) ? configured : path.resolve(__dirname, '..', configured);
}

function isUpdateEnabled(value) {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  return normalized !== 'false' && normalized !== '0' && normalized !== 'no';
}

function requiresRestart(previous = {}, next = {}) {
  return RESTART_KEYS.some(key =>
    Object.prototype.hasOwnProperty.call(next, key)
    && String(next[key] ?? '') !== String(previous[key] ?? '')
  );
}

function resolveUpdateOptions(cfg = {}) {
  if (!isUpdateEnabled(cfg.MAXMIND_UPDATE_ENABLED)) return null;
  const accountId = String(cfg.MAXMIND_ACCOUNT_ID ?? '').trim();
  const licenseKey = String(cfg.MAXMIND_KEY ?? '').trim();
  if (!accountId || !licenseKey) return null;

  const editionId = String(cfg.MAXMIND_EDITION_ID || 'GeoLite2-Country').trim();
  const rawHours = Number(cfg.MAXMIND_UPDATE_INTERVAL_HOURS);
  const intervalHours = Number.isFinite(rawHours) && rawHours > 0
    ? rawHours
    : DEFAULT_INTERVAL_HOURS;

  return { accountId, licenseKey, editionId, intervalHours };
}

function utcDayStart(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function parseRemoteBuildDate(headers = {}) {
  const disposition = headers['content-disposition'] || headers['Content-Disposition'];
  if (disposition) {
    const match = String(disposition).match(/(?:^|[_-])(\d{8})(?:[._]|$)/);
    if (match) {
      const raw = match[1];
      const year = Number(raw.slice(0, 4));
      const month = Number(raw.slice(4, 6));
      const day = Number(raw.slice(6, 8));
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        return Date.UTC(year, month - 1, day);
      }
    }
  }

  const lastModified = headers['last-modified'] || headers['Last-Modified'];
  if (lastModified) {
    return utcDayStart(lastModified);
  }

  return null;
}

function isRemoteNewer(remoteDay, localDay) {
  if (remoteDay == null || localDay == null) return true;
  return remoteDay > localDay;
}

function formatDay(day) {
  return day == null ? 'unknown' : new Date(day).toISOString().slice(0, 10);
}

function localBuildDay(reader) {
  const epoch = Number(reader?.metadata?.build_epoch);
  if (!Number.isFinite(epoch) || epoch <= 0) return null;
  return utcDayStart(new Date(epoch * 1000));
}

function getUserAgent() {
  try {
    return `MailPickupAgent/${require('../package.json').version}`;
  } catch {
    return 'MailPickupAgent';
  }
}

async function findDatabaseFile(dir) {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await findDatabaseFile(fullPath);
      if (nested) return nested;
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.mmdb')) {
      return fullPath;
    }
  }
  return null;
}

async function replaceFile(fileSystem, source, target, retryDelayMs = 500) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await fileSystem.promises.rename(source, target);
      return;
    } catch (err) {
      lastError = err;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      await new Promise(resolve => setTimeout(resolve, retryDelayMs * (attempt + 1)));
    }
  }

  try {
    const data = await fileSystem.promises.readFile(source);
    await fileSystem.promises.writeFile(target, data);
    await fileSystem.promises.rm(source, { force: true });
  } catch (fallbackError) {
    const reason = lastError.code || lastError.message;
    throw new Error(
      `rename failed (${reason}) and in-place fallback failed: ${fallbackError.message}`,
      { cause: fallbackError }
    );
  }
}

function seedDatabaseIfMissing(options = {}) {
  const dbPath = options.dbPath;
  const seedPath = options.seedPath || DEFAULT_SEED_DB_PATH;
  const fileSystem = options.fs || fs;
  const logger = options.logger || tools;

  if (!dbPath) {
    throw new Error('dbPath is required to seed the GeoIP database');
  }
  if (fileSystem.existsSync(dbPath)) return false;
  if (!fileSystem.existsSync(seedPath)) {
    logger.logWarn(`GeoIP seed database not found at ${seedPath}; cannot seed ${dbPath}.`);
    return false;
  }

  fileSystem.mkdirSync(path.dirname(dbPath), { recursive: true });
  const tempPath = `${dbPath}.seed-${process.pid}`;
  try {
    fileSystem.copyFileSync(seedPath, tempPath);
    fileSystem.renameSync(tempPath, dbPath);
  } catch (err) {
    try {
      fileSystem.rmSync(tempPath, { force: true });
    } catch { /* ignore cleanup failure */ }
    throw err;
  }

  logger.logData(`Seeded GeoIP database at ${dbPath} from ${seedPath}.`);
  return true;
}

function createGeoIpService(options = {}) {
  const cfg = options.cfg || config;
  const dbPath = options.dbPath || resolveDbPath(cfg.MAXMIND_DB_PATH);
  const http = options.http || axios;
  const logger = options.logger || tools;
  const initialDelayMs = options.initialDelayMs ?? 5000;
  const fileSystem = options.fs || fs;
  const replaceRetryDelayMs = options.replaceRetryDelayMs ?? 500;
  const seedPath = options.seedPath || DEFAULT_SEED_DB_PATH;

  try {
    seedDatabaseIfMissing({ dbPath, seedPath, fs: options.seedFs || fs, logger });
  } catch (err) {
    logger.logError(`GeoIP database seeding failed: ${err.message}`);
  }

  let reader = loadReader();
  let checking = false;
  let timer = null;
  let initialTimer = null;

  function loadReader() {
    try {
      const next = new MMDBReader(dbPath);
      if (localBuildDay(next) == null) {
        throw new Error('database metadata is missing build_epoch');
      }
      return next;
    } catch (err) {
      logger.logError(`GeoIP database could not be loaded from ${dbPath}: ${err.message}`);
      return null;
    }
  }

  function lookup(ip) {
    if (!reader || !ip) return null;
    try {
      return reader.lookup(ip);
    } catch (err) {
      logger.logError(`GeoIP lookup failed for IP ${ip}: ${err.message}`);
      return null;
    }
  }

  function getBuildDate() {
    const day = localBuildDay(reader);
    return day == null ? null : new Date(day);
  }

  async function checkForUpdate() {
    const opts = resolveUpdateOptions(cfg);
    if (!opts) {
      return { updated: false, reason: 'disabled' };
    }
    if (checking) {
      return { updated: false, reason: 'in-progress' };
    }

    checking = true;
    try {
      const url = buildDownloadUrl(opts.editionId);
      const requestConfig = {
        auth: { username: opts.accountId, password: opts.licenseKey },
        timeout: UPDATE_TIMEOUT_MS,
        maxRedirects: 5,
        validateStatus: status => status >= 200 && status < 300,
        headers: { 'User-Agent': getUserAgent() },
      };

      const headResponse = await http.head(url, requestConfig);
      const remoteDay = parseRemoteBuildDate(headResponse.headers || {});
      const localDay = localBuildDay(reader);

      if (!isRemoteNewer(remoteDay, localDay)) {
        logger.logData(
          `GeoIP database is up to date (local build ${formatDay(localDay)}, remote build ${formatDay(remoteDay)}).`
        );
        return { updated: false, reason: 'up-to-date', remoteDay, localDay };
      }

      logger.logData(
        `GeoIP update available (local build ${formatDay(localDay)}, remote build ${formatDay(remoteDay)}). Downloading...`
      );

      const getResponse = await http.get(url, {
        ...requestConfig,
        responseType: 'arraybuffer',
        timeout: DOWNLOAD_TIMEOUT_MS,
        maxContentLength: MAX_DOWNLOAD_BYTES,
        maxBodyLength: MAX_DOWNLOAD_BYTES,
      });
      const archive = Buffer.from(getResponse.data || []);
      if (archive.length === 0) {
        throw new Error('downloaded archive is empty');
      }

      const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mpa-geoip-'));
      const tempTarget = `${dbPath}.tmp-${process.pid}`;
      try {
        const archivePath = path.join(tempDir, 'database.tar.gz');
        const extractDir = path.join(tempDir, 'extract');
        await fs.promises.writeFile(archivePath, archive);
        await fs.promises.mkdir(extractDir);
        await tar.x({ file: archivePath, cwd: extractDir });

        const extracted = await findDatabaseFile(extractDir);
        if (!extracted) {
          throw new Error('no .mmdb file found in the downloaded archive');
        }

        await fs.promises.copyFile(extracted, tempTarget);
        const candidate = new MMDBReader(tempTarget);
        if (localBuildDay(candidate) == null) {
          throw new Error('downloaded database has invalid metadata');
        }

        await replaceFile(fileSystem, tempTarget, dbPath, replaceRetryDelayMs);
        reader = new MMDBReader(dbPath);

        const installedDay = localBuildDay(reader);
        logger.logData(`GeoIP database updated to build ${formatDay(installedDay)}.`);
        return { updated: true, reason: 'updated', remoteDay, localDay, buildDay: installedDay };
      } finally {
        await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
        await fs.promises.rm(tempTarget, { force: true }).catch(() => {});
      }
    } catch (err) {
      const detail = err.response?.status ? `HTTP ${err.response.status}` : err.message;
      logger.logError(`GeoIP update failed: ${detail}`);
      return { updated: false, reason: 'error', error: detail };
    } finally {
      checking = false;
    }
  }

  function startAutoUpdate() {
    const opts = resolveUpdateOptions(cfg);
    if (!opts) {
    logger.logWarn(
      'GeoIP auto-update disabled: enable MAXMIND_UPDATE_ENABLED and set both MAXMIND_ACCOUNT_ID and MAXMIND_KEY.'
    );
      return false;
    }
    if (timer) return true;

    logger.logData(
      `GeoIP auto-update enabled: checking every ${opts.intervalHours} hour(s).`
    );

    initialTimer = setTimeout(() => {
      void checkForUpdate();
    }, initialDelayMs);
    if (typeof initialTimer.unref === 'function') {
      initialTimer.unref();
    }

    timer = setInterval(() => {
      void checkForUpdate();
    }, opts.intervalHours * 60 * 60 * 1000);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    return true;
  }

  function stopAutoUpdate() {
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { lookup, getBuildDate, checkForUpdate, startAutoUpdate, stopAutoUpdate };
}

const singleton = createGeoIpService();

module.exports = {
  ...singleton,
  createGeoIpService,
  seedDatabaseIfMissing,
  buildDownloadUrl,
  resolveUpdateOptions,
  resolveDbPath,
  requiresRestart,
  parseRemoteBuildDate,
  isRemoteNewer,
  DEFAULT_SEED_DB_PATH,
};
