# Admin panel OTP: 24-hour idle limit and pop-up

Date: 2026-11-19. Size: small change (short design).

## Why

Admins (for example a super_admin who signed in with Google) were asked for an email OTP again and
again when moving from the normal dashboard to the admin panel. The trigger at the time was "IP
changed" (`adminCheck` in `apps/web/src/lib/actions.ts`). On Netlify the IP being read is probably
not the user's real IP (it is taken from the rightmost `x-forwarded-for` entry), so the OTP appeared
at random. The OTP also went through a redirect to `/dashboard/settings?admin_ip=verify`, which
broke the workflow.

## Goals

- An admin enters the OTP once and is not asked again while still active in the admin panel.
- The OTP is asked again only when the admin panel has been unused for more than 24 hours, or the request comes from a different country (see Country check).
- The OTP appears as a pop-up in the admin panel, not as a redirect to the settings page.

## Non-goals

- No change to the ordinary user login OTP (email and password) or to the login flow.
- No extra step-up for dangerous actions (discussed, then dropped to keep things simple).
- No absolute 7-day limit (discussed, dropped).
- No database migration.

## Approaches considered

1. A 24-hour rule plus a 1–2 hour step-up for dangerous actions (by permission or action list).
   Dropped: too complicated for the current need.
2. **Chosen:** only the 24-hour idle rule, the IP trigger removed, OTP through a pop-up.

## Rules

- The per-session verification marker stays a `verifications` row with identifier
  `admin-verified-session:<sessionId>`.
- The row's `expiresAt` = last admin activity + 24 hours. Every activity in the admin panel
  (rendering an `/admin/*` page or an admin server action) extends it.
- To avoid a database write on every navigation, the extension is written only when the previous
  one was more than 5 minutes ago. The effective limit is therefore 23 h 55 min to 24 h, which is
  fine.
- A missing or expired row means OTP is required. Logging out or a session ending also means OTP
  again in the next session, because the row is tied to the session ID.
- The "IP changed" trigger and the `admin-trusted-ip:*` rows are removed from the flow.

### Country check

- When the OTP succeeds, the request's country code (ISO alpha-2) is stored in the marker row.
- OTP is required again when the current request's country is detected **and** differs from the
  stored one (an empty stored country counts as different). This includes returning to Indonesia
  (SG to ID asks for OTP), so a cookie stolen abroad cannot be used from Indonesia without OTP.
  After verifying in the new country, the 24-hour idle rule applies as usual. The idle rule always
  applies in every country.
- Country source: the hosting edge's geo header. Netlify: `x-nf-geo` (base64 JSON with
  `country.code`) or `x-country`. Vercel: `x-vercel-ip-country` (the test deployment is now on
  Vercel). The header must be read from the original request. The header set by the middleware
  (`x-morphic-country`) must not be used, because it falls back to `US` when there is no geo header.
- An undetected country skips the country check (fail open) and logs a `console.warn`, so an admin
  is not locked in an OTP loop if the header never arrives.
- Not verified from code: after deploying, confirm once that the Netlify geo header really reaches
  server actions and server components.
- What stays:
  - `ADMIN_ALLOWED_IPS` with `ADMIN_IP_ENFORCEMENT=strict` (hard deny, opt-in through env).
  - The `mfaMissing` check for admins who signed in with a password.
  - The existing OTP limits: valid for 10 minutes, at most 5 attempts, 60 seconds between resends.

## Pop-up

- When OTP is needed, the `/admin` layout does not render panel data. Instead an OTP pop-up appears
  over the admin shell: a button that emails the code, a 6-digit input and an error message. After
  a correct code the page is refreshed and the panel appears.
- When an admin server action is rejected because the marker expired (for example a tab left open
  for more than 24 hours), the same pop-up appears. The action is not repeated automatically; the
  admin presses the button again after verifying.
- The redirect to `/dashboard/settings?admin_ip=verify` is removed, as is the IP verification card
  in settings (`admin-ip-verify-card.tsx`), so there is only one place.
- The email text changes from "new IP address" to "verify access to the Admin Panel". The IP is
  still listed as information.

## Builder decisions (not from the user)

- Loopback (localhost) is skipped only when `NODE_ENV !== 'production'`, so local development needs
  no email.
- Format of the row `value`: `verified:<lastBumpEpochMs>:<countryCode or ->`, for the 5-minute
  throttle and the country check.
- The pop-up component reuses the form logic of the old settings card.

## Accepted risk

Without the IP trigger and without an absolute limit, a stolen session cookie that is used at least
once a day from the same country as the verification is never asked for OTP until its session ends
(Better Auth default: 7 days, sliding). This is accepted for convenience. The country check silently
does nothing when there is no geo header.

## Out of scope (side finding)

`apps/web/src/middleware.ts:151` reads only `cf-ipcountry` / `x-vercel-ip-country` /
`x-country-code`, so on Netlify the country probably defaults to `US` and Indonesian users may get
USD. Not changed in this work.

## Verification

- Unit tests for the "OTP needed?" logic (no row, expired row, valid row, throttle).
- A test that the IP trigger no longer raises an OTP.
- Unit tests for the country check: ID to SG (OTP), SG to SG (no), SG to ID (OTP), unknown country
  (no, with a warning), a broken `x-nf-geo` (treated as unknown).
- The pop-up UI follows antislop (core + `antislop-ui` + `antislop-human`) during the work.
- Manual check: open `/admin`, the pop-up appears, enter the code, the panel appears. Go to the
  dashboard and back, and you are not asked again.
