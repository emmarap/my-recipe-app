const https = require('https');
const crypto = require('crypto');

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
function r2Request(method, key, body, extraHeaders) {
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

// Reads the current recipes.json plus its ETag, so a later write can be made
// conditional on nothing else having changed it in between.
async function getRecipesWithEtag() {
  const res = await r2Request('GET', 'recipes.json', '');
  if (res.status === 404 || res.status === 403) return { recipes: [], etag: null };
  if (res.status !== 200) throw new Error('R2 GET failed: ' + res.status + ' ' + res.body.slice(0, 200));
  let recipes;
  try { recipes = JSON.parse(res.body); } catch (e) { recipes = []; }
  return { recipes, etag: (res.headers && res.headers.etag) || null };
}

// Writes recipes.json only if it still matches the ETag we read (or, if we
// read nothing, only if it still doesn't exist) — otherwise R2 returns 412
// and the caller knows to retry with fresh data instead of clobbering it.
async function putRecipesConditional(recipes, etag) {
  const body = JSON.stringify(recipes);
  const extraHeaders = etag ? { 'if-match': etag } : { 'if-none-match': '*' };
  return r2Request('PUT', 'recipes.json', body, extraHeaders);
}

// Applies `mutate` (a function recipes[] -> recipes[]) to the latest data,
// retrying with a fresh read if another request wrote in between. This is
// what makes two near-simultaneous saves of DIFFERENT recipes both survive
// instead of one silently overwriting the other.
async function applyRecipeChange(mutate) {
  const maxAttempts = 12;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const { recipes, etag } = await getRecipesWithEtag();
    const newRecipes = mutate(recipes);
    const result = await putRecipesConditional(newRecipes, etag);
    if (result.status === 200) return;
    if (result.status === 412 || result.status === 409) {
      // Someone else wrote first — back off briefly and retry against fresh data.
      await new Promise(r => setTimeout(r, 60 + Math.floor(Math.random() * 140 * (attempt + 1))));
      continue;
    }
    throw new Error('R2 PUT failed: ' + result.status + ' ' + result.body.slice(0, 200));
  }
  throw new Error('R2 PUT failed after retrying due to repeated write conflicts');
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    if (req.method === 'GET') {
      const { recipes, etag } = await getRecipesWithEtag();
      // Photos make this payload large. If the browser already has this exact version,
      // reply 304 with no body so opening the app doesn't re-download everything.
      if (etag) {
        const norm = s => String(s || '').replace(/^W\//, '');
        res.setHeader('ETag', etag);
        res.setHeader('Cache-Control', 'no-cache');
        const inm = req.headers && req.headers['if-none-match'];
        if (inm && norm(inm) === norm(etag)) return res.status(304).end();
      }
      return res.status(200).json({ recipes });
    }
    if (req.method === 'POST') {
      if (req.body && Array.isArray(req.body.batch)) {
        // Many recipes in one read-modify-write (photos omitted by the client are preserved)
        const batch = req.body.batch.filter(b => b && b.id);
        await applyRecipeChange(function(recipes) {
          const out = recipes.slice();
          batch.forEach(function(recipe) {
            const idx = out.findIndex(r => r.id === recipe.id);
            if (idx !== -1) {
              const existing = out[idx];
              if (!('photo' in recipe) && existing.photo) recipe.photo = existing.photo;
              if (!('sourcePhoto' in recipe) && existing.sourcePhoto) recipe.sourcePhoto = existing.sourcePhoto;
              if (!('sourcePhotos' in recipe) && existing.sourcePhotos) recipe.sourcePhotos = existing.sourcePhotos;
              out[idx] = recipe;
            } else out.unshift(recipe);
          });
          return out;
        });
        return res.status(200).json({ ok: true });
      }
      const recipe = req.body;
      if (!recipe || !recipe.id) return res.status(400).json({ error: 'No recipe id' });
      await applyRecipeChange(function(recipes) {
        const idx = recipes.findIndex(r => r.id === recipe.id);
        if (idx !== -1) {
          // The phone's local copy has no photos, so never let a save without photo fields wipe the stored ones
          const existing = recipes[idx];
          if (!('photo' in recipe) && existing.photo) recipe.photo = existing.photo;
          if (!('sourcePhoto' in recipe) && existing.sourcePhoto) recipe.sourcePhoto = existing.sourcePhoto;
          if (!('sourcePhotos' in recipe) && existing.sourcePhotos) recipe.sourcePhotos = existing.sourcePhotos;
          const updated = recipes.slice();
          updated[idx] = recipe;
          return updated;
        }
        return [recipe, ...recipes];
      });
      return res.status(200).json({ ok: true });
    }
    if (req.method === 'DELETE') {
      const id = req.body && req.body.id;
      if (!id) return res.status(400).json({ error: 'No id' });
      await applyRecipeChange(function(recipes) {
        return recipes.filter(r => r.id !== id);
      });
      return res.status(200).json({ ok: true });
    }
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    console.error('recipes error:', e.message);
    return res.status(500).json({ error: e.message });
  }
};
