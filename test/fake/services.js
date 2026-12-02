'use strict';
/**
 * Stand-in third party APIs for the UrlFetchApp fake: a made-up ad platform,
 * the Frankfurter rates API (v2 shape, checked by hand on 2026-11-10) and a
 * Mailchimp Marketing API v3 stand-in written from Mailchimp's documentation.
 */

function json(code, body, headers) {
  return { code, body, headers };
}

function installAdPlatform(w, { days, apiKey = 'test-key', pageSize = 100, base = 'https://ads.example.test' }) {
  const state = { faults: [], requests: [] };
  w.route((url) => url.startsWith(base + '/v1/costs'), (req) => {
    state.requests.push(req);
    if (req.headers.Authorization !== 'Bearer ' + apiKey) return json(401, { error: 'bad key' });
    const fault = state.faults.shift();
    if (fault) {
      if (fault.html) return { code: 200, headers: { 'Content-Type': 'text/html' }, body: '<html>maintenance</html>' };
      if (fault.throw) return { throw: fault.throw };
      return json(fault.code, { error: 'fault' }, fault.headers);
    }
    const q = new URL(req.url).searchParams;
    const from = q.get('from');
    const to = q.get('to');
    if (!from || !to) return json(400, { error: 'from and to are required' });
    const matching = days.filter((d) => !d || (d.date >= from && d.date <= to));
    const offset = q.get('page_token') ? Number(Buffer.from(q.get('page_token'), 'base64').toString()) : 0;
    const slice = matching.slice(offset, offset + pageSize);
    const next = offset + pageSize < matching.length ? Buffer.from(String(offset + pageSize)).toString('base64') : null;
    return json(200, { data: slice, next_page_token: next });
  });
  return state;
}

/** The currency codes the stand-in knows, as the real API knows them: it answers an unknown one with 422 for the whole request. */
const FRANKFURTER_CODES = ['AUD', 'BGN', 'BRL', 'CAD', 'CHF', 'CNY', 'CZK', 'DKK', 'EUR', 'GBP', 'HKD', 'HUF', 'IDR', 'ILS', 'INR', 'ISK',
  'JPY', 'KRW', 'MXN', 'MYR', 'NOK', 'NZD', 'PHP', 'PLN', 'RON', 'SEK', 'SGD', 'THB', 'TRY', 'ZAR'];

function installFrankfurter(w, rates) {
  const state = { requests: [] };
  w.route((url) => url.startsWith('https://api.frankfurter.dev/v2/rates'), (req) => {
    state.requests.push(req);
    const q = new URL(req.url).searchParams;
    if (q.get('base') !== 'USD') return json(422, { status: 422, message: 'unsupported base in this stand-in' });
    const quotes = (q.get('quotes') || '').split(',').filter(Boolean);
    const unknown = quotes.filter((c) => !FRANKFURTER_CODES.includes(c) && !rates.some((r) => r.quote === c));
    if (unknown.length) return json(422, { status: 422, message: 'not found: ' + unknown.join(',') });
    const from = q.get('from') || '0000-00-00';
    const to = q.get('to') || '9999-99-99';
    return json(200, rates.filter((r) => quotes.includes(r.quote) && r.date >= from && r.date <= to));
  });
  return state;
}

/**
 * A stand-in for the Mailchimp Marketing API v3 "Add or update list member" call, written from Mailchimp's
 * public documentation and never compared with a live account. It answers the real address shape,
 * https://<dc>.api.mailchimp.com/3.0/lists/{list_id}/members/{subscriber_hash}, so the data center that the
 * code takes from the key suffix is tested; an address on another host has no route and fails like a DNS error.
 *
 * What it follows from the documentation: HTTP basic auth with any username and the key (a wrong key, or a
 * key for another data center, is a 401 "API Key Invalid"); a list id it does not hold is a 404 "Resource
 * Not Found"; PUT adds a member when the hash is new (status from status_if_new) and updates it when it is not,
 * keeping the status the member already has; the member id in the reply is the MD5 of the lowercased email.
 * What it is strict about where the documentation is silent: the hash in the path must equal the MD5 of the
 * lowercased email in the body, status_if_new must be given, and tags must be a list of text.
 * Refusals are a 400 with {type, title, status, detail, instance}: a fake looking address ("Invalid Resource"),
 * a member that was deleted for good ("Forgotten Email Not Subscribed") and an address with a compliance
 * state (an existing member that is cleaned, "Member In Compliance State").
 */
function installMailchimp(w, { key = 'standin-test-key-us21', dc = 'us21', audience = 'a1b2c3d4e5', members = [] } = {}) {
  const crypto = require('node:crypto');
  const hashOf = (email) => crypto.createHash('md5').update(String(email).toLowerCase(), 'utf8').digest('hex');
  const store = new Map();
  for (const m of members) store.set(hashOf(m.email), { email: m.email.toLowerCase(), status: m.status || 'subscribed', tags: m.tags || [], merge_fields: m.merge_fields || {} });
  const forgotten = new Set();
  const state = { requests: [], members: store, forgotten, faults: [] };
  const refusal = (title, detail, status = 400) => json(status, { type: 'https://mailchimp.com/developer/marketing/docs/errors/', title, status, detail, instance: 'stand-in-' + (state.requests.length) });
  w.route((url, method) => /^https:\/\/[a-z]+[0-9]+\.api\.mailchimp\.com\/3\.0\/lists\//.test(url) && method === 'put', (req) => {
    state.requests.push(req);
    const u = new URL(req.url);
    const sentAuth = String(req.headers.Authorization || '');
    // The username is any text: only the part after the first colon is the key.
    const sentKey = Buffer.from(sentAuth.replace(/^Basic /, ''), 'base64').toString().split(':').slice(1).join(':');
    if (!sentAuth.startsWith('Basic ') || sentKey !== key || u.hostname !== dc + '.api.mailchimp.com') {
      return refusal('API Key Invalid', "Your API key may be invalid, or you've attempted to access the wrong datacenter.", 401);
    }
    const fault = state.faults.shift();
    if (fault) return json(fault.code, fault.body || { title: 'Fault', status: fault.code }, fault.headers);
    const m = /^\/3\.0\/lists\/([^/]+)\/members\/([^/]+)$/.exec(u.pathname);
    if (!m) return refusal('Resource Not Found', 'The requested resource could not be found.', 404);
    if (m[1] !== audience) return refusal('Resource Not Found', 'The requested resource could not be found.', 404);
    let body;
    try { body = JSON.parse(req.payload); } catch (e) { return refusal('Invalid Resource', 'The body is not JSON.'); }
    if (!body || typeof body.email_address !== 'string') return refusal('Invalid Resource', 'Please provide a valid email address.');
    if (body.status_if_new !== 'subscribed' && body.status_if_new !== 'unsubscribed' && body.status_if_new !== 'cleaned' && body.status_if_new !== 'pending' && body.status_if_new !== 'transactional') return refusal('Invalid Resource', 'The resource submitted could not be validated. For field-specific details, see the \'errors\' array.');
    if (body.tags !== undefined && !(Array.isArray(body.tags) && body.tags.every((t) => typeof t === 'string'))) return refusal('Invalid Resource', 'The resource submitted could not be validated. For field-specific details, see the \'errors\' array.');
    const hash = hashOf(body.email_address);
    if (m[2] !== hash) return refusal('Invalid Resource', 'The subscriber hash does not match the email address.');
    if (forgotten.has(hash)) return refusal('Forgotten Email Not Subscribed', body.email_address + ' was permanently deleted and cannot be re-imported. The contact must re-subscribe to get back on the list.');
    if (/fake|invalid/.test(body.email_address.toLowerCase())) {
      return refusal('Invalid Resource', body.email_address + ' looks fake or invalid, please enter a real email address.');
    }
    const had = store.get(hash);
    if (had && had.status === 'cleaned') return refusal('Member In Compliance State', body.email_address + ' is already a list member in compliance state due to unsubscribe, bounce, or compliance review and cannot be subscribed.');
    const member = had || { email: body.email_address.toLowerCase(), status: body.status_if_new, tags: [], merge_fields: {} };
    Object.assign(member.merge_fields, body.merge_fields || {});
    for (const t of body.tags || []) if (!member.tags.includes(t)) member.tags.push(t);
    store.set(hash, member);
    return json(200, { id: hash, email_address: member.email, status: member.status, merge_fields: member.merge_fields, tags: member.tags.map((name, i) => ({ id: i + 1, name })), list_id: audience });
  });
  return state;
}

module.exports = { installAdPlatform, installFrankfurter, installMailchimp };
