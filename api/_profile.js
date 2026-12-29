// Personal profiles: who is calling, which R2 folder is theirs, and the passcode check.
// Not an endpoint (the leading underscore keeps Vercel from exposing this file).
//
// Profiles are fixed: Emma keeps the ORIGINAL storage keys (so nothing had to be moved) and
// Mum gets her own folder 'u-mum/'. Passcodes are stored only as salted scrypt hashes in
// profiles.json (in the bucket root). Until Emma sets a passcode, requests that carry no profile
// are treated as Emma's, so the old app keeps working during the switch-over.
const https = require('https');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');

const PROFILES = [
  { id: 'emma', name: 'Emma', prefix: '' },
  { id: 'mum', name: 'Mum', prefix: 'u-mum/' }
];
const als = new AsyncLocalStorage();

function sign(key, msg) {
  return crypto.createHmac('sha256', key).update(msg).digest();
}
function signHex(key, msg) {
  return crypto.createHmac('sha256', key).update(msg).digest('hex');
}
function getSignatureKey(secret, date, region, service) {
  return sign(sign(sign(sign('AWS4' + secret, date), region), service), 'aws4_request');
}

// extraHeaders: optional object of lowercase-named headers (e.g. {'if-match': '"abc123"'})
// that must be included in the SigV4 signature as well as the actual request.
function r2Raw(method, key, body, extraHeaders) {
  const accountId = process.env.R2_ACCOUNT_ID;
  const bucket = process.env.R2_BUCKET_NAME;
  const accessKey = process.env.R2_ACCESS_KEY_ID;
  const secretKey = process.env.R2_SECRET_ACCESS_KEY;
  const host = `${bucket}.${accountId}.r2.cloudflarestorage.com`;
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:\-]|\.\d{3}/g, '').slice(0, 15) + 'Z';
  const dateStamp = amzDate.slice(0, 8);
  const region = 'auto';
  const service = 's3';
  const bodyHash = crypto.createHash('sha256').update(body || '').digest('hex');

  extraHeaders = extraHeaders || {};
  const extraKeys = Object.keys(extraHeaders).sort();

  let canonicalHeaders = `host:${host}\n`;
  for (const k of extraKeys) canonicalHeaders += `${k}:${extraHeaders[k]}\n`;
  canonicalHeaders += `x-amz-content-sha256:${bodyHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = ['host', ...extraKeys, 'x-amz-content-sha256', 'x-amz-date'].join(';');

  const canonicalRequest = `${method}\n/${key}\n\n${canonicalHeaders}\n${signedHeaders}\n${bodyHash}`;
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${crypto.createHash('sha256').update(canonicalRequest).digest('hex')}`;
  const signingKey = getSignatureKey(secretKey, dateStamp, region, service);
  const signature = signHex(signingKey, stringToSign);
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return new Promise((resolve, reject) => {
    const headerMap = {};
    for (const k of extraKeys) headerMap[k] = extraHeaders[k];
    const options = {
      hostname: host,
      path: `/${key}`,
      method,
      headers: Object.assign({
        'Host': host,
        'x-amz-date': amzDate,
        'x-amz-content-sha256': bodyHash,
        'Authorization': authorization,
      }, headerMap, (body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}))
    };
    const req = https.request(options, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}


function currentPrefix() { const s = als.getStore(); return s ? s.prefix : ''; }
function currentIdentity() { const s = als.getStore(); return s ? { id: s.id, name: s.name } : { id: '', name: '' }; }

// ---- profiles.json (small, cached briefly in memory) ----
let cache = null, cacheAt = 0;
async function loadProfiles(force) {
  if (!force && cache && Date.now() - cacheAt < 20000) return cache;
  const res = await r2Raw('GET', 'profiles.json', '');
  let data = {};
  if (res.status === 200) { try { data = JSON.parse(res.body) || {}; } catch (e) { data = {}; } }
  else if (res.status !== 404 && res.status !== 403) throw new Error('R2 GET profiles failed: ' + res.status);
  cache = data; cacheAt = Date.now();
  return data;
}
async function saveProfiles(data) {
  const res = await r2Raw('PUT', 'profiles.json', JSON.stringify(data));
  if (res.status !== 200) throw new Error('R2 PUT profiles failed: ' + res.status);
  cache = data; cacheAt = Date.now();
}
function hashPass(pass, saltHex) {
  return crypto.scryptSync(String(pass), Buffer.from(saltHex, 'hex'), 32).toString('hex');
}
function tokenFor(id, entry) {
  return crypto.createHash('sha256').update(id + ':' + entry.hash).digest('hex');
}
function findProfile(id) { return PROFILES.filter(p => p.id === id)[0] || null; }
function same(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Returns {profile, store} or null (after sending the error response).
async function authenticate(req, res) {
  const h = req.headers || {};
  const id = String(h['x-profile'] || '').toLowerCase();
  const token = String(h['x-token'] || '');
  const data = await loadProfiles(false);
  if (!id) {
    // Legacy client (old cached app) - allowed only until Emma has set a passcode
    if (!data.emma) return { profile: PROFILES[0] };
    res.status(401).json({ error: 'login required', code: 'login' });
    return null;
  }
  const profile = findProfile(id);
  let entry = profile && data[id];
  if (profile && entry && token && same(token, tokenFor(id, entry))) return { profile };
  // The profile list may have changed on another server instance: look once more, uncached
  if (profile && token) {
    const fresh = await loadProfiles(true);
    entry = fresh[id];
    if (entry && same(token, tokenFor(id, entry))) return { profile };
  }
  res.status(401).json({ error: 'login required', code: 'login' });
  return null;
}

// Wraps an API handler: checks who is calling, then runs it with that person's storage folder.
function withProfile(handler, opts) {
  return async function(req, res) {
    if (req.method === 'OPTIONS') return handler(req, res);
    res.setHeader('Vary', 'x-profile, x-token');
    let auth;
    try { auth = await authenticate(req, res); }
    catch (e) { console.error('auth error:', e.message); return res.status(500).json({ error: 'Auth check failed: ' + e.message }); }
    if (!auth) return;
    const prefix = opts && opts.prefix !== undefined ? opts.prefix : auth.profile.prefix;
    return als.run({ prefix: prefix, id: auth.profile.id, name: auth.profile.name }, function() { return handler(req, res); });
  };
}

module.exports = { PROFILES, withProfile, currentPrefix, currentIdentity, loadProfiles, saveProfiles, hashPass, tokenFor, findProfile, same };
