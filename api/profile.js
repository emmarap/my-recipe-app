const P = require('./_profile');

const failed = {};   // crude brake on passcode guessing: profile -> {n, until}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  try {
    if (req.method === 'GET') {
      const data = await P.loadProfiles(true);
      return res.status(200).json({ profiles: P.PROFILES.map(p => ({ id: p.id, name: p.name, claimed: !!data[p.id] })) });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const b = req.body || {};
    const profile = P.findProfile(String(b.profile || ''));
    if (!profile) return res.status(400).json({ error: 'Unknown profile' });
    const pass = String(b.passcode || '');
    const data = await P.loadProfiles(true);
    const entry = data[profile.id];

    if (b.action === 'claim') {
      if (entry) return res.status(409).json({ error: 'That profile already has a passcode' });
      if (pass.length < 4) return res.status(400).json({ error: 'Use at least 4 characters' });
      const salt = require('crypto').randomBytes(16).toString('hex');
      const created = { salt: salt, hash: P.hashPass(pass, salt), created: new Date().toISOString() };
      data[profile.id] = created;
      await P.saveProfiles(data);
      return res.status(200).json({ ok: true, token: P.tokenFor(profile.id, created) });
    }

    if (!entry) return res.status(400).json({ error: 'This profile has no passcode yet' });
    const f = failed[profile.id] || { n: 0, until: 0 };
    if (Date.now() < f.until) return res.status(429).json({ error: 'Too many tries. Wait a moment and try again.' });
    const good = P.same(P.hashPass(pass, entry.salt), entry.hash);
    if (!good) {
      f.n++; if (f.n >= 5) { f.until = Date.now() + 30000; f.n = 0; }
      failed[profile.id] = f;
      return res.status(401).json({ error: 'Wrong passcode' });
    }
    failed[profile.id] = { n: 0, until: 0 };

    if (b.action === 'login') return res.status(200).json({ ok: true, token: P.tokenFor(profile.id, entry) });
    if (b.action === 'change') {
      const np = String(b.newPasscode || '');
      if (np.length < 4) return res.status(400).json({ error: 'Use at least 4 characters' });
      const salt = require('crypto').randomBytes(16).toString('hex');
      const updated = { salt: salt, hash: P.hashPass(np, salt), created: entry.created, changed: new Date().toISOString() };
      data[profile.id] = updated;
      await P.saveProfiles(data);
      return res.status(200).json({ ok: true, token: P.tokenFor(profile.id, updated) });
    }
    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('profile error:', e.message);
    return res.status(500).json({ error: e.message });
  }
};
