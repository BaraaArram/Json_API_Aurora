const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
require('dotenv').config();

const app = express();

const PORT = Number(process.env.PORT || 5086);
const API_KEY = String(process.env.ACCESS_API_KEY || '').trim();
const TOKEN_API_URL = process.env.TOKEN_API_URL || 'http://localhost:4000';
const ADMIN_API_KEY = String(process.env.ADMIN_API_KEY || '').trim();
const SHARED_JSON_DIR = path.resolve(process.env.SHARED_JSON_DIR || path.join(__dirname, '..', 'shared-json-store'));
const LEGACY_STORE_PATH = path.join(SHARED_JSON_DIR, 'shared-translations.json');
const DEVICES_STORE_PATH = path.join(SHARED_JSON_DIR, 'devices.json');

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(morgan('tiny'));

function ensureSharedJsonDir() {
  fs.mkdirSync(SHARED_JSON_DIR, { recursive: true });
}

function sanitizeKeySegment(value) {
  return String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 200);
}

function ownerKeyToFilePath(ownerKey) {
  const safe = sanitizeKeySegment(ownerKey);
  if (!safe) {
    return null;
  }
  return path.join(SHARED_JSON_DIR, `${safe}.json`);
}

function deviceIdToOwnerKey(deviceId) {
  const safeDeviceId = sanitizeKeySegment(deviceId);
  if (!safeDeviceId) {
    return null;
  }
  return `device:${safeDeviceId}`;
}

function readTranslationFile(ownerKey) {
  const filePath = ownerKeyToFilePath(ownerKey);
  if (!filePath || !fs.existsSync(filePath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw ? JSON.parse(raw) : null;
  } catch (error) {
    console.error(`Failed to read translation file for ${ownerKey}:`, error);
    return null;
  }
}

function writeTranslationFile(ownerKey, file) {
  const filePath = ownerKeyToFilePath(ownerKey);
  if (!filePath) {
    throw new Error('Invalid ownerKey');
  }
  ensureSharedJsonDir();
  fs.writeFileSync(filePath, JSON.stringify(file, null, 2), 'utf8');
}

function deleteTranslationFile(ownerKey) {
  const filePath = ownerKeyToFilePath(ownerKey);
  if (!filePath || !fs.existsSync(filePath)) {
    return false;
  }
  fs.unlinkSync(filePath);
  return true;
}

function listTranslationFiles() {
  ensureSharedJsonDir();
  const files = [];
  for (const entry of fs.readdirSync(SHARED_JSON_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === 'shared-translations.json') {
      continue;
    }
    const filePath = path.join(SHARED_JSON_DIR, entry.name);
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const file = raw ? JSON.parse(raw) : null;
      if (file && file.ownerKey) {
        files.push(file);
      }
    } catch (error) {
      console.error(`Skipping invalid file ${entry.name}:`, error);
    }
  }
  return files;
}

function buildSharedTranslationFile(payload, existingFile = null) {
  const now = new Date().toISOString();
  const deviceId = String(payload.deviceId || existingFile?.deviceId || '').trim();
  const username = String(payload.username || payload.displayName || existingFile?.username || '').trim();
  const ownerKey = String(payload.ownerKey || existingFile?.ownerKey || '').trim()
    || (deviceId ? deviceIdToOwnerKey(deviceId) : '');

  return {
    ownerKey,
    deviceId,
    username,
    ownerEmail: String(payload.ownerEmail || existingFile?.ownerEmail || '').trim(),
    displayName: username || String(payload.displayName || existingFile?.displayName || '').trim(),
    fileName: String(payload.fileName || existingFile?.fileName || 'translations.json').trim(),
    content: payload.content != null ? payload.content : (existingFile?.content || {}),
    locked: payload.locked != null ? Boolean(payload.locked) : Boolean(existingFile?.locked),
    createdAt: existingFile?.createdAt || now,
    updatedAt: now
  };
}

function getSharedTranslationMetadata(file) {
  const content = file.content && typeof file.content === 'object' && !Array.isArray(file.content)
    ? file.content
    : {};
  const devicesMap = readDevicesStore();
  const lastSeenFromDevices = (devicesMap && devicesMap[file.ownerKey] && devicesMap[file.ownerKey].lastSeen) || file.lastSeen || '';
  return {
    ownerKey: file.ownerKey,
    deviceId: file.deviceId || '',
    username: file.username || file.displayName || '',
    ownerEmail: file.ownerEmail || '',
    displayName: file.displayName || '',
    fileName: file.fileName || '',
    locked: Boolean(file.locked),
    createdAt: file.createdAt || '',
    updatedAt: file.updatedAt || '',
    entries: Object.keys(content).length,
    lastSeen: lastSeenFromDevices
  };
}

function readDevicesStore() {
  try {
    if (!fs.existsSync(DEVICES_STORE_PATH)) return {};
    const raw = fs.readFileSync(DEVICES_STORE_PATH, 'utf8');
    return raw ? JSON.parse(raw) : {};
  } catch (err) {
    console.error('Failed to read devices store:', err);
    return {};
  }
}

function writeDevicesStore(map) {
  try {
    ensureSharedJsonDir();
    fs.writeFileSync(DEVICES_STORE_PATH, JSON.stringify(map || {}, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('Failed to write devices store:', err);
    return false;
  }
}

function updateDeviceLastSeen(ownerKey, deviceId, lastSeen) {
  try {
    const map = readDevicesStore() || {};
    map[ownerKey] = map[ownerKey] || {};
    map[ownerKey].deviceId = deviceId || map[ownerKey].deviceId || '';
    map[ownerKey].lastSeen = lastSeen || new Date().toISOString();
    writeDevicesStore(map);
    return true;
  } catch (err) {
    console.error('Failed to update device lastSeen:', err);
    return false;
  }
}

function migrateLegacyStoreIfNeeded() {
  if (!fs.existsSync(LEGACY_STORE_PATH)) {
    return;
  }
  try {
    const raw = fs.readFileSync(LEGACY_STORE_PATH, 'utf8');
    const store = raw ? JSON.parse(raw) : {};
    if (!store || typeof store !== 'object') {
      return;
    }
    let migrated = 0;
    for (const [ownerKey, file] of Object.entries(store)) {
      if (!file || typeof file !== 'object') {
        continue;
      }
      const key = String(file.ownerKey || ownerKey).trim();
      if (!key || readTranslationFile(key)) {
        continue;
      }
      const normalized = buildSharedTranslationFile({ ...file, ownerKey: key }, file);
      writeTranslationFile(key, normalized);
      migrated += 1;
    }
    if (migrated > 0) {
      const backupPath = `${LEGACY_STORE_PATH}.migrated.${Date.now()}`;
      fs.renameSync(LEGACY_STORE_PATH, backupPath);
      console.log(`Migrated ${migrated} user file(s) from legacy store to per-user JSON files`);
    }
  } catch (error) {
    console.error('Legacy store migration failed:', error);
  }
}

async function requireApiKey(req, res, next) {
  const token = req.header('X-Access-Token') || req.header('X-Api-Key') || (req.header('Authorization') ? req.header('Authorization').replace(/^Bearer\s+/i, '') : '');
  const deviceId = req.header('X-Device-Id') || req.body?.deviceId || req.query?.deviceId;
  const username = req.header('X-Username') || req.body?.username || req.query?.username;

  if (API_KEY && token === API_KEY) {
    return next();
  }

  if (!token) {
    return res.status(401).json({ success: false, error: 'Access token is required' });
  }
  if (!deviceId) {
    return res.status(400).json({ success: false, error: 'Device ID is required' });
  }

  try {
    const fetchResponse = await fetch(`${TOKEN_API_URL.replace(/\/$/, '')}/verify-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, deviceId, username })
    });

    const data = await fetchResponse.json().catch(() => ({}));
    if (!fetchResponse.ok || !data.success) {
      return res.status(fetchResponse.status === 200 ? 403 : fetchResponse.status).json({
        success: false,
        error: data.error || 'Token verification failed'
      });
    }

    req.tokenDetails = data;
    return next();
  } catch (error) {
    console.error('Failed to contact token-api for validation:', error);
    return res.status(502).json({ success: false, error: 'Token validation service unavailable' });
  }
}

function requireAdminKey(req, res, next) {
  if (!ADMIN_API_KEY) {
    return res.status(503).json({ success: false, error: 'Admin API key is not configured on the server' });
  }
  const providedKey = String(req.header('X-Admin-Key') || '').trim();
  if (providedKey !== ADMIN_API_KEY) {
    return res.status(403).json({ success: false, error: 'Admin access denied' });
  }
  return next();
}

function isAdminRequest(req) {
  if (!ADMIN_API_KEY) {
    return false;
  }
  const providedKey = String(req.header('X-Admin-Key') || '').trim();
  return providedKey === ADMIN_API_KEY;
}

function getRequestDeviceId(req) {
  return String(req.header('X-Device-Id') || req.body?.deviceId || '').trim();
}

function isDeviceOwnerKey(ownerKey) {
  return String(ownerKey || '').startsWith('device:');
}

function assertDeviceCanAccess(req, ownerKey, file = null) {
  const existing = file || readTranslationFile(ownerKey);
  if (existing?.locked && !isAdminRequest(req)) {
    return 'File is locked by admin';
  }
  return null;
}

app.options('*', (_req, res) => {
  res.sendStatus(204);
});

app.get('/health', (_req, res) => {
  res.json({
    success: true,
    service: 'json-store-api',
    features: ['device-linking', 'admin-control'],
    adminEnabled: Boolean(ADMIN_API_KEY)
  });
});

app.post('/device/register', requireApiKey, (req, res) => {
  const deviceId = String(req.body?.deviceId || getRequestDeviceId(req) || '').trim();
  const username = String(req.body?.username || '').trim();

  if (!deviceId) {
    return res.status(400).json({ success: false, error: 'deviceId is required' });
  }
  if (!username) {
    return res.status(400).json({ success: false, error: 'username is required' });
  }

  const ownerKey = deviceIdToOwnerKey(deviceId);
  if (!ownerKey) {
    return res.status(400).json({ success: false, error: 'Invalid deviceId' });
  }

  const headerDeviceId = getRequestDeviceId(req);
  if (headerDeviceId && headerDeviceId !== deviceId) {
    return res.status(403).json({ success: false, error: 'X-Device-Id does not match deviceId in body' });
  }

  const existingFile = readTranslationFile(ownerKey);
  if (existingFile?.locked) {
    return res.status(423).json({ success: false, error: 'File is locked by admin' });
  }

  const file = buildSharedTranslationFile({
    ownerKey,
    deviceId,
    username,
    displayName: username,
    fileName: `${username}-translations.json`,
    content: existingFile?.content || {}
  }, existingFile);

  writeTranslationFile(ownerKey, file);

  return res.json({
    success: true,
    ownerKey,
    file: getSharedTranslationMetadata(file)
  });
});

// Lightweight heartbeat to record lastSeen for a device/ownerKey without rewriting whole files
app.post('/device/heartbeat', requireApiKey, (req, res) => {
  try {
    const deviceId = String(req.body?.deviceId || getRequestDeviceId(req) || '').trim();
    const ownerKey = String(req.body?.ownerKey || req.body?.owner || '').trim();
    const lastSeen = String(req.body?.lastSeen || new Date().toISOString()).trim();

    if (!deviceId || !ownerKey) {
      return res.status(400).json({ success: false, error: 'deviceId and ownerKey are required' });
    }

    updateDeviceLastSeen(ownerKey, deviceId, lastSeen);

    return res.json({ success: true, ownerKey, lastSeen });
  } catch (err) {
    console.error('Heartbeat failed:', err);
    return res.status(500).json({ success: false, error: String(err.message || err) });
  }
});

app.get('/admin/files', requireApiKey, requireAdminKey, (_req, res) => {
  const files = listTranslationFiles()
    .map(getSharedTranslationMetadata)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return res.json({ success: true, files });
});

app.patch('/admin/files/:ownerKey/lock', requireApiKey, requireAdminKey, (req, res) => {
  const ownerKey = decodeURIComponent(String(req.params.ownerKey || '').trim());
  if (!ownerKey) {
    return res.status(400).json({ success: false, error: 'ownerKey is required' });
  }

  const file = readTranslationFile(ownerKey);
  if (!file) {
    return res.status(404).json({ success: false, error: 'File not found' });
  }

  const locked = req.body?.locked !== false;
  const updated = buildSharedTranslationFile({ ...file, locked }, file);
  writeTranslationFile(ownerKey, updated);

  return res.json({ success: true, file: getSharedTranslationMetadata(updated) });
});

app.delete('/admin/files/:ownerKey', requireApiKey, requireAdminKey, (req, res) => {
  const ownerKey = decodeURIComponent(String(req.params.ownerKey || '').trim());
  if (!ownerKey) {
    return res.status(400).json({ success: false, error: 'ownerKey is required' });
  }
  if (!deleteTranslationFile(ownerKey)) {
    return res.status(404).json({ success: false, error: 'File not found' });
  }
  return res.json({ success: true });
});

app.get('/shared-translations', requireApiKey, (req, res) => {
  const list = req.query.list;
  const ownerKey = String(req.query.ownerKey || '').trim();

  if (list === 'true') {
    const files = listTranslationFiles()
      .map(getSharedTranslationMetadata)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return res.json({ success: true, files });
  }

  if (!ownerKey) {
    return res.status(400).json({ success: false, error: 'ownerKey is required' });
  }

  const file = readTranslationFile(ownerKey);
  if (!file) {
    return res.status(404).json({ success: false, error: 'File not found' });
  }

  return res.json({ success: true, file });
});

app.post('/shared-translations', requireApiKey, (req, res) => {
  const payload = req.body || {};
  const ownerKey = String(payload.ownerKey || '').trim();
  const content = payload.content;

  if (!ownerKey) {
    return res.status(400).json({ success: false, error: 'ownerKey is required' });
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    return res.status(400).json({ success: false, error: 'content must be an object' });
  }

  const deviceError = assertDeviceCanAccess(req, ownerKey);
  if (deviceError) {
    return res.status(deviceError.includes('locked') ? 423 : 403).json({ success: false, error: deviceError });
  }

  const existingFile = readTranslationFile(ownerKey);
  const file = buildSharedTranslationFile({ ...payload, content }, existingFile);
  writeTranslationFile(ownerKey, file);

  return res.json({ success: true, ownerKey, updatedAt: file.updatedAt, file: getSharedTranslationMetadata(file) });
});

app.delete('/shared-translations', requireApiKey, (req, res) => {
  const ownerKey = String(req.query.ownerKey || '').trim();
  if (!ownerKey) {
    return res.status(400).json({ success: false, error: 'ownerKey is required' });
  }

  const deviceError = assertDeviceCanAccess(req, ownerKey);
  if (deviceError) {
    return res.status(deviceError.includes('locked') ? 423 : 403).json({ success: false, error: deviceError });
  }

  if (!deleteTranslationFile(ownerKey)) {
    return res.status(404).json({ success: false, error: 'File not found' });
  }

  return res.json({ success: true });
});

function handleMergeTranslations(req, res) {
  const sourceOwnerKeys = Array.isArray(req.body.sourceOwnerKeys)
    ? req.body.sourceOwnerKeys.map((key) => String(key || '').trim()).filter(Boolean)
    : [];
  const superOwnerKey = String(req.body.superOwnerKey || 'superfile').trim();
  const allFiles = listTranslationFiles();
  const byKey = Object.fromEntries(allFiles.map((file) => [file.ownerKey, file]));
  const keys = sourceOwnerKeys.length > 0
    ? sourceOwnerKeys.filter((key) => Boolean(byKey[key]))
    : Object.keys(byKey);

  if (!superOwnerKey) {
    return res.status(400).json({ success: false, error: 'superOwnerKey is required' });
  }
  if (sourceOwnerKeys.length > 0 && keys.length === 0) {
    return res.status(400).json({ success: false, error: 'No source files available for merge' });
  }

  let mergedContent = {};
  keys.forEach((key) => {
    const file = byKey[key];
    if (file?.content && typeof file.content === 'object' && !Array.isArray(file.content)) {
      mergedContent = { ...mergedContent, ...file.content };
    }
  });

  const existingFile = readTranslationFile(superOwnerKey);
  const mergedFile = buildSharedTranslationFile({
    ownerKey: superOwnerKey,
    ownerEmail: String(req.body.ownerEmail || '').trim(),
    displayName: String(req.body.displayName || 'Superfile').trim(),
    fileName: String(req.body.fileName || 'superfile.json').trim(),
    content: mergedContent
  }, existingFile);

  writeTranslationFile(superOwnerKey, mergedFile);

  return res.json({
    success: true,
    file: getSharedTranslationMetadata(mergedFile),
    mergedKeys: keys,
    entries: Object.keys(mergedContent).length
  });
}

function requireAdminForMerge(req, res, next) {
  if (!ADMIN_API_KEY) {
    return next();
  }
  const providedKey = String(req.header('X-Admin-Key') || '').trim();
  if (providedKey !== ADMIN_API_KEY) {
    return res.status(403).json({ success: false, error: 'Admin key required to merge superfile' });
  }
  return next();
}

app.post('/shared-translations/merge', requireApiKey, requireAdminForMerge, handleMergeTranslations);

app.get('/shared-json/list', requireApiKey, (_req, res) => {
  const files = listTranslationFiles().map(getSharedTranslationMetadata);
  return res.json({ success: true, files });
});

app.get('/shared-json/get/:fileId', requireApiKey, (req, res) => {
  const fileId = String(req.params.fileId || '').trim();
  if (!fileId) {
    return res.status(400).json({ success: false, error: 'fileId is required' });
  }
  const file = readTranslationFile(fileId);
  if (!file) {
    return res.status(404).json({ success: false, error: 'File not found' });
  }
  return res.json({ success: true, file });
});

app.post('/shared-json/save', requireApiKey, (req, res) => {
  const payload = req.body || {};
  const ownerKey = String(payload.ownerKey || '').trim();
  const content = payload.content;

  if (!ownerKey) {
    return res.status(400).json({ success: false, error: 'ownerKey is required' });
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    return res.status(400).json({ success: false, error: 'content must be an object' });
  }

  const deviceError = assertDeviceCanAccess(req, ownerKey);
  if (deviceError) {
    return res.status(deviceError.includes('locked') ? 423 : 403).json({ success: false, error: deviceError });
  }

  const existingFile = readTranslationFile(ownerKey);
  const file = buildSharedTranslationFile(payload, existingFile);
  writeTranslationFile(ownerKey, file);

  return res.json({ success: true, ownerKey, updatedAt: file.updatedAt });
});

app.delete('/shared-json/delete/:fileId', requireApiKey, (req, res) => {
  const fileId = String(req.params.fileId || '').trim();
  if (!fileId) {
    return res.status(400).json({ success: false, error: 'fileId is required' });
  }

  const deviceError = assertDeviceCanAccess(req, fileId);
  if (deviceError) {
    return res.status(deviceError.includes('locked') ? 423 : 403).json({ success: false, error: deviceError });
  }

  if (!deleteTranslationFile(fileId)) {
    return res.status(404).json({ success: false, error: 'File not found' });
  }
  return res.json({ success: true });
});

app.post('/shared-json/merge', requireApiKey, requireAdminForMerge, handleMergeTranslations);

ensureSharedJsonDir();
migrateLegacyStoreIfNeeded();

app.listen(PORT, () => {
  console.log(`JSON Store API running on http://localhost:${PORT}`);
  console.log(`Shared JSON directory: ${SHARED_JSON_DIR}`);
  console.log(`Admin control: ${ADMIN_API_KEY ? 'enabled' : 'disabled (set ADMIN_API_KEY)'}`);
});
