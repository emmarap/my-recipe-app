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

// extraHeaders: optional object of lowercase-named headers (e.g. {'if-match': '"abc123"'})
// that must be included in the SigV4 signature as well as the actual request.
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

// ---------------------------------------------------------------------------
// Photos live in their own R2 objects so the recipe list stays small.
//   photo-main-<id>.json -> { photo: "data:image/jpeg;base64,..." }
//   photo-src-<id>.json  -> { sourcePhotos: ["data:...", ...] }
// recipes.json entries carry only small flags: hasPhoto, srcCount, photoRev.
// (Entries not yet migrated may still hold embedded photo fields.)
// ---------------------------------------------------------------------------
const SAFE_ID = /^[A-Za-z0-9_.-]{1,80}$/;
const mainKey = id => 'photo-main-' + id + '.json';
const srcKey = id => 'photo-src-' + id + '.json';
const PHOTO_FIELDS = ['photo', 'sourcePhoto', 'sourcePhotos'];
const FLAG_FIELDS = ['hasPhoto', 'srcCount', 'photoRev'];

function embeddedSrc(r) {
  if (r && Array.isArray(r.sourcePhotos)) return r.sourcePhotos.filter(Boolean);
  if (r && r.sourcePhoto) return [r.sourcePhoto];
  return [];
}
function hasEmbedded(r) {
  return !!(r && (r.photo || embeddedSrc(r).length));
}
function omit(r, keys) {
  const c = {};
  for (const k in r) if (keys.indexOf(k) === -1) c[k] = r[k];
  return c;
}

// Split an incoming recipe into its clean fields and any photo parts it carries.
function prepare(recipe) {
  const prepared = { clean: omit(recipe, PHOTO_FIELDS.concat(FLAG_FIELDS)), photo: undefined, src: undefined };
  if ('photo' in recipe) prepared.photo = recipe.photo || '';
  if ('sourcePhotos' in recipe || 'sourcePhoto' in recipe) prepared.src = embeddedSrc(recipe);
  return prepared;
}

async function putObject(key, obj, createOnly) {
  const body = JSON.stringify(obj);
  const res = await r2Request('PUT', key, body, createOnly ? { 'if-none-match': '*' } : undefined);
  if (res.status === 200) return true;
  if (createOnly && (res.status === 412 || res.status === 409)) return false;
  throw new Error('R2 PUT failed: ' + res.status + ' ' + res.body.slice(0, 200));
}
async function getObject(key) {
  const res = await r2Request('GET', key, '');
  if (res.status === 404 || res.status === 403) return null;
  if (res.status !== 200) throw new Error('R2 GET failed: ' + res.status);
  try { return JSON.parse(res.body); } catch (e) { return null; }
}

// Build the stored entry from an incoming recipe and the existing stored entry.
function mergeEntry(existing, prepared, rev) {
  const e = Object.assign({}, prepared.clean);
  const ex = existing || {};
  if (prepared.photo !== undefined) e.hasPhoto = !!prepared.photo;
  else {
    e.hasPhoto = !!(ex.hasPhoto || ex.photo);
    if (ex.photo) e.photo = ex.photo; // not migrated yet: keep embedded until migration moves it
  }
  if (prepared.src !== undefined) e.srcCount = prepared.src.length;
  else {
    const emb = embeddedSrc(ex);
    e.srcCount = emb.length ? emb.length : (ex.srcCount || 0);
    if (ex.sourcePhotos) e.sourcePhotos = ex.sourcePhotos;
    if (ex.sourcePhoto) e.sourcePhoto = ex.sourcePhoto;
  }
  if (rev) e.photoRev = rev;
  else if (ex.photoRev) e.photoRev = ex.photoRev;
  return e;
}

// What the list endpoint sends: no photo data, just flags.
function listEntry(r) {
  const e = omit(r, PHOTO_FIELDS);
  if (e.hasPhoto === undefined) e.hasPhoto = !!r.photo;
  if (e.srcCount === undefined) e.srcCount = embeddedSrc(r).length;
  return e;
}

async function writePhotoParts(id, prepared) {
  let rev;
  if (prepared.photo !== undefined || prepared.src !== undefined) {
    if (!SAFE_ID.test(String(id))) throw Object.assign(new Error('Bad recipe id'), { code: 400 });
    rev = String(Date.now());
    if (prepared.photo !== undefined) await putObject(mainKey(id), { photo: prepared.photo });
    if (prepared.src !== undefined) await putObject(srcKey(id), { sourcePhotos: prepared.src });
  }
  return rev;
}

async function savePhotoPart(res, id, part, cacheable) {
  if (!SAFE_ID.test(String(id))) return res.status(400).json({ error: 'Bad id' });
  const isMain = part !== 'src';
  let obj = await getObject(isMain ? mainKey(id) : srcKey(id));
  let found = !!obj;
  if (!obj) {
    // Fallback for recipes whose photos haven't been migrated yet
    const { recipes } = await getRecipesWithEtag();
    const r = recipes.find(x => x.id === id);
    obj = isMain ? { photo: (r && r.photo) || '' } : { sourcePhotos: r ? embeddedSrc(r) : [] };
  }
  if (found && cacheable) res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  else res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json(obj);
}

async function migrateBatch() {
  const start = Date.now();
  const { recipes: stored } = await getRecipesWithEtag();
  const todo = stored.filter(hasEmbedded);
  const done = [];
  for (const r of todo) {
    if (done.length >= 1 && Date.now() - start > 6000) break;
    if (!SAFE_ID.test(String(r.id))) { done.push(r.id); continue; }
    if (r.photo) await putObject(mainKey(r.id), { photo: r.photo }, true);
    const src = embeddedSrc(r);
    if (src.length) await putObject(srcKey(r.id), { sourcePhotos: src }, true);
    done.push(r.id);
  }
  if (done.length) {
    const doneSet = new Set(done);
    await applyRecipeChange(function(recipes) {
      return recipes.map(function(r) {
        if (!doneSet.has(r.id) || !hasEmbedded(r)) return r;
        if (!SAFE_ID.test(String(r.id))) return r; // can't store its photos separately; leave as is
        const e = omit(r, PHOTO_FIELDS);
        e.hasPhoto = !!(r.hasPhoto || r.photo);
        e.srcCount = embeddedSrc(r).length || r.srcCount || 0;
        return e;
      });
    });
  }
  return { migrated: done.length, remaining: todo.length - done.length };
}

const recipesHandler = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    if (req.method === 'GET') {
      const q = req.query || {};
      if (q.photo) return await savePhotoPart(res, String(q.photo), String(q.part || 'main'), true);
      const { recipes, etag } = await getRecipesWithEtag();
      // If the browser already has this exact version, reply 304 with no body.
      if (etag) {
        const norm = s => String(s || '').replace(/^W\//, '');
        res.setHeader('ETag', etag);
        res.setHeader('Cache-Control', 'no-cache');
        const inm = req.headers && req.headers['if-none-match'];
        if (inm && norm(inm) === norm(etag)) return res.status(304).end();
      }
      return res.status(200).json({
        recipes: recipes.map(listEntry),
        needsMigration: recipes.some(hasEmbedded)
      });
    }
    if (req.method === 'POST') {
      if (req.body && req.body.migrate) {
        const out = await migrateBatch();
        return res.status(200).json(Object.assign({ ok: true }, out));
      }
      if (req.body && Array.isArray(req.body.batch)) {
        const items = req.body.batch.filter(b => b && b.id).map(prepare);
        const revs = [];
        for (const p of items) revs.push(await writePhotoParts(p.clean.id, p));
        await applyRecipeChange(function(recipes) {
          const out = recipes.slice();
          items.forEach(function(p, n) {
            const idx = out.findIndex(r => r.id === p.clean.id);
            const entry = mergeEntry(idx !== -1 ? out[idx] : null, p, revs[n]);
            if (idx !== -1) out[idx] = entry; else out.unshift(entry);
          });
          return out;
        });
        return res.status(200).json({ ok: true });
      }
      const recipe = req.body;
      if (!recipe || !recipe.id) return res.status(400).json({ error: 'No recipe id' });
      const prepared = prepare(recipe);
      const rev = await writePhotoParts(recipe.id, prepared);
      let saved = null;
      await applyRecipeChange(function(recipes) {
        const idx = recipes.findIndex(r => r.id === recipe.id);
        saved = mergeEntry(idx !== -1 ? recipes[idx] : null, prepared, rev);
        if (idx !== -1) {
          const updated = recipes.slice();
          updated[idx] = saved;
          return updated;
        }
        return [saved, ...recipes];
      });
      return res.status(200).json({ ok: true, hasPhoto: !!saved.hasPhoto, srcCount: saved.srcCount || 0, photoRev: saved.photoRev || '' });
    }
    if (req.method === 'DELETE') {
      const id = req.body && req.body.id;
      if (!id) return res.status(400).json({ error: 'No id' });
      await applyRecipeChange(function(recipes) {
        return recipes.filter(r => r.id !== id);
      });
      if (SAFE_ID.test(String(id))) {
        try { await r2Request('DELETE', mainKey(id), ''); await r2Request('DELETE', srcKey(id), ''); } catch (e) {}
      }
      return res.status(200).json({ ok: true });
    }
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    console.error('recipes error:', e.message);
    return res.status(e.code === 400 ? 400 : 500).json({ error: e.message });
  }
};
module.exports = withProfile(recipesHandler);
module.exports.raw = recipesHandler;   // used by shared.js (same logic, different storage folder)
