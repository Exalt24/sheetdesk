'use strict';
/**
 * Runs pushLeadsToMailchimp() against a real Mailchimp account and reads the audience back.
 * The Sheet and the other Google services are the local fake; UrlFetchApp sends real HTTPS.
 *
 *   MAILCHIMP_API_KEY=... MAILCHIMP_AUDIENCE_ID=... LIVE_EMAIL=you@yourdomain node scripts/mailchimp-live.js
 *
 * It adds test members named <you>+sheetdesk1..3@<yourdomain> to that audience.
 */
const { spawnSync } = require('node:child_process');
const { loadProject, HEADERS } = require('../test/helpers/load');

const { MAILCHIMP_API_KEY: key, MAILCHIMP_AUDIENCE_ID: audience, LIVE_EMAIL: inbox } = process.env;
if (!key || !audience || !inbox || !inbox.includes('@')) {
  console.error('Set MAILCHIMP_API_KEY, MAILCHIMP_AUDIENCE_ID and LIVE_EMAIL.');
  process.exit(2);
}
const host = `https://${key.slice(key.lastIndexOf('-') + 1)}.api.mailchimp.com/3.0`;

// Apps Script's fetch is synchronous, so each request runs in a child process. The key goes over stdin.
const CHILD = `let s='';process.stdin.on('data',d=>s+=d).on('end',async()=>{const r=JSON.parse(s);
const res=await fetch(r.url,{method:r.method,headers:r.headers,body:r.body});
process.stdout.write(JSON.stringify({code:res.status,type:res.headers.get('content-type'),body:await res.text()}));});`;
function send(url, method, headers, body) {
  const out = spawnSync(process.execPath, ['-e', CHILD], {
    input: JSON.stringify({ url, method: method.toUpperCase(), headers, body }), encoding: 'utf8', timeout: 60000
  });
  if (out.status !== 0) throw new Error('request failed: ' + out.stderr.split('\n')[0]);
  return JSON.parse(out.stdout);
}

const [user, domain] = inbox.split('@');
const at = (n) => `${user}+sheetdesk${n}@${domain}`;
const lead = (id, client, name, email, source) => [id, '2026-12-24', client, name, email, '', source, '', ''];
const leads = [
  lead('L-1', 'Summit Yoga', 'Ana Archer', at(1), 'facebook'),
  lead('L-2', 'Summit Yoga', 'Ben', at(2), 'google'),
  lead('L-3', 'Copperline Plumbing', 'Cara de la Cruz', at(3), 'facebook'),
  lead('L-4', 'Copperline Plumbing', 'Ana Archer', at(1).toUpperCase(), 'google'),
  lead('L-5', 'Summit Yoga', 'Fake Address', 'ana.archer@example.com', 'facebook'),
  lead('L-6', 'Summit Yoga', 'No Email', '', 'facebook')
];

const p = loadProject();
p.w.route((url) => url.startsWith(host + '/'), (req) => {
  const res = send(req.url, req.method, Object.assign({ 'Content-Type': 'application/json' }, req.headers), req.payload);
  console.log(`  ${req.method.toUpperCase()} .../members/${req.url.split('/').pop().slice(0, 8)} -> ${res.code}`);
  return { code: res.code, body: res.body, headers: { 'Content-Type': res.type } };
});
p.fill('Leads', HEADERS.leads, leads);
p.setProp('MAILCHIMP_API_KEY', key);
p.setProp('MAILCHIMP_AUDIENCE_ID', audience);

const shown = (r) => JSON.stringify(p.plain(r)).split(user).join('<inbox>');

function readBack(label) {
  const res = send(`${host}/lists/${audience}/members?count=100&fields=members.email_address,members.status,members.merge_fields.FNAME,members.merge_fields.LNAME,members.tags.name,total_items`,
    'get', { Authorization: 'Basic ' + Buffer.from('sheetdesk:' + key).toString('base64') });
  if (res.code !== 200) throw new Error('member list: HTTP ' + res.code);
  const list = JSON.parse(res.body);
  console.log(`members after ${label}: ${list.total_items}`);
  for (const m of list.members.filter((x) => x.email_address.includes('+sheetdesk'))) {
    console.log(`  ${m.email_address.split(user).join('<inbox>')}  ${m.status}  ${m.merge_fields.FNAME} ${m.merge_fields.LNAME}  [${m.tags.map((t) => t.name).sort().join(', ')}]`);
  }
}

console.log('run 1');
console.log('  result', shown(p.call('pushLeadsToMailchimp')));
readBack('run 1');
console.log('run 2');
console.log('  result', shown(p.call('pushLeadsToMailchimp')));
readBack('run 2');
console.log('run 3, after deleting the Mailchimp Log tab so every lead is sent again');
p.w.run(() => p.sheet('Mailchimp Log').clearContents());
console.log('  result', shown(p.call('pushLeadsToMailchimp')));
readBack('run 3');
