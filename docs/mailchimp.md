# Mailchimp: push the Leads tab to an audience

Source: `src/Mailchimp.js`, the menu item in `src/Menu.js`, the error body in `src/HttpClient.js`. Tests: `test/mailchimp.test.js`. Stand-in: `installMailchimp` in `test/fake/services.js`.

## What it does

The menu item **sheetdesk, Data, Push leads to Mailchimp** sends every lead in the Leads tab that has a valid email to one Mailchimp audience. `pushLeadsToMailchimp()` is the function behind it.

It is written from Mailchimp's Marketing API v3 documentation ("Add or update list member"). Each lead is one request:

```
PUT https://<dc>.api.mailchimp.com/3.0/lists/{audience id}/members/{subscriber hash}
Authorization: Basic base64("sheetdesk:" + the API key)
{
  "email_address": "ana.archer@example.com",
  "status_if_new": "subscribed",
  "merge_fields": { "FNAME": "Ana", "LNAME": "Archer" },
  "tags": ["Summit Yoga", "facebook"]
}
```

- **The subscriber hash is the MD5 of the lowercased email**, as 32 hex digits. That is why a rerun updates a member and never adds a second one, and why `Ana@Example.com` and `ana@example.com` are one member. A test checks the hash against the example in Mailchimp's own documentation and against Node's `crypto` for other addresses. Apps Script hands the digest back as signed bytes, so each byte is masked to 0 to 255 before it is written in hex.
- **The data center is the text after the last dash of the key** (`us21` in `0123...-us21`). A key with no dash and a data center is refused before any request.
- **Auth** is HTTP basic auth: any username, the key as the password. The key travels only in the `Authorization` header. It is never in the address, a log line, a cell, a result, a menu message or an error text, and a test looks for it, and for its base64 form, in all of them.
- **A new member is subscribed** (`status_if_new`). A member that already exists keeps the status it has, so a person who unsubscribed in Mailchimp is not resubscribed. Those are counted as `notSubscribed` and the menu message says how many.
- **Name and tags.** `name` is split at the first space: the first word is `FNAME`, the rest `LNAME`. A lead with no name sends no `merge_fields`. The client and the source are the tags, each cut at 100 characters and never sent twice.
- **A lead with no email, or a value that is not one address, is skipped** and named with the reason (`no email`, `not an email address`). Nothing is sent for it.
- **A lead Mailchimp refuses is named and skipped, and the rest still go.** Mailchimp answers a refused member with HTTP 400 and a body that has a `title` and a `detail`, for example `Invalid Resource` for an address that looks fake or `Forgotten Email Not Subscribed` for a member that was deleted for good. The menu message gives the lead id, the client and Mailchimp's own words. A refused lead is not logged as pushed, so it is named again on the next run until someone fixes the address in the Leads tab.
- **A wrong key or a missing audience stops the run.** A 401 or a 404 would hit every lead the same way, so the run stops with a message that names the script property to check. Mailchimp being down is retried by the HTTP client (see [ad-and-fx.md](ad-and-fx.md): backoff, `Retry-After`, up to 5 attempts) and then stops the run with a message.
- **The Mailchimp Log tab remembers what went.** Each lead that Mailchimp took is one row: client, lead id, member hash, the status Mailchimp answered, the time. A rerun skips those without asking Mailchimp, so a second press sends nothing. A lead whose email was changed in the Leads tab has a new hash and goes again. The log is written even when the run stops half way, so the next run carries on after the last lead that went. If the log tab is lost, the PUT is keyed by the hash, so every lead goes again and still no second member appears.
- **Time budget.** The run stops asking after 4.5 minutes and the message says how many leads are left for the next run. The requests go one at a time, so Mailchimp's limit of 10 simultaneous connections is never reached.

## Set it up

The real audience id and the real key go in the script properties, never in the code:

| Property | Use |
|---|---|
| `MAILCHIMP_API_KEY` | the key from Mailchimp (Account, Extras, API keys). It ends with a dash and the data center |
| `MAILCHIMP_AUDIENCE_ID` | the audience id, from the audience's settings in Mailchimp (Audience name and defaults) |

Open the editor, Project settings, Script properties, and add both. Then choose **sheetdesk, Data, Push leads to Mailchimp**. The first run makes the Mailchimp Log tab.

Only push leads who agreed to get email from you. `status_if_new` is `subscribed`, which tells Mailchimp the person gave permission.

## How it was tested

The test suite uses a stand-in. `installMailchimp` in `test/fake/services.js` answers the real address shape (`https://<dc>.api.mailchimp.com/3.0/lists/...`), so the data center that the code takes from the key is part of what is tested, and an address on any other host has no route. It was written from Mailchimp's documentation:

- basic auth with any username and the key (a wrong key, or a key for another data center, is a 401 `API Key Invalid`), an audience it does not hold is a 404 `Resource Not Found`;
- PUT adds a member when the hash is new and updates it when it is not, keeping the status the member has;
- the member id in the reply is the MD5 of the lowercased email;
- a refusal is a 400 with `type`, `title`, `status`, `detail` and `instance` (`Invalid Resource`, `Forgotten Email Not Subscribed`, `Member In Compliance State`);
- strict where the documentation is silent: the hash in the path must equal the MD5 of the email in the body, `status_if_new` must be given, and `tags` must be a list of text. A real server may accept more than the stand-in does.

`test/mailchimp.test.js` has the cases of both directions:

- the hash against the documentation's example and against `crypto`, upper and lower case, and the data center from keys of every shape;
- the exact request (method, address, the basic auth header, the body), a lead with one word for a name, no name, a long tag, a client that is also the source;
- three leads with one address in three cases make one member;
- a rerun makes no call and no second member; a lost log makes the calls again and still one member each; a lead added later is the only one sent; the ids `007` and one id for two clients;
- a refused lead named with its title and detail while the leads on both sides of it go, and only that one asked again on the next run; a member deleted for good; leads with no email or a bad one, never sent;
- a 429 with `Retry-After` (the wait is read and the lead goes through); a 401 from a wrong key, a key for another data center, an audience that is not there, each stopping the run with the property name and none with the key in the text; five 503 answers part way, with the earlier lead logged and the rerun finishing the rest; a reply that is not the member;
- an existing member who unsubscribed keeps that status and is counted;
- the time budget and the leads left;
- the key and its base64 form searched for in every log line, cell, toast, result, error and address;
- the menu item and its message.

The mutation list has 33 typed mutants and 274 syntax tree mutants for this code (see [testing.md](testing.md)). One example is taking the hash before lowercasing, which a test catches because the stand-in checks the path against the lowercased email.

## The live run

On 2026-12-24, against a free Mailchimp account:

```
MAILCHIMP_API_KEY=... MAILCHIMP_AUDIENCE_ID=... LIVE_EMAIL=you@yourdomain node scripts/mailchimp-live.js
```

The script fills a fake Leads tab with six made up leads, runs `pushLeadsToMailchimp()` with real HTTPS behind `UrlFetchApp`, and reads the member list back after each run. Two of the six leads share one address in different letter case.

| Run | Requests | Result | Member list |
|---|---|---|---|
| 1 | 4 answered 200, 1 answered 400 | pushed 4, refused 1, skipped 1 (no email) | 3 test members, all `subscribed` |
| 2 | 1 answered 400 (the refused lead again) | pushed 0, already pushed 4, refused 1 | the same 3 |
| 3, after clearing the Mailchimp Log tab | 4 answered 200, 1 answered 400 | pushed 4, refused 1 | the same 3, no duplicate |

The script was run twice in full, and the second time found the members already there and added none. The audience also holds the account owner, so Mailchimp counted 4 in all. The refusal for an `@example.com` address read `Invalid Resource`, "... looks fake or invalid, please enter a real email address." The two leads with one address made one member that carries the tags of both clients and both sources.

## What it does NOT do

- **It has not been run inside Google Apps Script against Mailchimp.** The live run below used the local fake for the Sheet, the script properties and `UrlFetchApp`.
- No OAuth: the key is the credential. A key in a script property is readable by everyone who can edit the script.
- One audience for every client. The client is a tag, not a separate audience.
- Only the name and the email are sent, with the client and the source as tags. The phone number is not sent, because a Mailchimp audience has a phone merge field only when someone adds it.
- No unsubscribe flow back into the Sheet. A member who unsubscribes in Mailchimp stays in the Leads tab and is left as it is on the next push.
- Tags are only added. A tag that was sent once is not removed when the lead changes.
- Mailchimp's batch endpoint is not used. One request per lead is slower for a big list but keeps one refusal from hiding in a batch reply. The 20,000 URL fetch calls a day that Apps Script allows on a consumer account bound the size of a list.
