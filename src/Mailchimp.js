/**
 * Pushes the Leads tab to a Mailchimp audience through the Mailchimp Marketing API v3, written from
 * Mailchimp's public documentation ("Add or update list member"). The call is one PUT per lead to
 * https://<dc>.api.mailchimp.com/3.0/lists/{audience id}/members/{subscriber hash}, where the subscriber
 * hash is the MD5 of the lowercased email, so sending the same lead again updates the member and never
 * adds a second one. The key and the audience id are script properties, never code and never a cell.
 * The test fake serves a stand-in for the Mailchimp address shape. This code has not run against a live
 * Mailchimp account: see docs/mailchimp.md.
 */

/**
 * The data center of a Mailchimp key: the text after the last dash (us21 in 0123...-us21).
 * @param {string} key
 * @return {?string} null when the key does not end with a dash and a data center such as us21
 */
function mailchimpDataCenter_(key) {
  const at = key.lastIndexOf('-');
  if (at < 1) return null;
  const dc = key.slice(at + 1);
  return /^[a-z]+[0-9]+$/.test(dc) ? dc : null;
}

/**
 * The subscriber hash Mailchimp uses as a member's id: the MD5 of the lowercased email, as 32 hex digits.
 * Apps Script gives the digest as signed bytes, so each byte is masked to 0..255 before it is written in hex.
 * @param {string} email
 * @return {string}
 */
function mailchimpMemberHash_(email) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, String(email).trim().toLowerCase(), Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ((b & 0xff) + 0x100).toString(16).slice(1); }).join('');
}

/**
 * The PUT body for one lead: the address, "subscribed" for a member that is new (an existing member keeps
 * the status it has), the name split into FNAME and LNAME when there is one, and the client and the source
 * as tags.
 * @param {{client: string, name: string, email: string, source: string}} lead
 * @return {{email_address: string, status_if_new: string, tags: string[], merge_fields: (Object|undefined)}}
 */
function mailchimpBody_(lead) {
  const body = { email_address: lead.email.trim(), status_if_new: 'subscribed', tags: [] };
  [lead.client, lead.source].forEach(function (t) {
    const v = String(t).trim().slice(0, SD.MAILCHIMP_TAG_MAX);
    if (v && body.tags.indexOf(v) === -1) body.tags.push(v);
  });
  const parts = String(lead.name).trim().split(/\s+/).filter(Boolean);
  if (parts.length) {
    body.merge_fields = { FNAME: parts[0] };
    if (parts.length > 1) body.merge_fields.LNAME = parts.slice(1).join(' ');
  }
  return body;
}

/**
 * The error to throw when Mailchimp answers something that is about the whole run and not about one lead.
 * The text never holds the key: the key travels only in the Authorization header.
 * @param {*} err an error from httpJson_
 * @return {Error}
 */
function mailchimpStopped_(err) {
  const status = err && err.status;
  if (status === 401) return new Error('Mailchimp did not accept the key. Check the MAILCHIMP_API_KEY script property, including the data center at its end.');
  if (status === 404) return new Error('Mailchimp does not have that audience. Check the MAILCHIMP_AUDIENCE_ID script property.');
  return new Error('The Mailchimp push stopped: ' + String(err && err.message ? err.message : err).slice(0, 300) + ' The leads pushed so far are logged, so a rerun carries on.');
}

/**
 * Pushes every lead in the Leads tab that has a valid email to the Mailchimp audience, one PUT each.
 * A lead that Mailchimp refuses with a 400 (a fake looking address, a member that was deleted for good,
 * a compliance state) is named with Mailchimp's title and detail and skipped, and the rest still go.
 * Each lead that Mailchimp took is logged in the Mailchimp Log tab, so a rerun does not ask again; and the
 * PUT is keyed by the email hash, so a rerun after a lost log still adds no second member. A wrong key or
 * a missing audience stops the run, because every lead would fail the same way.
 * @return {{considered: number, pushed: number, alreadyPushed: number, notSubscribed: number,
 *   skipped: Array<{lead_id: string, client: string, reason: string}>,
 *   refused: Array<{lead_id: string, client: string, title: string, detail: string}>, left: number}}
 *   notSubscribed counts pushed leads whose member is not subscribed or pending in Mailchimp (for example
 *   unsubscribed), which the PUT leaves as they are; left counts the leads the time budget did not reach
 */
function pushLeadsToMailchimp() {
  const props = PropertiesService.getScriptProperties();
  const key = String(props.getProperty(SD.PROPS.MAILCHIMP_API_KEY) || '').trim();
  const audience = String(props.getProperty(SD.PROPS.MAILCHIMP_AUDIENCE_ID) || '').trim();
  if (!key) throw new Error('Set the MAILCHIMP_API_KEY script property first.');
  const dc = mailchimpDataCenter_(key);
  if (!dc) throw new Error('The MAILCHIMP_API_KEY value does not end with a data center (a dash and something like us21). Copy the whole key from Mailchimp.');
  if (!audience) throw new Error('Set the MAILCHIMP_AUDIENCE_ID script property first.');
  if (!/^[A-Za-z0-9]+$/.test(audience)) throw new Error('MAILCHIMP_AUDIENCE_ID should be letters and digits only. Copy the audience id from the audience settings in Mailchimp.');

  const started = Date.now();
  const ss = spreadsheet_();
  const leads = readRows_(getOrCreateSheet_(ss, SD.SHEETS.LEADS, SD.HEADERS.LEADS), SD.HEADERS.LEADS.length);
  const log = getOrCreateSheet_(ss, SD.SHEETS.MAILCHIMP_LOG, SD.HEADERS.MAILCHIMP_LOG);
  const done = {};
  readRows_(log, SD.HEADERS.MAILCHIMP_LOG.length).forEach(function (r) {
    done[mailchimpLogKey_(r[0], r[1], r[2])] = true;
  });

  const result = { considered: leads.length, pushed: 0, alreadyPushed: 0, notSubscribed: 0, skipped: [], refused: [], left: 0 };
  const todo = [];
  leads.forEach(function (r) {
    const lead = { lead_id: String(r[0]), client: String(r[2]), name: String(r[3]), email: String(r[4]).trim(), source: String(r[6]) };
    if (!lead.email || !isEmail_(lead.email)) {
      result.skipped.push({ lead_id: lead.lead_id, client: lead.client, reason: lead.email ? 'not an email address' : 'no email' });
      return;
    }
    lead.hash = mailchimpMemberHash_(lead.email);
    if (done[mailchimpLogKey_(lead.client, lead.lead_id, lead.hash)]) {
      result.alreadyPushed++;
      return;
    }
    todo.push(lead);
  });

  const auth = 'Basic ' + Utilities.base64Encode('sheetdesk:' + key);
  const fresh = [];
  try {
    for (let i = 0; i < todo.length; i++) {
      const lead = todo[i];
      if (Date.now() - started > SD.BUDGET_MS) {
        result.left = todo.length - i;
        break;
      }
      let reply;
      try {
        reply = httpJson_('https://' + dc + '.api.mailchimp.com/3.0/lists/' + audience + '/members/' + lead.hash, {
          method: 'put',
          headers: { Authorization: auth },
          payload: JSON.stringify(mailchimpBody_(lead)),
          deadlineMs: started + SD.BUDGET_MS,
          validate: function (json) { return json && json.id === lead.hash ? null : 'the member in the reply is not the one that was sent'; }
        });
      } catch (err) {
        if (err && err.status === 400) {
          const b = err.body && typeof err.body === 'object' ? err.body : {};
          result.refused.push({ lead_id: lead.lead_id, client: lead.client, title: String(b.title || 'Bad request').slice(0, 120), detail: String(b.detail || '').slice(0, 300) });
          continue;
        }
        throw mailchimpStopped_(err);
      }
      const status = String(reply.json.status || '');
      result.pushed++;
      if (status !== 'subscribed' && status !== 'pending') result.notSubscribed++;
      fresh.push([sheetText_(lead.client), sheetText_(lead.lead_id), sheetText_(lead.hash), status, new Date()]);
    }
  } finally {
    appendMailchimpLog_(log, fresh);
  }
  return result;
}

/**
 * The key of a Mailchimp Log row: the client, the lead id and the email hash. A lead whose email was
 * changed in the Leads tab has a new hash and is pushed again.
 * @param {*} client
 * @param {*} leadId
 * @param {*} hash
 * @return {string}
 */
function mailchimpLogKey_(client, leadId, hash) {
  return String(client) + '|' + String(leadId) + '|' + String(hash);
}

/**
 * Appends the rows of the leads Mailchimp took, in one block, under the script lock.
 * @param {GoogleAppsScript.Spreadsheet.Sheet} log
 * @param {Array<Array<*>>} rows
 */
function appendMailchimpLog_(log, rows) {
  if (!rows.length) return;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new Error('Another run is writing to the Mailchimp Log. Try again in a minute: the leads pushed now are sent again, which adds no second member.');
  try {
    const start = log.getLastRow() + 1;
    ensureGrid_(log, start + rows.length - 1, SD.HEADERS.MAILCHIMP_LOG.length);
    log.getRange(start, 1, rows.length, SD.HEADERS.MAILCHIMP_LOG.length).setValues(rows);
  } finally {
    releaseLock_(lock);
  }
}
