// Turns frames from a cooking video (plus the caption, and later a transcript) into a rough recipe.
const { withProfile } = require('./_profile');

module.exports = withProfile(async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  var apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(200).json({ error: 'ANTHROPIC_API_KEY not set' });

  var body = req.body || {};
  var frames = Array.isArray(body.frames) ? body.frames.slice(0, 20) : [];
  var shots = Array.isArray(body.shots) ? body.shots.slice(0, 6) : [];
  var caption = String(body.caption || '').slice(0, 6000).trim();
  var transcript = String(body.transcript || '').slice(0, 20000).trim();
  if (!frames.length) return res.status(200).json({ error: 'No video frames received' });

  try {
    var content = [];
    frames.forEach(function(f, i) {
      content.push({ type: 'text', text: 'Frame ' + (i + 1) + ' of ' + frames.length + (f.t != null ? ' (at about ' + Math.round(f.t) + ' seconds)' : '') + ':' });
      content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.b64 } });
    });
    shots.forEach(function(sh, i) {
      content.push({ type: 'text', text: 'Screenshot ' + (i + 1) + ' of ' + shots.length + ' (taken from the post, usually its caption or comments - not part of the video):' });
      content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: sh.b64 } });
    });
    var prompt = 'These are frames taken at even intervals, in time order, from a short cooking video.' +
      (shots.length ? '\n\nThe screenshots show the post\'s caption and/or comments. Treat any recipe text in them as the creator\'s caption.' : '') +
      (caption ? '\n\nThe video\'s caption, written by its creator:\n"""\n' + caption + '\n"""' : '') +
      (transcript ? '\n\nA transcript of what is said in the video:\n"""\n' + transcript + '\n"""' : '') +
      '\n\nWrite a rough recipe from this video. Use ONLY what is shown on screen (text overlays, ingredients and steps visible in the frames), written in the caption or screenshots, or said in the transcript. ' +
      'Never guess, infer or fill in quantities, temperatures, times, ingredients or steps from your own knowledge of what such a recipe usually contains. ' +
      'If an ingredient is shown or mentioned but its amount is not given, write the ingredient with XXX in place of the amount (for example "XXX flour" or "XXX g butter"). ' +
      'If a step is shown but a detail such as time or temperature is not given, write XXX in its place (for example "Bake for XXX minutes"). ' +
      'If the ingredients are split into labelled groups (e.g. Marinade, Sauce), write each group label as its own entry in the ingredients array as "## Label" immediately before that group\'s ingredients, in normal sentence case; if there are no groups add no "## " entries. ' +
      'If the video is not a recipe, or nothing usable can be read, return an empty ingredients array and an empty method array. ' +
      'Put anything useful that does not fit (tips, serving ideas, the creator\'s account name if shown) in "notes", and always start the notes with: "Rough recipe from a video - amounts marked XXX were not shown or said." ' +
      'Return ONLY valid JSON, no markdown, no smart quotes:\n' +
      '{"title":"Recipe name","author":"Creator or account name if shown, else empty string","servings":"4 or empty string","category":"Dinner","ingredients":["## Group label if any","ingredient 1"],"method":["Step 1","Step 2"],"notes":"..."}';
    content.push({ type: 'text', text: prompt });

    var response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 4096, messages: [{ role: 'user', content: content }] })
    });
    var bodyText = await response.text();
    if (!response.ok) return res.status(200).json({ error: 'Anthropic error ' + response.status + ': ' + bodyText.slice(0, 300) });
    var data = JSON.parse(bodyText);
    var text = (data.content || []).map(function(b) { return b.text || ''; }).join('').trim();
    if (!text) return res.status(200).json({ error: 'Empty response' });
    var cleaned = text.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '').trim();
    cleaned = cleaned.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
    var match = cleaned.match(/\{[\s\S]+\}/);
    if (!match) return res.status(200).json({ error: 'Claude said: ' + text.slice(0, 300) });
    var recipe = JSON.parse(match[0]);
    if (!Array.isArray(recipe.ingredients)) recipe.ingredients = [];
    if (!Array.isArray(recipe.method)) recipe.method = [];
    if (!recipe.ingredients.length && !recipe.method.length) return res.status(200).json({ error: 'I could not find a recipe in that video. Try pasting the caption, or a clip where the ingredients are shown on screen.' });
    return res.status(200).json({ recipe: recipe });
  } catch (err) {
    return res.status(200).json({ error: 'Server error: ' + (err.message || String(err)) });
  }
});
