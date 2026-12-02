'use strict';
// LIFESPAN: permanent
/**
 * A small mutation harness. Each mutant removes or flips one guard in src/.
 * The suite must fail for every one. A mutant the tests miss is a guard
 * nobody checks.
 *
 *   node scripts/mutation.js              run every mutant, 4 at a time
 *   node scripts/mutation.js secret       run the mutants whose id contains "secret"
 *   node scripts/mutation.js --ast        run only the mutants derived from the syntax tree
 *   node scripts/mutation.js --from=N     skip the first N mutants of the list, to resume a stopped run
 *   node scripts/mutation.js --limit=M    run at most M mutants (with --from, the M after the first N), so a long list can be
 *                                         run in pieces that each finish inside a tool call; --list prints the ids and runs nothing
 *   node scripts/mutation.js --file=Reporting.js,Menu.js   only the mutants of those source files (typed and syntax tree)
 *   node scripts/mutation.js --within=buildReport_,runMonthClose   only the syntax tree mutants of those functions
 *   node scripts/mutation.js --ids=survivors.txt   only the mutants whose ids are listed in that file, one per line, to rerun the survivors
 *
 * The mutants in M are typed as old text and new text and run against the
 * whole suite. The mutants of scripts/mutation-ast.js are derived from the
 * syntax tree of the corpus round fixes, and run only against the corpus
 * replay and the tests named CLASS-TABLE, so a fix is judged by the class
 * test and not by a test written for one mutant.
 *
 * How it works: the mutant is written to a temp JSON file and its path is
 * passed in SHEETDESK_MUTANT. test/helpers/load.js applies it to the source
 * text when it loads the Apps Script files, and refuses to start when the
 * text to change is not found exactly once (a mutant that changed nothing
 * would pass for the wrong reason). This script also compiles the changed
 * file first, so a mutant that is only a syntax error is reported as invalid.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { astMutants } = require('./mutation-ast');

const ROOT = path.join(__dirname, '..');
const TIMEOUT_MS = 120000;
const PARALLEL = 4;

/** [id, file, text to find (exactly once), replacement, what it breaks] */
const M = [
  // ---- guards added after the second review (ad sync duplicates, bulk trigger re-arm, emailed time, month close dialog)
  ["sync-counts-duplicates", "AdPlatform.js", "      duplicates++;\n", "", "two ad records for one client, channel and day replace each other with no count in the sync result"],
  ['bulk-lock-rearms-trigger', 'BulkProcess.js', "    if (loadCursor_()) replaceContinuationTrigger_(SD.CONTINUE_AFTER_MS);\n", '', 'a continuation that finds the lock held leaves the running job with no trigger to resume it'],
  ['emailed-time-follows-figures', 'Reporting.js', "  let emailedAt = prior && String(prior[4]) === figures ? prior[5] : '';\n", "  let emailedAt = prior ? prior[5] : '';\n", 'changed figures keep the old emailed time, so a preview or a failed send marks them as already sent'],
  ['dialog-counts-failed-email', 'Menu.js', "    emailFailed: r.results.filter(function (x) { return /^failed/.test(String(x.email)); }).length\n", "    emailFailed: 0\n", 'the month close dialog reads a refused email as done'],
  // ---- Mailchimp push
  ["mc-lowercase", "Mailchimp.js", "String(email).trim().toLowerCase(), Utilities.Charset.UTF_8", "String(email).trim(), Utilities.Charset.UTF_8", "the hash is taken from the email as typed, so Ana@Example.com and ana@example.com are two members"],
  ["mc-hash-mask", "Mailchimp.js", "((b & 0xff) + 0x100).toString(16).slice(1)", "(b + 0x100).toString(16).slice(1)", "a signed byte below zero is written wrong in the hash"],
  ["mc-dc-last-dash", "Mailchimp.js", "  const at = key.lastIndexOf('-');", "  const at = key.indexOf('-');", "the data center is read after the first dash and not the last"],
  ["mc-dc-shape", "Mailchimp.js", "  return /^[a-z]+[0-9]+$/.test(dc) ? dc : null;", "  return dc || null;", "a key that does not end with a data center is sent to a made up host"],
  ["mc-status-if-new", "Mailchimp.js", "status_if_new: 'subscribed'", "status_if_new: 'pending'", "new members are not subscribed"],
  ["mc-tag-cut", "Mailchimp.js", "String(t).trim().slice(0, SD.MAILCHIMP_TAG_MAX)", "String(t).trim()", "a tag longer than Mailchimp allows is sent whole"],
  ["mc-tag-unique", "Mailchimp.js", " && body.tags.indexOf(v) === -1) body.tags.push(v);", ") body.tags.push(v);", "a client that is also the source is sent as the same tag twice"],
  ["mc-merge-lname", "Mailchimp.js", "    if (parts.length > 1) body.merge_fields.LNAME = parts.slice(1).join(' ');\n", "", "the last name is never sent"],
  ["mc-merge-optional", "Mailchimp.js", "  if (parts.length) {\n    body.merge_fields", "  if (true) {\n    body.merge_fields", "a lead with no name sends an empty first name"],
  ["mc-key-check", "Mailchimp.js", "  if (!key) throw new Error('Set the MAILCHIMP_API_KEY script property first.');\n", "", "the push runs with no key"],
  ["mc-dc-check", "Mailchimp.js", "  if (!dc) throw new Error('The MAILCHIMP_API_KEY value does not end with a data center (a dash and something like us21). Copy the whole key from Mailchimp.');\n", "", "the push goes to a host made from a key with no data center"],
  ["mc-audience-check", "Mailchimp.js", "  if (!audience) throw new Error('Set the MAILCHIMP_AUDIENCE_ID script property first.');\n", "", "the push runs with no audience id"],
  ["mc-audience-shape", "Mailchimp.js", "  if (!/^[A-Za-z0-9]+$/.test(audience)) throw new Error('MAILCHIMP_AUDIENCE_ID should be letters and digits only. Copy the audience id from the audience settings in Mailchimp.');\n", "", "an audience id with a slash or dots is put into the address"],
  ["mc-skip-no-email", "Mailchimp.js", "    if (!lead.email || !isEmail_(lead.email)) {", "    if (false) {", "a lead with no valid email is sent to Mailchimp"],
  ["mc-skip-reason", "Mailchimp.js", "reason: lead.email ? 'not an email address' : 'no email'", "reason: 'no email'", "a value that is not an address is reported as no email"],
  ["mc-already-pushed", "Mailchimp.js", "    if (done[mailchimpLogKey_(lead.client, lead.lead_id, lead.hash)]) {\n      result.alreadyPushed++;\n      return;\n    }\n", "", "a rerun asks Mailchimp about every lead again"],
  ["mc-log-key-hash", "Mailchimp.js", "  return String(client) + '|' + String(leadId) + '|' + String(hash);", "  return String(client) + '|' + String(leadId);", "a lead whose email was changed is not pushed again"],
  ["mc-log-key-client", "Mailchimp.js", "  return String(client) + '|' + String(leadId) + '|' + String(hash);", "  return String(leadId) + '|' + String(hash);", "a lead id used by two clients is logged as one"],
  ["mc-method-put", "Mailchimp.js", "          method: 'put',", "          method: 'post',", "the lead is POSTed, which Mailchimp refuses for a member that exists"],
  ["mc-basic-auth", "Mailchimp.js", "const auth = 'Basic ' + Utilities.base64Encode('sheetdesk:' + key);", "const auth = 'Bearer ' + key;", "the key is sent as a bearer token, which Mailchimp does not accept"],
  ["mc-validate-reply", "Mailchimp.js", "          validate: function (json) { return json && json.id === lead.hash ? null : 'the member in the reply is not the one that was sent'; }\n", "", "a reply that is not the member counts as pushed"],
  ["mc-refused-continue", "Mailchimp.js", "        if (err && err.status === 400) {", "        if (false) {", "one refused lead stops the run"],
  ["mc-refused-title", "Mailchimp.js", "title: String(b.title || 'Bad request').slice(0, 120)", "title: 'Bad request'", "a refused lead is not named with the title Mailchimp gave"],
  ["mc-stopped-401", "Mailchimp.js", "  if (status === 401) return new Error('Mailchimp did not accept the key.", "  if (false) return new Error('Mailchimp did not accept the key.", "a wrong key is reported as a generic stop"],
  ["mc-stopped-throw", "Mailchimp.js", "        throw mailchimpStopped_(err);\n", "        continue;\n", "a wrong key or a missing audience is skipped lead by lead"],
  ["mc-not-subscribed", "Mailchimp.js", "      if (status !== 'subscribed' && status !== 'pending') result.notSubscribed++;\n", "", "an unsubscribed member is counted as pushed with nothing said"],
  ["mc-budget", "Mailchimp.js", "      if (Date.now() - started > SD.BUDGET_MS) {\n        result.left = todo.length - i;\n        break;\n      }\n", "", "the push has no time budget"],
  ["mc-log-in-finally", "Mailchimp.js", "  } finally {\n    appendMailchimpLog_(log, fresh);\n  }\n  return result;", "  } finally {\n  }\n  appendMailchimpLog_(log, fresh);\n  return result;", "the leads pushed before a stop are not logged"],
  ["mc-log-lock", "Mailchimp.js", "  if (!lock.tryLock(30000)) throw new Error('Another run is writing to the Mailchimp Log.", "  if (false) throw new Error('Another run is writing to the Mailchimp Log.", "the log is written without the lock"],
  ["mc-log-text", "Mailchimp.js", "fresh.push([sheetText_(lead.client), sheetText_(lead.lead_id), sheetText_(lead.hash), status, new Date()]);", "fresh.push([lead.client, lead.lead_id, lead.hash, status, new Date()]);", "a lead id such as 007 is logged as the number 7 and pushed again on every run"],
  ["mc-http-error-body", "HttpClient.js", "        refused.body = errorBodyOf_(res);\n", "", "a refused lead cannot be named with the title and detail Mailchimp gave"],
  ["mc-menu-item", "Menu.js", "      .addItem('Push leads to Mailchimp', 'menuPushLeadsToMailchimp'))", "      )", "the menu has no way to push the leads"],
  ["mc-menu-toast", "Menu.js", "  SpreadsheetApp.getActiveSpreadsheet().toast(mailchimpMessage_(r), 'Mailchimp');", "  SpreadsheetApp.getActiveSpreadsheet().toast('Done', 'Mailchimp');", "the menu item does not say what went and what was refused"],
  // ---- webhook
  ['setup-pins-time-zone', 'Menu.js', "  if (ss.getSpreadsheetTimeZone() !== zone) ss.setSpreadsheetTimeZone(zone);\n", '', 'Set up leaves the Sheet time zone as it was, so dates can be read a day early'],
  ['secret-check', 'Webhook.js', "  if (!safeEquals_(typeof given === 'string' ? given : '', expected)) return webhookError_('unauthorized');\n", '', 'the shared secret is not checked on POST'],
  ['secret-fail-closed', 'Webhook.js', "  if (!expected) return webhookError_('not_configured');\n  const given", '  const given', 'POST works when no secret is configured'],
  ['secret-get-check', 'Webhook.js', "  if (!safeEquals_(typeof p.secret === 'string' ? p.secret : '', expected)) return webhookError_('unauthorized');\n", '', 'the dashboard and status views need no secret'],
  ['safe-equals-true', 'Util.js', '  return diff === 0;', '  return true;', 'the secret comparison accepts anything'],
  ['idempotency', 'Webhook.js', "      if (String(known[i][0]) === lead.lead_id && String(known[i][2]) === lead.client) {\n        return jsonOut_({ ok: true, duplicate: true, lead_id: lead.lead_id });\n      }\n", '', 'a repeated lead_id adds a second row'],
  ['idempotency-client', 'Webhook.js', ' && String(known[i][2]) === lead.client) {', ') {', 'a lead_id used by one client drops the lead of another client as a duplicate'],
  ['idempotency-read-width', 'Webhook.js', '    const known = readRows_(sheet, 3);', '    const known = readRows_(sheet, 1);', 'the client column is not read, so a repeat for the same client is stored again'],
  ['idempotency-lock', 'Webhook.js', "  if (!lock.tryLock(10000)) return webhookError_('busy', { retry: true });\n", '', 'the webhook takes no lock'],
  ['unknown-field', 'Webhook.js', "  if (unknown.length) return { lead: null, error: 'unknown_field', detail: { fields: unknown.slice(0, 10) } };\n", '', 'unknown fields are accepted'],
  ['bad-json-shape', 'Webhook.js', "typeof parsed === 'object' && !Array.isArray(parsed)", "typeof parsed === 'object'", 'a JSON array passes as a lead'],
  ['body-size', 'Webhook.js', "  if (e.postData.contents.length > WEBHOOK_MAX_BODY) return { fields: null, error: 'too_large' };\n", '', 'there is no body size limit'],
  ['value-types', 'Webhook.js', "      return { lead: null, error: 'invalid_field', detail: { field: k } };", '      clean[k] = String(v);', 'objects and arrays are stored as text'],
  ['lead-id-shape', 'Webhook.js', "  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(clean.lead_id)) return { lead: null, error: 'invalid_field', detail: { field: 'lead_id' } };\n", '', 'lead_id can hold any characters'],
  ['email-shape', 'Webhook.js', "  if (clean.email && !isEmail_(clean.email)) warnings.push({ field: 'email', issue: 'not_an_email' });\n", '', 'an email that is not an address is stored with no warning'],
  ['warnings-reply', 'Webhook.js', '    if (checked.warnings.length) reply.warnings = checked.warnings;\n', '', 'the reply does not list the odd fields'],
  ['unknown-client', 'Webhook.js', "  if (!canonical) return { lead: null, error: 'unknown_client' };\n", '', 'a lead for a client that does not exist is stored'],
  ['field-limits', 'Webhook.js', '    if (clean[k].length <= WEBHOOK_LIMITS[k]) continue;', '    continue;', 'no limit is checked: a client over 120 characters is looked up and a long text is not reported'],
  ['blank-count-zero', 'Campaigns.js', '  const clicks = isBlankCell_(row[4]) ? 0 : parseCount_(row[4]);', '  const clicks = parseCount_(row[4]);', 'a blank clicks cell rejects the row and its spend'],
  ['fractional-conversions', 'Campaigns.js', '  const conversionsNumber = isBlankCell_(row[5]) ? 0 : parseNumber_(row[5]);', '  const conversionsNumber = isBlankCell_(row[5]) ? 0 : parseCount_(row[5]);', 'a fractional conversions value rejects the row and its spend'],
  ['bulk-rate-tiny-batch', 'BulkProcess.js', '        if (n >= BULK_MIN_RATE_ROWS) cursor.readMsPerRow', '        cursor.readMsPerRow', 'a last batch of one row makes the rollup look too slow'],
  ['formula-guard', 'Util.js', '  return risky ? "\'" + s : s;', '  return s;', 'text from outside is written as typed, so =IMPORTXML runs'],
  ['text-numbers-guard', 'Util.js', '(,\\d{3})+(\\.\\d+)?|\\d+(\\.\\d+)?|\\.\\d+)', '(,\\d{3})+(\\.\\d+)?|\\.\\d+)', 'lead ids like 007 turn into numbers'],
  ['text-thousands', 'Util.js', '(\\d{1,3}(,\\d{3})+(\\.\\d+)?|\\d+(\\.\\d+)?|\\.\\d+)', '(\\d+(\\.\\d+)?|\\.\\d+)', 'the text 1,000 turns into a number'],
  ['text-leading-dot', 'Util.js', '|\\d+(\\.\\d+)?|\\.\\d+)(', '|\\d+(\\.\\d+)?)(', 'the text .5 turns into a number'],
  ['text-scientific', 'Util.js', '|\\.\\d+)([eE][-+]?\\d+)?%?$/', '|\\.\\d+)%?$/', 'the text 1e5 turns into a number'],
  ['text-percent', 'Util.js', '([eE][-+]?\\d+)?%?$/.test(s)', '([eE][-+]?\\d+)?$/.test(s)', 'the text 50% turns into a number'],
  ['text-currency', 'Util.js', '    /^[$\\u20ac\\u00a3\\u00a5\\u20b1]\\s*\\d[\\d,]*(\\.\\d+)?$/.test(s) ||\n', '', 'the text $5 turns into a number'],
  ['text-time', 'Util.js', '    /^\\d{1,2}:\\d{2}(:\\d{2})?(\\s?[AaPp][Mm])?$/.test(s) ||\n', '', 'the text 10:30 turns into a time'],
  ['text-iso-date', 'Util.js', '    /^\\d{4}-\\d{2}-\\d{2}/.test(s) ||\n', '', 'the text 2026-10-03 turns into a date'],
  ['text-year-month', 'Util.js', '    /^\\d{4}-(0[1-9]|1[0-2])$/.test(s) ||\n', '', 'the text 2026-10 turns into a date'],
  ['text-slash-date', 'Util.js', '    /^\\d{1,4}\\/\\d{1,2}(\\/\\d{1,4})?$/.test(s) ||\n', '', 'the text 3/4 turns into a date'],
  ['text-dash-date', 'Util.js', '    /^\\d{1,2}-\\d{1,2}(-\\d{2,4})?$/.test(s) ||\n', '', 'the text 3-4 turns into a date in some locales'],
  ['text-month-first', 'Util.js', "    new RegExp('^' + SHEET_MONTH_WORD_ + '\\\\s+\\\\d{1,4}(,?\\\\s+\\\\d{4})?$', 'i').test(s) ||\n", '', 'the text Oct 5 turns into a date'],
  ['text-day-first', 'Util.js', "    new RegExp('^\\\\d{1,2}\\\\s+' + SHEET_MONTH_WORD_ + '(,?\\\\s+\\\\d{4})?$', 'i').test(s) ||\n", '', 'the text 5 Oct turns into a date'],
  ['text-boolean', 'Util.js', '    /^(true|false)$/i.test(s);', '    false;', 'the text true turns into a boolean'],
  ['release-flush', 'Util.js', '  try {\n    SpreadsheetApp.flush();\n  } finally {\n    lock.releaseLock();\n  }', '  lock.releaseLock();', 'the lock is released before the writes are flushed'],
  ['release-finally', 'Util.js', '  try {\n    SpreadsheetApp.flush();\n  } finally {\n    lock.releaseLock();\n  }', '  SpreadsheetApp.flush();\n  lock.releaseLock();', 'a failing flush leaves the lock held'],
  ['client-cache-fill', 'Clients.js', '  cache.put(SD.CACHE_CLIENTS_KEY, JSON.stringify(names), SD.CACHE_CLIENTS_SECONDS);\n', '', 'the client list is never cached'],
  ['client-cache-clear', 'Forms.js', '    invalidateClientCache_();\n', '', 'a new client is unknown to the webhook for 5 minutes'],
  ['dashboard-escape', 'Dashboard.html', '<td><?= c.client ?></td>', '<td><?!= c.client ?></td>', 'client names are put into the dashboard unescaped'],
  // ---- forms
  ['form-lock', 'Forms.js', '  lock.waitLock(30000);\n', '', 'two form deliveries can write at once'],
  ['form-response-id', 'Forms.js', "      if (String(rows[i][7]) === responseId) return { status: 'duplicate', client: String(rows[i][0]), emailed: false };\n", '', 'a repeated response adds a second client'],
  ['form-needs-review', 'Forms.js', "    status = parsed.ok && !taken ? 'active' : 'needs_review';", "    status = 'active';", 'bad or duplicate intake is marked active'],
  ['form-email-check', 'Forms.js', "  if (!isEmail_(email)) problems.push('contact email');\n", '', 'a bad contact email is accepted'],
  ['form-one-trigger', 'Forms.js', "    if (t.getHandlerFunction() === 'onIntakeSubmit') ScriptApp.deleteTrigger(t);\n", '', 'installing again adds another trigger'],
  ['form-link-log', 'Forms.js', "  Logger.log('Intake form link: ' + form.getPublishedUrl());\n", '', 'the form link is not shown anywhere'],
  ['form-reuse', 'Forms.js', '      return FormApp.openById(id);', '      FormApp.openById(id);', 'installing again creates another form'],
  // ---- reporting
  ['pdf-replace', 'Reporting.js', '    replaced = trashOthersNamed_(folder, pdfName, pdf.getId());', '    replaced = 0;', 'a rerun leaves two PDFs with the same name'],
  ['pdf-save', 'Reporting.js', '    doc.saveAndClose();\n    pdf = ', '    pdf = ', 'the PDF is made before the Doc is saved'],
  ['pdf-table', 'Reporting.js', '  body.insertTable(index, cells);\n', '', 'the table is left out of the report'],
  ['pdf-working-copy', 'Reporting.js', '    copy.setTrashed(true);\n  }', '  }', 'the working copy stays in Drive'],
  ['dollar-guard', 'Reporting.js', "    if (text.indexOf('$') !== -1) {", '    if (false) {', 'a dollar sign in a value reaches replaceText'],
  ['email-once', 'Reporting.js', "  } else if (alreadySent && !opts.force) {\n    email = 'already_sent';\n", "  } else if (false) {\n    email = 'already_sent';\n", 'a rerun emails the client again'],
  ['email-on-change', 'Reporting.js', "  const alreadySent = prior && String(prior[4]) === figures && prior[5] !== '';", "  const alreadySent = prior && prior[5] !== '';", 'changed figures are not emailed'],
  ['report-month-check', 'Reporting.js', 'function runClientReport(clientName, month, options) {\n  assertMonth_(month);', 'function runClientReport(clientName, month, options) {', 'a bad month reaches the report'],
  ['report-client-check', 'Reporting.js', '  const client = assertClient_(clients, clientName);', "  const client = clients.filter(function (c) { return c.client === clientName; })[0] || { client: clientName, contact_email: '' };", 'an unknown client gets a report'],
  ["close-month-check", "Reporting.js", "function runMonthClose(month, options) {\n  assertMonth_(month);", "function runMonthClose(month, options) {", "a bad month reaches the month close"],
  ['distinct-names', 'Reporting.js', '  if (clash !== undefined) throw new Error(clash);\n', '', 'two clients can overwrite each other PDF'],
  ['summary-tab-names', 'Reporting.js', '.sort().filter(function (n) { return clashes[n] === undefined; });', '.sort();', 'two clients can share a summary tab'],
  ['summary-clear', 'Reporting.js', '    sheet.clearContents();\n    ensureGrid_(sheet, table.length, table[0].length);', '    ensureGrid_(sheet, table.length, table[0].length);', 'old rows stay in a rebuilt summary'],
  ['close-skip-current', 'Reporting.js', '  if (opts.skipIfCurrent && prior && String(prior[4]) === figures && clientMailed && pdfStillExists_(String(prior[3]))) {', '  if (false) {', 'a month close rebuilds every report again'],
  ['close-skip-needs-mail', 'Reporting.js', "prior && (prior[5] !== '' || !client.contact_email || !isEmail_(client.contact_email));", 'prior;', 'a report that was only previewed or failed to send is skipped as current'],
  ['close-skip-no-address', 'Reporting.js', "(prior[5] !== '' || !client.contact_email || !isEmail_(client.contact_email))", "(prior[5] !== '')", 'a client with no address is rebuilt on every month close'],
  ['close-time-budget', 'Reporting.js', '    if (Date.now() - started + slowest * 1.5 > SD.BUDGET_MS) {', '    if (false) {', 'month close has no time budget'],
  ['close-active-only', 'Reporting.js', "  const clients = allClients.filter(function (c) { return c.status === 'active'; });", '  const clients = allClients;', 'paused clients get a report'],
  ['cents', 'Util.js', '  return Math.round(amount * 100);', '  return Math.floor(amount * 100);', 'money sums drift by a cent'],
  // ---- menu and sidebar
  ['sidebar-month-check', 'Menu.js', '  assertMonth_(month);\n  assertMonthEnded_(month);\n  showMonthCloseDialog_(month);', '  assertMonthEnded_(month);\n  showMonthCloseDialog_(month);', 'the dialog opens for any text'],
  ['menu-handler-name', 'Menu.js', ".addItem('Open desk', 'openDesk')", ".addItem('Open desk', 'openDeskNow')", 'a menu item runs a function that does not exist'],
  ["sidebar-call-name", "Sidebar.html", ".sidebarRunReport(client, month,", ".sidebarRunReportNow(client, month,", "the sidebar calls a function that does not exist"],
  ['setup-secret-kept', 'Menu.js', '  if (!props.getProperty(SD.PROPS.WEBHOOK_SECRET)) {', '  if (true) {', 'set up replaces the webhook secret every time'],
  ['sidebar-active-only', 'Menu.js', "    .filter(function (c) { return c.status === 'active'; })", '    .filter(function () { return true; })', 'the picker lists paused clients'],
  ['previous-month-year', 'Menu.js', '  const py = m === 1 ? y - 1 : y;', '  const py = y;', 'last month in January is a month in the future'],
  ['header-check', 'Util.js', "  if (found.join('|') !== headers.join('|')) {", '  if (false) {', 'a renamed column is not noticed'],
  ['month-shape', 'Util.js', "'string' && /^\\d{4}-(0[1-9]|1[0-2])$/", "'string' && /^\\d{4}-\\d{2}$/", 'month 13 is accepted'],
  // ---- campaigns, rates, upsert
  ['row-negative-spend', 'Campaigns.js', '  if (spend === null || spend < 0) return', '  if (spend === null) return', 'negative spend counts'],
  ['row-clicks', 'Campaigns.js', "  if (clicks === null) return { ok: false, reason: 'bad_clicks' };\n", '', 'bad clicks count'],
  ['row-date', 'Campaigns.js', "  if (!isDate_(row[2])) return { ok: false, reason: 'bad_date' };\n", '', 'a row with no date is kept'],
  ['rate-window', 'Campaigns.js', '  return gapDays <= 7 ? entry.map[usedIso] : null;', '  return entry.map[usedIso];', 'a rate from months ago is used'],
  ['rate-search', 'Campaigns.js', '    if (entry.dates[mid] <= iso) {', '    if (entry.dates[mid] < iso) {', 'the rate of the exact day is skipped'],
  ['upsert-runs', 'Campaigns.js', '    while (j + 1 < ids.length && ids[j + 1] === ids[j] + 1) j++;\n', '', 'changed rows are written one call each'],
  ['upsert-unchanged', 'Campaigns.js', '      if (same) unchanged++;', '      if (false) unchanged++;', 'unchanged rows are rewritten'],
  ['upsert-channel-case', 'Campaigns.js', "    return String(client).trim() + '|' + String(channel).trim().toLowerCase() + '|' + iso;", "    return String(client).trim() + '|' + String(channel).trim() + '|' + iso;", 'Search and search are two rows'],
  // ---- http client, ad platform, rates sync
  ['retry-429', 'HttpClient.js', '      if (code !== 429 && code < 500) {', '      if (code < 500) {', '429 is not retried'],
  ['retry-5xx', 'HttpClient.js', '      if (code !== 429 && code < 500) {', '      if (code !== 429 && code < 600) {', '5xx is not retried'],
  ['retry-4xx', 'HttpClient.js', '      if (code !== 429 && code < 500) {', '      if (false) {', 'every error is retried, even 401'],
  ['backoff-exponent', 'HttpClient.js', '  const delay = Math.min(maxMs, baseMs * Math.pow(2, attempt - 1));', '  const delay = Math.min(maxMs, baseMs);', 'the wait does not grow'],
  ['backoff-cap', 'HttpClient.js', '  const delay = Math.min(maxMs, baseMs * Math.pow(2, attempt - 1));', '  const delay = baseMs * Math.pow(2, attempt - 1);', 'the wait has no cap'],
  ['retry-after', 'HttpClient.js', '        ? Math.min(o.maxDelayMs, retryAfter * 1000)', '        ? Math.min(o.maxDelayMs, retryAfter)', 'Retry-After is read as milliseconds'],
  ['retry-sleep', 'HttpClient.js', '    Utilities.sleep(waitMs);\n', '', 'retries do not wait'],
  ['retry-count', 'HttpClient.js', '  for (let attempt = 1; attempt <= o.maxAttempts; attempt++) {', '  for (let attempt = 1; attempt < o.maxAttempts; attempt++) {', 'one attempt too few'],
  ['retry-deadline', 'HttpClient.js', '    if (o.deadlineMs !== null && Date.now() + waitMs > o.deadlineMs) {', '    if (false) {', 'a retry can run past the time budget'],
  ['content-type', 'HttpClient.js', "  if (type.toLowerCase().indexOf('json') === -1) {", '  if (false) {', 'an HTML page with status 200 is parsed as data'],
  ['validate-body', 'HttpClient.js', "    if (problem) throw httpError_('Unexpected response: ' + problem, code, attempt);\n", '', 'the response shape is not checked'],
  ['pagination-token', 'HttpClient.js', '    token = body[shape.nextKey] || null;', '    token = null;', 'only the first page is read'],
  ['pagination-loop', 'HttpClient.js', "      if (seen[token]) throw new Error('Pagination loop: token \"' + token + '\" came back.');\n", '', 'a repeated page token loops'],
  ['pagination-max', 'HttpClient.js', "    if (pages >= maxPages) throw new Error('Pagination did not end after ' + maxPages + ' pages.');\n", '', 'pagination has no page limit'],
  ['ads-dates', 'AdPlatform.js', "  if (!isIsoDate_(fromIso) || !isIsoDate_(toIso)) throw new Error('Dates must look like 2026-10-31.');\n", '', 'the ad sync takes any date text'],
  ['ads-range', 'AdPlatform.js', "  if (days > 92) throw new Error('Ask for at most 92 days at a time.');\n", '', 'the ad sync takes any range'],
  ['ads-key', 'AdPlatform.js', "  if (!key) throw new Error('Set the AD_API_KEY script property first.');\n", '', 'the ad sync runs with no key'],
  ["ads-unknown-account", "AdPlatform.js", "    if (!client) {\n      unknownAccount++;\n      reasons.unknown_account = (reasons.unknown_account || 0) + 1;\n      if (unknownIds.indexOf(it.account_id) === -1) unknownIds.push(it.account_id);\n      return;\n    }\n", "", "costs of an unknown account are written"],
  ["ads-cost-check", "AdPlatform.js", "  if (parseCount_(item.cost_micros) === null) return 'bad_cost_micros';\n", "", "a negative cost is written"],
  ['ads-lock', 'AdPlatform.js', "  if (!lock.tryLock(30000)) throw new Error('Another run is writing to Campaigns. Try again in a minute.');\n", '', 'the ad sync writes without the lock'],
  ['fx-rate-check', 'AdPlatform.js', "      typeof r.rate !== 'number' || !(r.rate > 0)) {", "      typeof r.rate !== 'number') {", 'a zero or negative rate is accepted'],
  ['fx-usd-quote', 'AdPlatform.js', "/^[A-Z]{3}$/.test(c) || c === 'USD'", '/^[A-Z]{3}$/.test(c)', 'USD can be asked for as a quote currency'],
  ['fx-lock', 'AdPlatform.js', "  if (!lock.tryLock(30000)) throw new Error('Another run is writing rates. Try again in a minute.');\n", '', 'the rate sync writes without the lock'],
  // ---- bulk job
  ['bulk-budget-check', 'BulkProcess.js', '        if (didChunk && Date.now() - t0 + cursor.lastChunkMs * 1.25 > SD.BUDGET_MS) break;\n', '', 'the job never stops for the time limit'],
  ['bulk-budget-value', 'Config.js', '  BUDGET_MS: 4.5 * 60 * 1000,', '  BUDGET_MS: 10 * 60 * 1000,', 'the budget is longer than the limit'],
  ['bulk-one-chunk', 'BulkProcess.js', '        if (didChunk && Date.now()', '        if (Date.now()', 'a slow chunk can stall the job'],
  ['bulk-cursor-step', 'BulkProcess.js', '        cursor.next += n;', '        cursor.next += n - 1;', 'the cursor moves one row too little'],
  ['bulk-cursor-save', 'BulkProcess.js', '        saveCursor_(cursor);\n        didChunk = true;', '        didChunk = true;', 'the cursor is saved only at the end of a run'],
  ['bulk-row-position', 'BulkProcess.js', '        clean.getRange(cursor.next, 1, n, SD.HEADERS.CLEAN.length).setValues(out);', '        clean.getRange(cursor.next + 1, 1, n, SD.HEADERS.CLEAN.length).setValues(out);', 'cleaned rows land one row down'],
  ['bulk-trigger-create', 'BulkProcess.js', '  ScriptApp.newTrigger(BULK_CONTINUE_HANDLER).timeBased().after(afterMs).create();\n', '', 'no continuation trigger is created'],
  ['bulk-trigger-cleanup', 'BulkProcess.js', '  old.forEach(function (t) { ScriptApp.deleteTrigger(t); });\n', '', 'old continuation triggers pile up'],
  ['bulk-trigger-final', 'BulkProcess.js', "      deleteContinuationTriggers_();\n      return { status: 'done'", "      return { status: 'done'", 'a trigger is left after the job is done'],
  ['bulk-trigger-idle', 'BulkProcess.js', '    if (!cursor) {\n      deleteContinuationTriggers_();\n', '    if (!cursor) {\n', 'a late trigger stays after the job is gone'],
  ['bulk-lock', 'BulkProcess.js', "  if (!lock.tryLock(5000)) {\n    // The trigger that fired is used up. Re-arm it, or a job that is still running is left with nothing to resume it.\n    if (loadCursor_()) replaceContinuationTrigger_(SD.CONTINUE_AFTER_MS);\n    return { status: 'locked' };\n  }\n", '', 'two runs can work on the job at once'],
  ['bulk-restart-guard', 'BulkProcess.js', "    if (existing && !opts.restart) throw new Error('A bulk job is already running at row ' + existing.next + '. Pass restart to drop it.');\n", '', 'a second start overwrites a running job'],
  ['bulk-rollup-bad-rows', 'BulkProcess.js', "      if (r[7] !== 'ok') continue;\n", '', 'bad rows are added to the rollup'],
  ['bulk-rollup-estimate', 'BulkProcess.js', '      if (Date.now() - t0 + estimate <= SD.BUDGET_MS) {', '      if (true) {', 'the rollup starts without enough time left'],
  ['bulk-rollup-clear', 'BulkProcess.js', '  rollup.clearContents();\n', '', 'an old rollup keeps its extra rows'],
  ['bulk-clean-clear', 'BulkProcess.js', '    clean.clearContents();\n', '', 'an old Clean sheet keeps its extra rows'],
  ['bulk-grid', 'Util.js', '  if (maxRows < rows) sheet.insertRowsAfter(maxRows, rows - maxRows);', '', 'a big write does not grow the sheet first'],
  ['bulk-log-once', 'Util.js', '    if (String(data[i][0]) === row[0] && String(data[i][1]) === String(row[1])) {', '    if (false) {', 'a job that finishes twice logs twice'],
  ['bulk-start-clock', 'BulkProcess.js', '  return runBulkSlice_(t0);', '  return runBulkSlice_();', 'the time budget starts after the clear and the grid growth'],
  // ---- months and dates kept as text
  ['clean-month-text', 'BulkProcess.js', 'sheetText_(p.channel), sheetText_(p.month), p.iso', 'sheetText_(p.channel), p.month, p.iso', 'the month in Clean can turn into a date and the rollup misses it'],
  ['rollup-month-text', 'BulkProcess.js', '[sheetText_(s.client), sheetText_(s.month), s.cents', '[sheetText_(s.client), s.month, s.cents', 'the month in Rollup can turn into a date'],
  ['summary-month-text', 'Reporting.js', "table.push([sheetText_(month), sheetText_(ch)].concat(", 'table.push([month, sheetText_(ch)].concat(', 'the month in a summary tab can turn into a date'],
  ['summary-all-month-text', 'Reporting.js', "table.push([sheetText_(month), 'ALL']", "table.push([month, 'ALL']", 'the month of an ALL line can turn into a date'],
  ['report-log-text', 'Reporting.js', 'for (let i = 0; i < 4; i++) stored[i] = sheetText_(row[i]);', 'for (let i = 0; i < 0; i++) stored[i] = sheetText_(row[i]);', 'the month in the Report Log can turn into a date'],
  ['job-log-text', 'Util.js', '  stored[1] = sheetText_(row[1]);', '  stored[1] = row[1];', 'a month close logs a second row each time it runs'],
  // ---- mail and scopes
  ['forms-uses-gmail', 'Forms.js', '      MailApp.sendEmail(', '      GmailApp.sendEmail(', 'the confirmation needs the full Gmail scope'],
  ['report-uses-gmail', 'Reporting.js', '  MailApp.sendEmail(to, subject, body, mail);', '  GmailApp.sendEmail(to, subject, body, mail);', 'the report email needs the full Gmail scope'],
  // ---- send to me first
  ['preview-branch', 'Reporting.js', '  } else if (opts.preview) {', '  } else if (false) {', 'a preview is sent to the client'],
  ['preview-counts-as-sent', 'Reporting.js', "      return 'preview_sent';", "      emailedAt = now;\n      return 'preview_sent';", 'a preview counts as the email to the client'],
  ['preview-copy', 'Reporting.js', "body, pdf, '');", 'body, pdf, PropertiesService.getScriptProperties().getProperty(SD.PROPS.REPORT_CC));', 'a preview is copied to the REPORT_CC address'],
  ['preview-fallback', 'Reporting.js', "  return cc && isEmail_(cc) ? cc : '';", "  return '';", 'with no address from Google a preview has nowhere to go'],
  ['preview-user', 'Reporting.js', '  if (isEmail_(mine)) return mine;\n', '', 'a preview ignores the person running the script'],
  ["sidebar-preview-default", "Menu.js", "preview: sendToMe !== false", "preview: sendToMe === true", "a missing or odd value emails the client"],
  ['sidebar-box-ticked', 'Sidebar.html', 'id="send-to-me" checked>', 'id="send-to-me">', '"Send to me first" starts unticked'],
  ["sidebar-box-passed", "Sidebar.html", "document.getElementById('send-to-me').checked, told", "false, told", "the box is not passed to the server"],
  ['prop-notes', 'Config.js', "    AD_API_BASE: 'Optional. The base URL", "    AD_API_BASE_X: 'Optional. The base URL", 'a script property has no explanation'],
  // ---- time zones of the menu
  ['month-zone', 'Menu.js', '  const tz = spreadsheet_().getSpreadsheetTimeZone();', '  const tz = Session.getScriptTimeZone();', 'last month is read in the script zone, not the data zone'],
  ['days-ago-zone', 'Menu.js', "spreadsheet_().getSpreadsheetTimeZone(), 'yyyy-MM-dd');", "Session.getScriptTimeZone(), 'yyyy-MM-dd');", 'the pull range is read in the script zone'],
  // ---- web app failures
  ['post-wrapper', 'Webhook.js', "    return webhookFailure_('doPost', err);", '    throw err;', 'an exception in doPost reaches the caller as an HTML error page'],
  ['get-wrapper', 'Webhook.js', "    return webhookFailure_('doGet', err);", '    throw err;', 'an exception in doGet reaches the caller as an HTML error page'],
  ['failure-detail', 'Webhook.js', "  return webhookError_('server_error');", "  return webhookError_('server_error', { detail: String(err && err.message ? err.message : err) });", 'the error reply carries the internal message'],
  ['failure-log', 'Webhook.js', "  Logger.log(where + ' failed: ' + String(err && err.message ? err.message : err).slice(0, 300));\n", '', 'the cause of a failure is not logged'],
  ['failure-log-cut', 'Webhook.js', 'String(err && err.message ? err.message : err).slice(0, 300)', 'String(err && err.message ? err.message : err)', 'a long message is logged whole'],
  // ---- round 4: a figure left out is shown
  ["left-out-summaries", "Reporting.js", "  if (leftOut) result.leftOut = leftOut;\n  const emptied", "  const emptied", "Rebuild summaries does not say how many rows were left out"],
  ['left-out-report', 'Reporting.js', "  if (leftOut) result.leftOut = leftOut;\n  return result;\n}\n\n/**\n * Report for one client", "  return result;\n}\n\n/**\n * Report for one client", 'a report does not say how many rows were left out'],
  ['left-out-dialog-result', 'Menu.js', '  if (r.summaries.leftOut) out.leftOut = r.summaries.leftOut;\n', '', 'the month close dialog result does not carry the rows left out'],
  ['left-out-toast', 'Menu.js', '  if (r.leftOut) more.push(r.leftOut.text);\n', '', 'the Rebuild summaries message does not mention the rows left out'],
  ['left-out-sidebar', 'Sidebar.html', "    if (result.leftOut) text += ' ' + result.leftOut.text;\n", '', 'the sidebar does not mention the rows left out'],
  ['left-out-sidebar-no-data', 'Sidebar.html', "? (result.leftOut ? 'No report for that month.' : 'No data for that month.')", "? 'No data for that month.'", 'a month where every row was left out reads as no data'],
  ['left-out-dialog-page', 'Dialog.html', "        if (r.leftOut) text += ' ' + r.leftOut.text;\n", '', 'the month close dialog does not mention the rows left out'],
  ['rate-pull-range', 'Menu.js', '  const range = ratePullRange_();\n  const r = syncRatesInPieces_(range.from, range.to);', '  const r = syncCurrencyRates(daysAgoIso_(30), daysAgoIso_(0));', 'Pull currency rates covers only the last 30 days'],
  ['rate-pull-pieces', 'AdPlatform.js', '    const r = syncCurrencyRates(start, stop < toIso ? stop : toIso);', '    const r = syncCurrencyRates(start, toIso);', 'a long range is asked for in one piece'],
  ['rate-pull-month-start', 'Menu.js', "  const from = first.slice(0, 7) + '-01';", '  const from = first;', 'the pull starts on the day of the first foreign row, not the first of its month'],
  ['rate-pull-cap', 'Menu.js', '  return { from: from < earliest ? earliest : from, to: last > today ? last : today };', '  return { from: from, to: last > today ? last : today };', 'one old row makes the pull ask for decades'],
  // ---- round 4: a month close that emails clients is guarded and says so
  ['close-month-ended', 'Reporting.js', '  assertMonth_(month);\n  assertMonthEnded_(month);\n  // Two overlapping closes', '  assertMonth_(month);\n  // Two overlapping closes', 'a month close runs for a month that has not ended and emails a partial report'],
  ['sidebar-close-month-ended', 'Menu.js', '  assertMonthEnded_(month);\n  showMonthCloseDialog_(month);', '  showMonthCloseDialog_(month);', 'the dialog opens for a month that has not ended'],
  ['month-ended-zone', 'Reporting.js', "  return Utilities.formatDate(new Date(), spreadsheet_().getSpreadsheetTimeZone(), 'yyyy-MM');", "  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM');", 'the end of a month is judged in the script zone, not the Sheet zone'],
  ['picker-default', 'Menu.js', '  if (start) out.defaultMonth = start;\n', '', 'the sidebar does not say which month to start on'],
  ['picker-default-page', 'Sidebar.html', "    if (options.defaultMonth) document.getElementById('month').value = options.defaultMonth;\n", '', 'the sidebar starts on the newest month, which may still be running'],
  ['dialog-says-email', 'Dialog.html', '<p>This builds a report for every active client and emails each client the PDF. Send to me first does not apply here.</p>\n', '', 'the dialog does not say that clients will be emailed'],
  ['dialog-height', 'Menu.js', '.setWidth(340).setHeight(250)', '.setWidth(340).setHeight(190)', 'the dialog is too short for its text'],
  // ---- round 4: clients with no usable address are named
  ['close-names-no-address', 'Reporting.js', "      if ((built.status === 'ok' || built.status === 'current') && !isEmail_(c.contact_email)) noAddress.push(c.client);\n", '', 'a month close does not name the clients that got no email for want of an address'],
  ['close-no-address-current', 'Reporting.js', "(built.status === 'ok' || built.status === 'current') && !isEmail_", "built.status === 'ok' && !isEmail_", 'a second close forgets the clients with no address'],
  ['dialog-no-address', 'Menu.js', '  if (r.noAddress) out.noAddress = r.noAddress;\n', '', 'the dialog result does not name the clients with no address'],
  ['dialog-page-no-address', 'Dialog.html', "        if (r.noAddress) text += ' ' + r.noAddress.text;\n", '', 'the dialog does not print the clients with no address'],
  // ---- round 4: the intake form keeps what it is given
  ['budget-prefix', 'Forms.js', "  t = t.replace(/^(us\\$|usd|\\$)\\s*/, '').replace(/\\s*usd$/, '');", "  t = t.replace(/\\s*usd$/, '');", 'a budget with a dollar sign or USD before it holds the client'],
  ['budget-suffix', 'Forms.js', ".replace(/\\s*usd$/, '');", ';', 'a budget with USD after it holds the client'],
  ['budget-k', 'Forms.js', '  return k ? Math.round(n * 1000 * 100) / 100 : n;', '  return n;', '2.5k is read as 2.5'],
  ['budget-commas', 'Forms.js', "toLowerCase().replace(/,/g, '');", 'toLowerCase();', 'a budget with a thousands comma holds the client'],
  ['intake-notes-read', 'Forms.js', "    notes: String(a[T.NOTES] || '').trim().slice(0, 50000)", "    notes: ''", 'the Notes answer is dropped'],
  ['intake-notes-written', 'Forms.js', 'row.push(sheetText_(parsed.notes), sheetText_(reason))', "row.push('', sheetText_(reason))", 'the Notes answer is not written to the Clients tab'],
  ['intake-reason-written', 'Forms.js', 'row.push(sheetText_(parsed.notes), sheetText_(reason))', "row.push(sheetText_(parsed.notes), '')", 'a held row does not say which check failed'],
  ['intake-reason-key', 'Forms.js', '  if (reason) out.reason = reason;\n', '', 'the return value does not say why a row was held'],
  ['extras-header', 'Clients.js', '  cells.setValues([extra]);\n', '', 'the notes and review_reason headers are never written'],
  ['extras-own-text', 'Clients.js', "  if (have.join('') !== '') return false;\n", '', 'a column of the tab\'s own after created_at is written over'],
  ['setup-extras', 'Menu.js', '  ensureClientExtras_(ss.getSheetByName(SD.SHEETS.CLIENTS));\n', '', 'Set up does not add the notes and review_reason headers'],
  // ---- round 4: a row that is not a client stops no client
  ['intake-clash-active-only', 'Forms.js', "String(r[6]).trim().toLowerCase() === 'active' && ", '', 'a parked row holds a new name back'],
  ['close-clash-active-only', 'Reporting.js', '  const clashes = nameClashes_(clients.map(function (c) { return c.client; }));', '  const clashes = nameClashes_(allClients.map(function (c) { return c.client; }));', 'a parked row stops the month close of an active client'],
  ['report-clash-active-only', 'Reporting.js', "  const live = clients.filter(function (c) { return c.status === 'active' || c === client; });", '  const live = clients;', 'a parked row stops the report of an active client'],
  ['report-prefers-active', 'Reporting.js', '  const hit = named.filter(function (c) { return c.status === \'active\'; })[0] || named[0];', '  const hit = named[0];', 'a paused row with the same name is reported instead of the active one'],
  // ---- round 5: nothing reaches a client before the guards, a skip is a count and a reason
  ["round5-month-report", "Reporting.js", "  if (mailsClient) assertMonthEnded_(month, true);\n", "", "a report emailed to a client for a month that is still running is not refused"],
  ["round5-held-close", "Reporting.js", "if (gate.held && !acknowledged) return", "if (false) return", "a month close emails the clients before it says which rows are left out"],
  ["round5-held-report", "Reporting.js", "  if (mailsClient && opts.acknowledgeLeftOut !== true) {", "  if (false) {", "a report to a client is built over left out rows without saying so first"],
  ["round5-ack-report", "Menu.js", "preview: sendToMe !== false, acknowledgeLeftOut: acknowledgeLeftOut === true", "preview: sendToMe !== false, acknowledgeLeftOut: true", "the sidebar always confirms for the user"],
  ["round5-ack-close", "Menu.js", "runMonthClose(month, { acknowledgeLeftOut: acknowledgeLeftOut === true })", "runMonthClose(month, { acknowledgeLeftOut: true })", "the dialog always confirms for the user"],
  ["round5-ack-dialog-page", "Dialog.html", ".dialogConfirmMonthClose(asked, told === asked)", ".dialogConfirmMonthClose(asked, true)", "the dialog page confirms on the first press"],
  ["round5-ack-sidebar-page", "Sidebar.html", "told === client + '|' + month)", "true)", "the sidebar page confirms on the first press"],
  ["round5-stale-summaries", "Reporting.js", "  const emptied = emptyStaleSummaries_(ss, names, clashes);\n  if (emptied) result.emptied = emptied;\n", "", "a client with no rows left keeps its old summary tab"],
  ["round5-unknown-status-close", "Reporting.js", "  if (odd) out.unknownStatus = odd;\n", "", "a month close does not name a client whose status is a typo"],
  ["round5-unknown-status-picker", "Menu.js", "  if (odd) out.unknownStatus = odd;\n", "", "the picker does not name a client whose status is a typo"],
  ["round5-ads-fraction", "AdPlatform.js", "  const conversions = parseNumber_(item.conversions);\n  if (conversions === null || conversions < 0) return 'bad_conversions';", "  if (parseCount_(item.conversions) === null) return 'bad_conversions';", "a record with fractional conversions is dropped"],
  ["round5-ads-toast", "Menu.js", "(r.dropped ? '. ' + r.dropped.text : '')", "''", "the ad cost message does not say how many records were dropped"],
  ['blind-ads-menu-from', 'Menu.js', "syncAdCosts(previousMonth_() + '-01', daysAgoIso_(0))", 'syncAdCosts(daysAgoIso_(30), daysAgoIso_(0))', 'Pull ad costs starts 30 days back, so a close run early in the month has the month just ended short'],
  ['blind-close-lock', 'Reporting.js', "  if (!lock.tryLock(30000)) throw new Error('Another run is closing the month. Try again in a minute.');\n", '', 'two month closes overlap and email the same client twice'],
  ['blind-close-lock-release', 'Reporting.js', '    return out;\n  } finally {\n    releaseLock_(lock);\n  }', '    return out;\n  } finally {\n  }', 'a month close keeps the script lock after it ends'],
  ['blind-rates-422', 'AdPlatform.js', '    if (!err || err.status !== 422) throw err;\n    if (quotes.length === 1)', '    throw err;\n    if (quotes.length === 1)', 'one currency code the API does not know stops the rates of every currency'],
  ['blind-rates-named', 'AdPlatform.js', '    invalid = invalid.concat(pulled.refused.map(function (c) { return { value: c, rows: rowsOf[c] || [] }; }));\n', '', 'a currency code the API refuses is dropped without being named'],
  ["round5-ads-dropped-key", "AdPlatform.js", "  if (dropped) summary.dropped = dropped;\n", "", "the ad sync result does not say how many records were dropped"]
];

/**
 * Mutants whose derivation is known to leave the behaviour unchanged, with the reason. They are
 * skipped, not counted. An entry that matches no mutant any more is an error.
 */
const EQUIVALENT = {
  'ast:Reporting:819@35060+5:number-+-1': 'the month close waits 30001 ms for the lock instead of 30000: one millisecond of waiting that no run can tell apart',
  'ast:Reporting:819@35060+5:number---1': 'the month close waits 29999 ms for the lock instead of 30000: one millisecond of waiting that no run can tell apart',
  'ast:Clients:51@1650+1:number---1': 'ensureGrid_(sheet, 0, ...) asks for no rows, and a grid never needs fewer rows than one, so the call grows nothing either way',
  'ast:Forms:165@7120+17:string-to-empty': 'the text of a Logger.log line that only an owner reading the script log sees, with no effect on any row, return value or email',
  'ast:Webhook:154@7237+1:number-+-1':'the duplicate check reads four columns of the Leads tab instead of three and compares only the first and the third, so the extra column is read and never used',
  'ast:Reporting:34@1309+1:number-+-1': 'assertMonthEnded_ is reached only after assertMonth_, so the month is exactly seven characters (yyyy-MM) and slice(5, 8) holds the same two characters as slice(5, 7)',
  'ast:Menu:155@6121+1:<-to-<=': 'the two sides are equal days only when the new day is the earliest one already held, and first is then set to the value it already has',
  'ast:Menu:156@6157+1:>-to->=': 'the two sides are equal days only when the new day is the latest one already held, and last is then set to the value it already has',
  'ast:Menu:162@6373+1:<-to-<=': 'the two sides are equal days only when the first of the month is exactly three years back, and either branch then returns that same day',
  'ast:Menu:162@6412+1:>-to->=': 'the two sides are equal days only when the latest foreign row is today, and either branch then returns that same day',
  'ast:AdPlatform:186@8468+12:string-to-empty': 'a date written as yyyy-MM-dd alone is read as midnight UTC by Date.parse, the same instant as with T00:00:00Z, so the piece end is the same day',
  'ast:AdPlatform:186@8516+8:number-+-1': 'the piece end is one day count in milliseconds plus a few milliseconds (91 times the extra one), and toISOString().slice(0, 10) keeps only the day, so the day string is the same',
  'ast:AdPlatform:187@8598+1:<-to-<=': 'the two sides are equal days only when a piece ends on the last day asked for, and either branch then passes that same day to the pull',
  'ast:AdPlatform:194@8849+12:string-to-empty': 'a date written as yyyy-MM-dd alone is read as midnight UTC by Date.parse, the same instant as with T00:00:00Z, so the next piece starts on the same day',
  'ast:AdPlatform:194@8891+8:number-+-1': 'the next piece start is whole days in milliseconds plus a few milliseconds (92 times the extra one), and toISOString().slice(0, 10) keeps only the day, so the day string is the same',
  'ast:Mailchimp:173@8613+5:number-+-1': 'the Mailchimp Log write waits 30001 ms for the lock instead of 30000: one millisecond of waiting that no run can tell apart',
  'ast:Mailchimp:173@8613+5:number---1': 'the Mailchimp Log write waits 29999 ms for the lock instead of 30000: one millisecond of waiting that no run can tell apart',
  'ast:Mailchimp:176@8864+1:--to-+': 'ensureGrid_ is asked for two rows more than the log needs (start + rows + 1 instead of start + rows - 1), and a grid with spare rows holds the same rows and values',
  'ast:Mailchimp:176@8866+1:number---1': 'ensureGrid_ is asked for one row more than the log needs (start + rows + 0 instead of start + rows - 1), and a grid with a spare row holds the same rows and values',
  'ast:Clients:55@1906+13:return-value-dropped':'ensureClientExtras_ returns undefined instead of false when the tab holds its own text in J1 or K1; its only caller tests the value for truth, so undefined and false read the same'
};

/** Tests that judge the syntax tree mutants: the corpus replay and every test named CLASS-TABLE. */
const TEST_PATTERN = '^(CLASS-TABLE|corpus_sheetdesk)';
const TEST_DIR = path.join(ROOT, 'test');
function classTestFiles() {
  return fs.readdirSync(TEST_DIR).filter((f) => f.endsWith('.test.js'))
    .filter((f) => f === 'corpus.test.js' || fs.readFileSync(path.join(TEST_DIR, f), 'utf8').includes('CLASS-TABLE'))
    .map((f) => 'test/' + f);
}

// A position moves when the source above it changes. An entry whose id no longer names a mutant would skip nothing and
// leave the mutant it was written for to run, so a stale entry is an error and not a silent loss of the exclusion.
const AST_IDS = new Set(astMutants().map((m) => m.id));
for (const id of Object.keys(EQUIVALENT)) {
  if (!AST_IDS.has(id)) throw new Error('EQUIVALENT names a mutant that does not exist (the source moved?): ' + id);
}

const HAND = M.map(([id, file, find, replace, breaks]) => ({ id, file, find, replace, breaks }));
const AST = astMutants().filter((m) => !(m.id in EQUIVALENT));
const MUTANTS = HAND.concat(AST);

function validate(m) {
  const full = path.join(ROOT, 'src', m.file);
  const text = fs.readFileSync(full, 'utf8');
  let mutated;
  if (m.start !== undefined) {
    if (text.slice(m.start, m.end) !== m.find) return 'the text at the position is not the text the mutant expects';
    mutated = text.slice(0, m.start) + m.replace + text.slice(m.end);
  } else {
    const parts = text.split(m.find);
    if (parts.length !== 2) return 'the text to change was found ' + (parts.length - 1) + ' times, not once';
    mutated = parts.join(m.replace);
  }
  if (m.file.endsWith('.js')) {
    try { new vm.Script(mutated, { filename: m.file }); } catch (e) { return 'the mutated file does not compile: ' + e.message; }
  }
  return null;
}

function runOne(m) {
  return new Promise((resolve) => {
    const file = path.join(os.tmpdir(), 'sheetdesk-mutant-' + process.pid + '-' + m.id.replace(/[^A-Za-z0-9_-]/g, '_') + '.json');
    fs.writeFileSync(file, JSON.stringify(m));
    const args = m.id.startsWith('ast:') || m.id === 'baseline-ast'
      ? ['--test', '--test-name-pattern=' + TEST_PATTERN, ...classTestFiles()]
      : ['--test', 'test/*.test.js'];
    const child = spawn(process.execPath, args, {
      cwd: ROOT, env: Object.assign({}, process.env, { SHEETDESK_MUTANT: file }), stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { child.kill(); }, TIMEOUT_MS);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      fs.rmSync(file, { force: true });
      const failed = [...new Set([...out.matchAll(/^\s*✖ (.+?) \(\d/gm)].map((x) => x[1]))].filter((n) => !/^test$/.test(n));
      if (signal || code === null) resolve({ m, code, caught: true, how: 'timed out (an endless loop counts as caught)', failed });
      else if (/MUTANT_NOT_APPLIED/.test(out)) resolve({ m, code, caught: false, invalid: true, how: 'the loader could not apply it', failed });
      else resolve({ m, code, caught: code !== 0 && failed.length > 0, how: failed.length + ' test(s) failed', failed });
    });
  });
}

async function main() {
  const flags = process.argv.slice(2).filter((a) => a.startsWith('--'));
  const filter = process.argv.slice(2).find((a) => !a.startsWith('--'));
  const pool = flags.includes('--ast') ? AST : MUTANTS;
  const fromFlag = flags.find((f) => /^--from=[0-9]+$/.test(f));
  const limitFlag = flags.find((f) => /^--limit=[0-9]+$/.test(f));
  const first = fromFlag ? Number(fromFlag.slice(7)) : 0;
  const fileFlag = flags.find((f) => /^--file=[A-Za-z.,]+$/.test(f));
  const files = fileFlag ? fileFlag.slice(7).split(',') : null;
  const withinFlag = flags.find((f) => /^--within=[A-Za-z_,]+$/.test(f));
  const within = withinFlag ? withinFlag.slice(9).split(',') : null;
  const idsFlag = flags.find((f) => /^--ids=.+$/.test(f));
  const only = idsFlag ? new Set(fs.readFileSync(idsFlag.slice(6), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean)) : null;
  const list = pool.filter((m) => (!filter || m.id.includes(filter)) && (!files || files.includes(m.file)) && (!within || within.includes(m.within)) && (!only || only.has(m.id))).slice(first, limitFlag ? first + Number(limitFlag.slice(8)) : undefined);
  const ids = new Set();
  for (const m of MUTANTS) {
    if (ids.has(m.id)) throw new Error('duplicate mutant id ' + m.id);
    ids.add(m.id);
  }
  const bad = list.map((m) => [m, validate(m)]).filter(([, why]) => why);
  if (bad.length) {
    for (const [m, why] of bad) console.log('INVALID  ' + m.id + ': ' + why);
    process.exit(2);
  }
  if (flags.includes('--list')) {
    list.forEach((m) => console.log(m.id));
    console.log('listed ' + list.length + ' mutants');
    process.exit(0);
  }
  if (flags.includes('--check')) {
    // No test is run: every mutant still finds its text in the source, so a source edit that moves a guard
    // fails here, in `npm test`, and not 70 minutes into a full run.
    console.log('checked ' + list.length + ' mutants: every one finds its text exactly once and compiles');
    process.exit(0);
  }
  // The suite must pass with no mutant, or every mutant would look caught.
  for (const id of ['baseline', 'baseline-ast']) {
    const base = await runOne({ id, file: 'Config.js', find: 'const SD = {', replace: 'const SD = {' });
    if (base.code !== 0) {
      console.log('The suite fails with no mutant (' + id + '): ' + base.failed.join('; '));
      process.exit(2);
    }
  }
  const results = [];
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const m = list[next++];
      const r = await runOne(m);
      results.push(r);
      console.log((r.caught ? 'caught   ' : 'SURVIVED ') + m.id.padEnd(24) + ' ' + m.breaks + (r.caught ? '  [' + r.failed.slice(0, 2).join(' | ').slice(0, 110) + ']' : '  (' + r.how + ')'));
    }
  }
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  const caught = results.filter((r) => r.caught).length;
  console.log('\nmutants: ' + results.length + ', caught: ' + caught + ', survived: ' + (results.length - caught));
  process.exit(caught === results.length ? 0 : 1);
}

main();
