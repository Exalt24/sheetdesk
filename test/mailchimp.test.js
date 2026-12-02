'use strict';
/**
 * Push leads to Mailchimp (src/Mailchimp.js, docs/mailchimp.md). The code is written from Mailchimp's
 * Marketing API v3 documentation and runs here against the stand-in in test/fake/services.js, never against
 * a live Mailchimp account. Each test says which promise it holds: the hash of the lowercased email, the
 * rerun that adds no second member, the lead that is refused without stopping the others, the key that is
 * never written anywhere, and the data center that comes from the key.
 */
const crypto = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSeeded, HEADERS } = require('./helpers/load');
const { installMailchimp } = require('./fake/services');

const KEY = 'standin-test-key-us21';
const AUDIENCE = 'a1b2c3d4e5';
const SECRET = 'WEBHOOK-SECRET';
const md5 = (s) => crypto.createHash('md5').update(s, 'utf8').digest('hex');

/** A project with the key and the audience set, the stand-in up, and an empty Leads tab. */
function setup(over = {}, world) {
  const p = loadSeeded(world ? { world } : {});
  p.setProp('MAILCHIMP_API_KEY', over.key === undefined ? KEY : over.key);
  p.setProp('MAILCHIMP_AUDIENCE_ID', over.audience === undefined ? AUDIENCE : over.audience);
  p.setProp('WEBHOOK_SECRET', SECRET);
  p.fill('Leads', HEADERS.leads, []);
  p.mc = installMailchimp(p.w, over.stand || {});
  return p;
}

/** Leads arrive the way they do in real use: through the webhook, so lead_id and the rest are stored as text. */
function addLeads(p, leads) {
  for (const l of leads) {
    const contents = JSON.stringify(Object.assign({ secret: SECRET, client: 'Summit Yoga' }, l));
    const reply = JSON.parse(p.call('doPost', { postData: { contents, type: 'application/json', length: contents.length, name: 'postData' }, parameter: {}, parameters: {}, queryString: '', contentLength: contents.length }).getContent());
    assert.equal(reply.ok, true, JSON.stringify(reply));
  }
}

const push = (p) => p.plain(p.call('pushLeadsToMailchimp'));
const log = (p) => (p.rows('Mailchimp Log') || []).slice(1);
const GOOD = [
  { lead_id: 'z-1', name: 'Ana Archer', email: 'ana.archer@example.com', source: 'facebook' },
  { lead_id: 'z-2', name: 'Ben Okafor', email: 'ben.okafor@example.com', source: 'search' },
  { lead_id: 'z-3', name: 'Cleo', email: 'cleo@example.com' }
];

test('CLASS-TABLE: the hash is the MD5 of the lowercased email, written as 32 hex digits, and matches the example in the Mailchimp documentation', () => {
  const p = setup();
  // Mailchimp's own example in the "Add or update list member" page.
  assert.equal(p.call('mailchimpMemberHash_', 'Urist.McVankab@freddiesjokes.com'), '62eeb292278cc15f5817cb78f7790b08');
  for (const email of ['ana@example.com', 'ANA@EXAMPLE.COM', '  Ana@Example.com ', 'zoë@example.com', 'a+tag@sub.example.co.uk']) {
    const h = p.call('mailchimpMemberHash_', email);
    assert.equal(h, md5(email.trim().toLowerCase()), email);
    assert.match(h, /^[0-9a-f]{32}$/);
  }
  assert.equal(p.call('mailchimpMemberHash_', 'ANA@example.com'), p.call('mailchimpMemberHash_', 'ana@EXAMPLE.com'), 'case never changes the member');
});

test('CLASS-TABLE: the data center is the text after the last dash of the key', () => {
  const p = setup();
  const dc = (k) => p.call('mailchimpDataCenter_', k);
  assert.equal(dc('standin-test-key-us21'), 'us21');
  assert.equal(dc('abc-def-us9'), 'us9', 'the last dash, not the first');
  assert.equal(dc('abc-eu1'), 'eu1');
  for (const bad of ['nodash', '-us21', 'abc-', 'abc-US21', 'abc-us', 'abc-21', 'abc-us21 x', '']) assert.equal(dc(bad), null, JSON.stringify(bad));
});

test('CLASS-TABLE: one PUT per lead to the data center of the key, with basic auth, the hash in the path and the body Mailchimp documents', () => {
  const p = setup();
  addLeads(p, GOOD);
  const r = push(p);
  assert.deepEqual(r, { considered: 3, pushed: 3, alreadyPushed: 0, notSubscribed: 0, skipped: [], refused: [], left: 0 });
  assert.equal(p.mc.requests.length, 3);
  const [a, b, c] = p.mc.requests;
  assert.equal(a.method, 'put');
  assert.equal(a.url, 'https://us21.api.mailchimp.com/3.0/lists/' + AUDIENCE + '/members/' + md5('ana.archer@example.com'));
  // basic auth, any username, the key as the password
  assert.equal(a.headers.Authorization, 'Basic ' + Buffer.from('sheetdesk:' + KEY).toString('base64'));
  assert.deepEqual(JSON.parse(a.payload), { email_address: 'ana.archer@example.com', status_if_new: 'subscribed', tags: ['Summit Yoga', 'facebook'], merge_fields: { FNAME: 'Ana', LNAME: 'Archer' } });
  assert.deepEqual(JSON.parse(b.payload).merge_fields, { FNAME: 'Ben', LNAME: 'Okafor' });
  // one word is a first name only, and a lead with no source has the client as its only tag
  assert.deepEqual(JSON.parse(c.payload), { email_address: 'cleo@example.com', status_if_new: 'subscribed', tags: ['Summit Yoga'], merge_fields: { FNAME: 'Cleo' } });
  assert.equal(p.mc.members.size, 3);
});

test('CLASS-TABLE: a lead with no name sends no merge fields, a name of several words keeps the rest as the last name, and a tag is cut at 100 characters and never repeated', () => {
  const p = setup();
  const body = (lead) => p.plain(p.call('mailchimpBody_', lead));
  assert.deepEqual(body({ client: 'Summit Yoga', name: '', email: 'a@example.com', source: '' }), { email_address: 'a@example.com', status_if_new: 'subscribed', tags: ['Summit Yoga'] });
  assert.deepEqual(body({ client: 'C', name: '  Ana  Maria   de la Cruz ', email: 'a@example.com', source: 'C' }).merge_fields, { FNAME: 'Ana', LNAME: 'Maria de la Cruz' });
  assert.deepEqual(body({ client: 'C', name: '', email: 'a@example.com', source: 'C' }).tags, ['C'], 'the same text is one tag');
  assert.equal(body({ client: 'x'.repeat(130), name: '', email: 'a@example.com', source: '' }).tags[0].length, 100);
});

test('CLASS-TABLE: the same address in a different case is one member: the hash is taken after lowercasing', () => {
  const p = setup();
  addLeads(p, [
    { lead_id: 'u-1', email: 'Ana.Archer@Example.com' },
    { lead_id: 'u-2', email: 'ana.archer@example.com' },
    { lead_id: 'u-3', email: 'ANA.ARCHER@EXAMPLE.COM' }
  ]);
  const r = push(p);
  assert.equal(r.pushed, 3);
  assert.deepEqual(r.refused, []);
  assert.equal(p.mc.members.size, 1, 'three leads, one person, one member');
  assert.ok(p.mc.requests.every((q) => q.url.endsWith('/members/' + md5('ana.archer@example.com'))));
});

test('CLASS-TABLE: a rerun makes no second member and asks Mailchimp nothing; a lost log makes the same calls again and still no second member', () => {
  const p = setup();
  addLeads(p, GOOD);
  push(p);
  assert.equal(log(p).length, 3);
  assert.deepEqual(log(p).map((r) => [r[0], r[1], r[2]]), GOOD.map((l) => ['Summit Yoga', l.lead_id, md5(l.email)]));
  assert.deepEqual(log(p).map((r) => r[3]), ['subscribed', 'subscribed', 'subscribed']);
  const again = push(p);
  assert.deepEqual(again, { considered: 3, pushed: 0, alreadyPushed: 3, notSubscribed: 0, skipped: [], refused: [], left: 0 });
  assert.equal(p.mc.requests.length, 3, 'no call on the rerun');
  assert.equal(p.mc.members.size, 3);
  assert.equal(log(p).length, 3, 'and no second log row');
  // the log tab is lost: the PUT is keyed by the hash, so Mailchimp updates and does not add
  p.w.run(() => { const s = p.ss.getSheetByName('Mailchimp Log'); s.deleteRows(2, 3); });
  const third = push(p);
  assert.equal(third.pushed, 3);
  assert.equal(p.mc.requests.length, 6);
  assert.equal(p.mc.members.size, 3, 'still three members');
  assert.equal(log(p).length, 3);
});

test('CLASS-TABLE: a lead added after a run is the only one pushed on the next', () => {
  const p = setup();
  addLeads(p, GOOD.slice(0, 2));
  push(p);
  addLeads(p, [{ lead_id: 'z-9', name: 'Dee Dee', email: 'dee@example.com' }]);
  const r = push(p);
  assert.equal(r.pushed, 1);
  assert.equal(r.alreadyPushed, 2);
  assert.equal(p.mc.requests.length, 3);
});

test('CLASS-TABLE: a lead id such as 007 and the same id for another client are told apart in the log', () => {
  const p = setup();
  addLeads(p, [
    { lead_id: '007', email: 'bond@example.com' },
    { lead_id: '007', email: 'bond@example.com', client: 'Harbor Lane Bakery' }
  ]);
  const r = push(p);
  assert.equal(r.pushed, 2, 'two leads, one id, two clients: both sent (the PUT updates the one member)');
  assert.equal(p.mc.members.size, 1);
  const again = push(p);
  assert.equal(again.alreadyPushed, 2);
  assert.equal(again.pushed, 0);
  assert.deepEqual(log(p).map((r) => r[1]), ['007', '007']);
  const tags = [...p.mc.members.values()][0].tags;
  assert.deepEqual(tags.sort(), ['Harbor Lane Bakery', 'Summit Yoga']);
});

test('CLASS-TABLE: a lead Mailchimp refuses is named with its title and detail and skipped, the others still go, and only the refused one is asked again', () => {
  const p = setup();
  addLeads(p, [GOOD[0], { lead_id: 'z-bad', name: 'Fay Kerr', email: 'fake.person@example.com' }, GOOD[1], GOOD[2]]);
  const r = push(p);
  assert.equal(r.pushed, 3, 'the three good leads went, one on each side of the refused one');
  assert.deepEqual(r.refused, [{ lead_id: 'z-bad', client: 'Summit Yoga', title: 'Invalid Resource', detail: 'fake.person@example.com looks fake or invalid, please enter a real email address.' }]);
  assert.equal(p.mc.members.size, 3);
  assert.deepEqual(log(p).map((x) => x[1]), ['z-1', 'z-2', 'z-3'], 'the refused lead is not logged as pushed');
  const again = push(p);
  assert.equal(again.pushed, 0);
  assert.equal(again.alreadyPushed, 3);
  assert.equal(again.refused.length, 1, 'it is named again until someone fixes the address');
  assert.equal(p.mc.requests.length, 5, 'one more call, for the refused lead only');
});

test('CLASS-TABLE: a member that was deleted for good is refused with Mailchimp\'s own title and the run goes on', () => {
  const p = setup();
  p.mc.forgotten.add(md5('gone@example.com'));
  addLeads(p, [{ lead_id: 'g-1', email: 'gone@example.com' }, GOOD[0]]);
  const r = push(p);
  assert.equal(r.pushed, 1);
  assert.equal(r.refused[0].title, 'Forgotten Email Not Subscribed');
  assert.equal(r.refused[0].lead_id, 'g-1');
});

test('CLASS-TABLE: a lead with no email or with a value that is not an address is skipped with the reason and never sent', () => {
  const p = setup();
  addLeads(p, [
    { lead_id: 'n-1', name: 'No Mail' },
    { lead_id: 'n-2', name: 'Bad Mail', email: 'ana@gmail' },
    { lead_id: 'n-3', name: 'Two', email: 'a@example.com, b@example.com' },
    GOOD[0]
  ]);
  const r = push(p);
  assert.equal(r.pushed, 1);
  assert.deepEqual(r.skipped, [
    { lead_id: 'n-1', client: 'Summit Yoga', reason: 'no email' },
    { lead_id: 'n-2', client: 'Summit Yoga', reason: 'not an email address' },
    { lead_id: 'n-3', client: 'Summit Yoga', reason: 'not an email address' }
  ]);
  assert.equal(p.mc.requests.length, 1);
});

test('CLASS-TABLE: a 429 with Retry-After waits that long and the lead goes through on the next try', () => {
  const p = setup();
  addLeads(p, [GOOD[0]]);
  p.mc.faults.push({ code: 429, body: { title: 'Too Many Requests', status: 429, detail: 'You have exceeded the limit of 10 simultaneous connections.' }, headers: { 'Retry-After': '3' } });
  const before = p.w.sleeps.length;
  const r = push(p);
  assert.equal(r.pushed, 1);
  assert.deepEqual(r.refused, []);
  assert.deepEqual(p.w.sleeps.slice(before), [3000]);
  assert.equal(p.mc.requests.length, 2);
  assert.equal(p.mc.members.size, 1);
});

test('CLASS-TABLE: a wrong key stops the run with a clear message, sends nothing again and logs nothing', () => {
  const wrong = 'wrong-test-key-us21';
  const p = setup({ key: wrong });
  addLeads(p, GOOD);
  assert.throws(() => p.call('pushLeadsToMailchimp'), (e) => /did not accept the key/.test(e.message) && /MAILCHIMP_API_KEY/.test(e.message) && !e.message.includes(wrong));
  assert.equal(p.mc.requests.length, 1, 'the first 401 ends the run: every lead would fail the same way');
  assert.equal(p.mc.members.size, 0);
  assert.deepEqual(log(p), []);
});

test('CLASS-TABLE: a key for another data center gets a 401 from the host the key names, and the message says to check the data center', () => {
  const p = setup({ key: 'standin-test-key-us9' });
  addLeads(p, [GOOD[0]]);
  assert.throws(() => p.call('pushLeadsToMailchimp'), /including the data center at its end/);
  assert.ok(p.mc.requests[0].url.startsWith('https://us9.api.mailchimp.com/3.0/lists/'), p.mc.requests[0].url);
});

test('CLASS-TABLE: an audience Mailchimp does not have stops the run with the property name', () => {
  const p = setup({ audience: 'zzzzzzzzzz' });
  addLeads(p, GOOD);
  assert.throws(() => p.call('pushLeadsToMailchimp'), /does not have that audience.*MAILCHIMP_AUDIENCE_ID/);
  assert.equal(p.mc.requests.length, 1);
});

test('CLASS-TABLE: the key and the audience id are checked before any request', () => {
  for (const [over, re] of [
    [{ key: '' }, /Set the MAILCHIMP_API_KEY script property first/],
    [{ key: 'nodatacenter' }, /does not end with a data center/],
    [{ audience: '' }, /Set the MAILCHIMP_AUDIENCE_ID script property first/],
    [{ audience: 'a1/../b2' }, /letters and digits only/]
  ]) {
    const p = setup(over);
    addLeads(p, [GOOD[0]]);
    assert.throws(() => p.call('pushLeadsToMailchimp'), re, JSON.stringify(over));
    assert.equal(p.mc.requests.length, 0);
    assert.equal(p.rows('Mailchimp Log'), null, 'and no log tab is made');
  }
});

test('CLASS-TABLE: when Mailchimp is down part way, the leads already pushed are logged and the rerun carries on from the next', () => {
  const p = setup();
  addLeads(p, GOOD);
  // the first call runs normally, then lead 2 meets five 503 answers in a row, which is the whole retry allowance
  p.mc.faults.push(null);
  for (let i = 0; i < 5; i++) p.mc.faults.push({ code: 503, body: { title: 'Service Unavailable', status: 503 } });
  assert.throws(() => p.call('pushLeadsToMailchimp'), /The Mailchimp push stopped.*503.*a rerun carries on/s);
  assert.equal(log(p).length, 1, 'the first lead is logged');
  assert.equal(p.mc.members.size, 1);
  const r = push(p);
  assert.equal(r.pushed, 2);
  assert.equal(r.alreadyPushed, 1);
  assert.equal(p.mc.members.size, 3);
});

test('CLASS-TABLE: an unusable reply (a page that is not the member) stops the run and is not logged as pushed', () => {
  const p = setup();
  addLeads(p, [GOOD[0]]);
  p.w.http.routes[p.w.http.routes.length - 1].handler = () => ({ code: 200, body: { id: 'not-the-hash', status: 'subscribed' } });
  assert.throws(() => p.call('pushLeadsToMailchimp'), /the member in the reply is not the one that was sent/);
  assert.deepEqual(log(p), []);
});

test('CLASS-TABLE: a member that is already unsubscribed in Mailchimp keeps that status, is counted as not subscribed and is not asked again', () => {
  const p = setup({ stand: { members: [{ email: 'ana.archer@example.com', status: 'unsubscribed' }] } });
  addLeads(p, GOOD);
  const r = push(p);
  assert.equal(r.pushed, 3);
  assert.equal(r.notSubscribed, 1);
  assert.equal(p.mc.members.get(md5('ana.archer@example.com')).status, 'unsubscribed', 'the PUT does not resubscribe anyone');
  assert.deepEqual(log(p).map((x) => x[3]), ['unsubscribed', 'subscribed', 'subscribed']);
  assert.equal(push(p).alreadyPushed, 3);
});

test('CLASS-TABLE: the time budget stops the run, says how many are left, and the rerun sends only those', () => {
  const p = setup({}, { cost: { fetchMs: 100000 } });
  addLeads(p, [...GOOD, { lead_id: 'z-4', email: 'dan@example.com' }, { lead_id: 'z-5', email: 'eve@example.com' }]);
  const r = push(p);
  assert.equal(r.pushed, 3, 'three calls of 100 seconds pass the 4.5 minute budget');
  assert.equal(r.left, 2);
  assert.equal(log(p).length, 3);
  const next = push(p);
  assert.equal(next.pushed, 2);
  assert.equal(next.alreadyPushed, 3);
  assert.equal(next.left, 0);
  assert.equal(p.mc.members.size, 5);
});

test('CLASS-TABLE: the key is never written to a log line, a cell, a result, a message or an error, and travels only in the Authorization header', () => {
  const secrets = [KEY, KEY.slice(0, -5), Buffer.from('sheetdesk:' + KEY).toString('base64')];
  const p = setup();
  addLeads(p, [...GOOD, { lead_id: 'z-bad', email: 'fake@example.com' }]);
  const texts = [];
  texts.push(JSON.stringify(push(p)));
  p.call('menuPushLeadsToMailchimp');
  const wrong = setup({ key: 'wrong-test-key-us21' });
  addLeads(wrong, [GOOD[0]]);
  try { wrong.call('menuPushLeadsToMailchimp'); } catch (e) { texts.push(String(e.message), String(e.stack)); }
  for (const w of [p, wrong]) {
    texts.push(w.w.logs.join('\n'), JSON.stringify(w.w.ui.toasts));
    for (const s of w.ss._sheets) texts.push(JSON.stringify(w.rows(s._name)));
    for (const c of w.w.http.log) {
      assert.ok(!c.url.includes('standin-test-key') && !c.url.includes('wrong-test-key'), 'not in the address: ' + c.url);
      assert.ok(!String(c.payload).includes('standin-test-key'), 'not in the body');
    }
  }
  for (const text of texts) for (const s of secrets) assert.ok(!text.includes(s), 'the key or its encoding appears in: ' + text.slice(0, 120));
  assert.ok(p.w.http.log.every((c) => c.headers.Authorization === 'Basic ' + secrets[2]), 'the header is where it goes');
});

test('CLASS-TABLE: the menu item pushes the leads and the toast says what went, what was there already and what was refused or skipped', () => {
  const p = setup();
  p.w.callSimple('onOpen', {});
  const data = p.w.ui.menus[0].items.find((i) => i.sub && i.caption === 'Data');
  assert.deepEqual(data.sub.map((i) => i.caption), ['Pull ad costs', 'Pull currency rates', 'Push leads to Mailchimp']);
  assert.equal(data.sub[2].fn, 'menuPushLeadsToMailchimp');
  addLeads(p, [GOOD[0], GOOD[1], { lead_id: 'z-bad', email: 'fake@example.com' }, { lead_id: 'z-none' }]);
  p.call('menuPushLeadsToMailchimp');
  assert.deepEqual(p.w.ui.toasts, [{
    msg: '2 pushed, 0 already pushed. 1 refused by Mailchimp: z-bad of Summit Yoga (Invalid Resource: fake@example.com looks fake or invalid, please enter a real email address.). 1 skipped: z-none of Summit Yoga (no email).',
    title: 'Mailchimp'
  }]);
  p.w.ui.toasts.length = 0;
  p.call('menuPushLeadsToMailchimp');
  assert.equal(p.w.ui.toasts[0].msg, '0 pushed, 2 already pushed. 1 refused by Mailchimp: z-bad of Summit Yoga (Invalid Resource: fake@example.com looks fake or invalid, please enter a real email address.). 1 skipped: z-none of Summit Yoga (no email).');
});

test('CLASS-TABLE: the toast names at most five leads and counts the rest, and says how many were left for the next run', () => {
  const p = setup();
  const r = { pushed: 1, alreadyPushed: 0, notSubscribed: 2, skipped: [], left: 4, refused: [] };
  for (let i = 1; i <= 7; i++) r.skipped.push({ lead_id: 'l-' + i, client: 'C', reason: 'no email' });
  assert.equal(p.call('mailchimpMessage_', r),
    '1 pushed, 0 already pushed. 7 skipped: l-1 of C (no email), l-2 of C (no email), l-3 of C (no email), l-4 of C (no email), l-5 of C (no email) and 2 more. ' +
    '2 not subscribed in Mailchimp (for example unsubscribed), left as they are. 4 left for the next run, because the time ran out.');
  assert.equal(p.call('mailchimpMessage_', { pushed: 0, alreadyPushed: 0, notSubscribed: 0, skipped: [], left: 0, refused: [] }), '0 pushed, 0 already pushed');
});

test('CLASS-TABLE: the Mailchimp Log tab has the header the code expects, and a renamed header fails loudly', () => {
  const p = setup();
  addLeads(p, [GOOD[0]]);
  push(p);
  assert.deepEqual(p.rows('Mailchimp Log')[0], ['client', 'lead_id', 'member_hash', 'status', 'pushed_at']);
  p.w.run(() => p.ss.getSheetByName('Mailchimp Log').getRange(1, 3).setValue('hash'));
  assert.throws(() => p.call('pushLeadsToMailchimp'), /unexpected headers/);
});

test('CLASS-TABLE: a lead whose email was changed in the Leads tab goes again as a new member, and a lead with the same id and address for another client is its own push', () => {
  const p = setup();
  addLeads(p, [GOOD[0]]);
  push(p);
  p.w.run(() => p.ss.getSheetByName('Leads').getRange(2, 5).setValue('ana.new@example.com'));
  const r = push(p);
  assert.equal(r.pushed, 1, 'a new address has a new hash, so it is a new push');
  assert.equal(r.alreadyPushed, 0);
  assert.equal(p.mc.members.size, 2);
  const q = setup();
  addLeads(q, [{ lead_id: 'same', email: 'twin@example.com' }]);
  push(q);
  addLeads(q, [{ lead_id: 'same', email: 'twin@example.com', client: 'Harbor Lane Bakery' }]);
  const second = push(q);
  assert.equal(second.pushed, 1, 'the id and the address are the same, the client is not');
  assert.equal(second.alreadyPushed, 1);
});

test('CLASS-TABLE: the log is written under the script lock, the lock is released, and a lock that is free in a few seconds is waited for', () => {
  const p = setup();
  addLeads(p, GOOD);
  const seen = { releases: 0, tries: [], heldAtLogWrite: null };
  p.w.hook = ({ name, args }) => {
    if (name === 'Lock.releaseLock') seen.releases++;
    if (name === 'Lock.tryLock') seen.tries.push(args && args[0]);
    if (name === 'Range.setValues') seen.heldAtLogWrite = p.w.locks.script.holder === p.w.execId;
  };
  push(p);
  assert.equal(seen.heldAtLogWrite, true, 'the last write is the log rows, made while the lock is held');
  assert.equal(seen.releases, 1);
  assert.equal(p.w.locks.script.holder, null);
  // another run holds the lock for 5 seconds: the log write waits and then goes through
  const q = setup();
  addLeads(q, GOOD);
  q.w.otherHoldsScriptLock(5000);
  const r = push(q);
  assert.equal(r.pushed, 3);
  assert.equal(log(q).length, 3);
  // another run holds it for good: the leads were sent, the log says so nowhere, and the error says the rerun is safe
  const s = setup();
  addLeads(s, GOOD);
  s.w.otherHoldsScriptLock(Infinity);
  assert.throws(() => s.call('pushLeadsToMailchimp'), /Another run is writing to the Mailchimp Log\. Try again in a minute.*adds no second member/);
  assert.equal(s.mc.members.size, 3, 'the three PUTs went out');
  assert.deepEqual(log(s), []);
  s.w.releaseOtherLocks();
  const again = push(s);
  assert.equal(again.pushed, 3, 'with no log they are sent again');
  assert.equal(s.mc.members.size, 3, 'and Mailchimp still has three members');
});

test('CLASS-TABLE: the log grows past the first 1000 rows of a new tab, and every lead is logged once', () => {
  const p = setup();
  const rows = [];
  for (let i = 1; i <= 1010; i++) rows.push(['L' + i, new Date(Date.UTC(2026, 10, 1)), 'Summit Yoga', 'Person ' + i, 'person' + i + '@example.com', '', '', '', '']);
  p.fill('Leads', HEADERS.leads, rows);
  const r = push(p);
  assert.equal(r.pushed, 1010);
  assert.equal(r.left, 0);
  assert.equal(log(p).length, 1010);
  assert.equal(p.rows('Mailchimp Log').length, 1011);
  assert.equal(push(p).alreadyPushed, 1010);
});

test('CLASS-TABLE: a refused lead is named with a default title when the body is not JSON, and the title and detail are cut at 120 and 300 characters', () => {
  const p = setup();
  addLeads(p, [GOOD[0], GOOD[1], GOOD[2]]);
  p.mc.faults.push({ code: 400, body: 'oops, not json' });
  p.mc.faults.push({ code: 400, body: { title: 'T'.repeat(200), detail: 'D'.repeat(400) } });
  p.mc.faults.push({ code: 400, body: { title: 'Only a title' } });
  const r = push(p);
  assert.equal(r.pushed, 0);
  assert.deepEqual(r.refused.map((x) => [x.lead_id, x.title.length, x.detail.length]), [['z-1', 11, 0], ['z-2', 120, 300], ['z-3', 12, 0]]);
  assert.equal(r.refused[0].title, 'Bad request');
  assert.equal(r.refused[0].detail, '');
  assert.equal(r.refused[2].detail, '');
});

test('CLASS-TABLE: a reply with no status is logged with an empty status and counted as not subscribed', () => {
  const p = setup();
  addLeads(p, [GOOD[0]]);
  const route = p.w.http.routes[p.w.http.routes.length - 1];
  route.handler = (req) => ({ code: 200, body: { id: new URL(req.url).pathname.split('/').pop() } });
  const r = push(p);
  assert.equal(r.pushed, 1);
  assert.equal(r.notSubscribed, 1);
  assert.equal(log(p)[0][3], '');
});

test('CLASS-TABLE: the stop text carries the message of any error, cut at 300 characters, and the log key joins the client, the id and the hash', () => {
  const p = setup();
  const stop = (e) => p.call('mailchimpStopped_', e).message;
  const tail = ' The leads pushed so far are logged, so a rerun carries on.';
  assert.equal(stop({ status: 503, message: 'Gave up after 5 attempts: HTTP 503' }), 'The Mailchimp push stopped: Gave up after 5 attempts: HTTP 503' + tail);
  assert.equal(stop('plain text'), 'The Mailchimp push stopped: plain text' + tail);
  assert.equal(stop(null), 'The Mailchimp push stopped: null' + tail);
  assert.equal(stop({ status: 500 }), 'The Mailchimp push stopped: [object Object]' + tail);
  assert.equal(stop({ message: 'x'.repeat(400) }), 'The Mailchimp push stopped: ' + 'x'.repeat(300) + tail);
  assert.match(stop({ status: 401 }), /^Mailchimp did not accept the key\./);
  assert.match(stop({ status: 404 }), /^Mailchimp does not have that audience\./);
  assert.equal(p.call('mailchimpLogKey_', 'Summit Yoga', 7, 'abc123'), 'Summit Yoga|7|abc123');
  assert.equal(p.call('mailchimpLogKey_', 'C', 'z-1', 'h'), 'C|z-1|h');
});

test('CLASS-TABLE: the data center is found even in a key whose first dash is at position 1, and the toast names five leads in full and counts from the sixth', () => {
  const p = setup();
  assert.equal(p.call('mailchimpDataCenter_', 'a-us21'), 'us21');
  assert.equal(p.call('mailchimpDataCenter_', 'ab-us21'), 'us21');
  assert.equal(p.call('namesUpToFive_', ['a', 'b', 'c', 'd', 'e']), 'a, b, c, d, e');
  assert.equal(p.call('namesUpToFive_', ['a', 'b', 'c', 'd', 'e', 'f']), 'a, b, c, d, e and 1 more');
  assert.equal(p.call('namesUpToFive_', ['a', 'b', 'c', 'd']), 'a, b, c, d');
  assert.equal(p.call('namesUpToFive_', []), '');
  const refused = [{ lead_id: 'z-1', client: 'C', title: 'Invalid Resource', detail: '' }, { lead_id: 'z-2', client: 'D', title: 'Other', detail: 'why' }];
  assert.equal(p.call('mailchimpMessage_', { pushed: 0, alreadyPushed: 0, notSubscribed: 0, skipped: [], left: 0, refused }),
    '0 pushed, 0 already pushed. 2 refused by Mailchimp: z-1 of C (Invalid Resource), z-2 of D (Other: why).');
});
