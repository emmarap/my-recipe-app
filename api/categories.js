const https = require('https');
const crypto = require('crypto');
const { withProfile, currentPrefix } = require('./_profile');

// Every storage key is put inside the signed-in person's own folder
function r2Request(method, key, body, extraHeaders) {
  return r2RequestRaw(method, currentPrefix() + key, body, extraHeaders);
}

function sign(key, msg) {
  return crypto.createHmac('sha256', key).update(msg).digest();
}
function signHex(key, msg) {
  return crypto.createHmac('sha256', key).update(msg).digest('hex');
}
function getSignatureKey(secret, date, region, service) {
  return sign(sign(sign(sign('AWS4' + secret, date), region), service), 'aws4_request');
}

function r2RequestRaw(method, key, body, extraHeaders) {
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

async function getCategoriesWithEtag() {
  const res = await r2Request('GET', 'categories.json', '');
  if (res.status === 404 || res.status === 403) return { categories: [], etag: null };
  if (res.status !== 200) throw new Error('R2 GET failed: ' + res.status);
  let data;
  try { data = JSON.parse(res.body); } catch (e) { data = {}; }
  return { categories: Array.isArray(data.categories) ? data.categories : [], etag: (res.headers && res.headers.etag) || null };
}

async function putCategoriesConditional(categories, etag) {
  const body = JSON.stringify({ categories });
  const extraHeaders = etag ? { 'if-match': etag } : { 'if-none-match': '*' };
  return r2Request('PUT', 'categories.json', body, extraHeaders);
}

// Retries against fresh data on a conflict, so two near-simultaneous writes
// (e.g. a rename plus a recipe save that touches categories) don't clobber
// each other.
async function applyCategoriesChange(mutate) {
  const maxAttempts = 8;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const { categories, etag } = await getCategoriesWithEtag();
    const newCategories = mutate(categories);
    const result = await putCategoriesConditional(newCategories, etag);
    if (result.status === 200) return newCategories;
    if (result.status === 412 || result.status === 409) {
      await new Promise(r => setTimeout(r, 60 + Math.floor(Math.random() * 140)));
      continue;
    }
    throw new Error('R2 PUT failed: ' + result.status + ' ' + result.body.slice(0, 200));
  }
  throw new Error('R2 PUT failed after retrying due to repeated write conflicts');
}

module.exports = withProfile(async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    if (req.method === 'GET') {
      const { categories } = await getCategoriesWithEtag();
      return res.status(200).json({ categories });
    }
    if (req.method === 'POST') {
      const { categories } = req.body || {};
      if (!Array.isArray(categories)) return res.status(400).json({ error: 'Invalid' });
      await applyCategoriesChange(function() { return categories; });
      return res.status(200).json({ ok: true });
    }
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    console.error('categories error:', e.message);
    return res.status(500).json({ error: e.message });
  }
});
