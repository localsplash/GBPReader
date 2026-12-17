# GBPReader

A small web app that reads every Google Business Profile (GBP) listing your Google login can see, walking
**accounts → location groups → listings**, shows them in a table and downloads them as a CSV.

It was built to check call-tracking numbers: when a tracking number is set as a listing's **primary phone**,
Google keeps the original number as an **additional phone** (Business Profile allows up to two). The default CSV
columns are exactly that:

| column | from the API |
| --- | --- |
| `account_name` | the location group (or account) the listing was found in |
| `business_name` | `location.title` |
| `primary_phone` | `location.phoneNumbers.primaryPhone` |
| `additional_phone_1`, `additional_phone_2` | `location.phoneNumbers.additionalPhones[]` (one column per number) |

You can tick more columns before downloading: location ID, store code, address parts, website, primary
category, open status, labels, Google Place ID and Maps link. There is also an "only listings with an
additional phone" filter and a text filter.

## How it works

1. You sign in with Google (OAuth), or paste an access token.
2. **Find accounts** calls the
   [Account Management API `accounts.list`](https://developers.google.com/my-business/reference/accountmanagement/rest/v1/accounts/list)
   for your login, then again with `parentAccount` for every organization and user group it finds, so the
   location groups under your agency organization are listed too. Each account shows its type; location groups
   (and your personal account, which can own listings directly) are ticked by default.
3. **Load listings** calls the
   [Business Information API `accounts.locations.list`](https://developers.google.com/my-business/reference/businessinformation/rest/v1/accounts.locations/list)
   for each ticked account, 100 listings per page, following every page. A listing visible through more than one
   group appears once, with all its groups in `account_name`.
4. **Download CSV** saves `gbp-listings-YYYY-MM-DD.csv` (UTF-8, opens cleanly in Excel).

Rate limits: requests that Google answers with 429 or a 5xx error are retried with backoff (up to 5 times,
honouring `Retry-After`). Groups are read one after another to stay under the per-minute quota. If one group
fails, the others still load and the error is listed under the button.

### Why OAuth and not an API key

Listing data in Business Profile is private to the people who manage it. Google's Business Profile APIs need an
OAuth token for a Google user who has access to the listings (scope
`https://www.googleapis.com/auth/business.manage`); a plain API key only identifies your Cloud project and can't
read it. So the app offers:

- **Sign in with Google** (recommended): needs an OAuth client (below). The app keeps a refresh token in your
  session, so long exports don't time out.
- **Paste an access token**: for a quick run without setting up the OAuth client in this app. The token lasts
  about an hour and isn't refreshed.

## Setup

You need Node.js 20.12 or newer.

### 1. Google Cloud project

Use the **same Cloud project that Google approved for GBP API access**. Quota is per project: a project that
hasn't been approved has a quota of 0 and every call fails (the app tells you when that's the case).

In that project, under **APIs & Services → Library**, enable:

- My Business Account Management API
- My Business Business Information API

### 2. OAuth consent screen

**APIs & Services → OAuth consent screen** (Google Auth Platform → Branding / Audience in the newer console):

- User type **Internal** if the Google login that manages the listings is in your Google Workspace;
  otherwise **External**, and add that login under **Test users**.
- Add the scope `https://www.googleapis.com/auth/business.manage` (Data access).

Note: while an External app is in "Testing", Google expires its refresh tokens after 7 days. That only means
signing in again; nothing is stored long-term.

### 3. OAuth client

**APIs & Services → Credentials → Create credentials → OAuth client ID**

- Application type: **Web application**
- Authorized redirect URIs: `http://localhost:3000/auth/callback`
  (and `https://your-host/auth/callback` if you host it; it must equal `BASE_URL` + `/auth/callback`)

Copy the client ID and client secret.

### 4. Configure and run

```bash
git clone https://github.com/localsplash/GBPReader.git
cd GBPReader
cp .env.example .env      # then fill in GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, SESSION_SECRET
npm install
npm start
```

Open <http://localhost:3000>, sign in, click **Find accounts**, then **Load listings**, then **Download CSV**.

`.env` holds your secrets and is ignored by git. Never commit it.

### Pasting a token instead

1. Open the Google OAuth 2.0 Playground, click the gear icon and tick **Use your own OAuth credentials**, then
   enter the client ID and secret of your approved project. (Tokens from the Playground's built-in client
   belong to Google's project, which has no GBP quota.) Add
   `https://developers.google.com/oauthplayground` as an authorized redirect URI on that OAuth client.
2. In step 1, type the scope `https://www.googleapis.com/auth/business.manage`, authorize with the login that
   manages your listings, and exchange the code for tokens.
3. Paste the **access token** into GBPReader.

## Hosting

It is a single Node process (`npm start`). Behind a reverse proxy (nginx, Caddy, a PaaS):

- set `BASE_URL` to the public `https://` address and `HOST=0.0.0.0`,
- add `BASE_URL/auth/callback` to the OAuth client's redirect URIs,
- set a long random `SESSION_SECRET`.

Sessions are kept in memory, so everyone is signed out when the process restarts. That's fine for a
single-instance internal tool; use a shared session store before running several instances. Anyone who can
reach the app can only see listings their own Google login can see, but keep it on an internal address anyway.

## Project layout

```
src/server.js       Express app: Google sign-in, token refresh, /api/accounts, /api/locations
src/gbp.js          Google API client: paging, retries, account/group walk, location listing
public/columns.js   Column definitions shared by server (readMask) and browser (table, CSV)
public/app.js       Browser UI
test/               node:test tests with a fake Google (no credentials needed)
```

## Tests

```bash
npm test
```

The tests use a fake Google API: account paging, the walk from organization to user groups to location groups,
location paging and readMask, retry/backoff, the zero-quota error, CSV quoting and the sign-in routes.
They don't call Google, so the first real run is with your own login.
