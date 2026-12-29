// The Shared page: one pool of recipes that every signed-in person can see.
// It is the same recipe storage code as recipes.js, just kept in the 'shared/' folder,
// and every recipe saved here is stamped with who shared it.
const { withProfile, currentIdentity } = require('./_profile');
const recipes = require('./recipes');

module.exports = withProfile(async function handler(req, res) {
  if (req.method === 'POST' && req.body && typeof req.body === 'object') {
    const who = currentIdentity();
    const stamp = function(r) {
      if (!r || typeof r !== 'object') return;
      r.sharedBy = who.name; r.sharedById = who.id;
      if (!r.sharedAt) r.sharedAt = new Date().toISOString();
    };
    if (Array.isArray(req.body.batch)) req.body.batch.forEach(stamp);
    else if (!req.body.migrate) stamp(req.body);
  }
  return recipes.raw(req, res);
}, { prefix: 'shared/' });
