# Elmubarak Digital Hub: Complete Setup Guide

This guide takes you from the zip files to a live site at **https://elmubarak.com.ng**.
Do the parts **in order**. Each part says what you'll have at the end.

**How the pieces fit**

| Piece | Service | Role |
|---|---|---|
| Website (frontend) | GitHub Pages | Serves `elmubarak.com.ng` |
| API (backend) | Render | Runs the Node server |
| Database | MongoDB Atlas | Users, wallets, transactions |
| Emails | Resend | Verification + password-reset emails |
| Airtime / data / electricity / cable TV | Arrifqubundle | Delivers what customers buy |
| Wallet funding and card payments | Flutterwave | Takes customer payments. (Withdrawals are paid by you by hand.) |

**Three stages, one switch.** `PROVIDER_MODE` in the backend settings controls everything:

1. `mock`: nothing external is called. Safe for trying the app. (Emails are printed in the server log.)
2. `live` + **Flutterwave TEST keys**: real provider calls (use small amounts, they spend your real Arrifqubundle balance), Flutterwave in test mode.
3. `live` + **Flutterwave LIVE keys**: real customer payments.

Arrifqubundle's documentation doesn't mention a test mode, so assume stage 2 purchases spend your real Arrifqubundle wallet. Test with ₦100 airtime.

---

## Part 1: MongoDB Atlas (database)

1. Create a free account at https://www.mongodb.com/cloud/atlas/register and create a free **M0** cluster.
2. **Database Access** -> add a user (username + password). Save them.
3. **Network Access** -> add `0.0.0.0/0` (Render's IPs change, so Atlas must accept any).
4. **Connect** -> **Drivers** -> copy the connection string and put a database name before the `?`:
   `mongodb+srv://USER:PASSWORD@cluster0.xxxxx.mongodb.net/elmubarak?retryWrites=true&w=majority`
   This is your `MONGODB_URI`.

---

## Part 2: Deploy the backend on Render

1. Put the backend folder in a GitHub repository (for example `almubarak-backend`).
2. On https://render.com -> **New** -> **Web Service** -> connect that repo.
3. Settings: **Build command** `npm install`, **Start command** `npm start`.
4. Add these **Environment variables** (you'll fill the blanks in later parts, and can come back):

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `MONGODB_URI` | from Part 1 |
| `JWT_SECRET` | a long random string (run `openssl rand -hex 32`) |
| `PROVIDER_MODE` | start with `mock` |
| `CLIENT_ORIGIN` | `https://elmubarak.com.ng,https://www.elmubarak.com.ng` |
| `FRONTEND_URL` | `https://elmubarak.com.ng` (**one** address only, never a list. A list here broke the reset-password link) |
| `ADMIN_EMAIL` | the email you'll register as admin with |
| `RESEND_API_KEY` | Part 4 |
| `EMAIL_FROM` | `Elmubarak Digital Hub <no-reply@elmubarak.com.ng>` |
| `ARRIFQU_API_KEY` | your Arrifqubundle API token (Part 5) |
| `ARRIFQU_BASE_URL` | `https://www.arrifqubundle.com/api` |
| `PROVIDER_LOW_BALANCE_ALERT` | `10000` (admin warning threshold, in naira) |
| `FLW_SECRET_KEY`, `FLW_PUBLIC_KEY` | Part 6 |
| `FLW_SECRET_HASH` | a random string you make up (`openssl rand -hex 24`) |
| `API_PUBLIC_URL` | your Render URL, e.g. `https://almubarak-backend.onrender.com` |

5. Click **Deploy**. When it's up, open `https://YOUR-RENDER-URL/api/health`. You should see `{"status":"ok",...}`.

> **Free tier note:** Render's free plan sleeps after inactivity, so the first request can take ~30-60 seconds
> and a Flutterwave webhook may arrive late. That's fine for testing; for real customers use a paid
> instance so the API is always awake.

---

## Part 3: Deploy the website and connect your domain

### 3a. Frontend code
1. Open `js/config.js` in the frontend and set your backend URL:
   ```js
   window.API_BASE_URL = 'https://YOUR-RENDER-URL/api';
   ```
2. Push the frontend folder to a GitHub repo. The `CNAME` file already contains `elmubarak.com.ng`.
3. Repo -> **Settings** -> **Pages** -> deploy from the `main` branch (root). Under **Custom domain** enter
   `elmubarak.com.ng`, then tick **Enforce HTTPS** once it becomes available.

### 3b. DNS records (at wherever you manage elmubarak.com.ng DNS)
Add these:

| Type | Host | Value |
|---|---|---|
| A | `@` | `185.199.108.153` |
| A | `@` | `185.199.109.153` |
| A | `@` | `185.199.110.153` |
| A | `@` | `185.199.111.153` |
| CNAME | `www` | `YOUR-GITHUB-USERNAME.github.io` |

DNS can take from a few minutes to a few hours. (Resend adds its own records in Part 4; they don't conflict with these.)

*Optional but recommended later:* give the API a clean address like `api.elmubarak.com.ng`: in Render ->
**Settings** -> **Custom Domains** add it, create the CNAME Render tells you, then update `API_BASE_URL`
and `API_PUBLIC_URL`.

---

## Part 4: Resend (verification + password-reset emails)

1. Sign up at https://resend.com.
2. **Domains** -> **Add Domain** -> `elmubarak.com.ng` (region closest to Nigeria's users, e.g. Ireland/EU).
3. Resend shows several DNS records (an SPF TXT, a DKIM TXT, and an MX for the sending subdomain). Add **exactly** those at your DNS provider.
   Click **Verify**. Wait until the status is **Verified** (minutes to hours).
4. **API Keys** -> **Create API Key** (permission: *Sending access*, domain: elmubarak.com.ng). Copy it. It's shown once.
5. Put it in Render as `RESEND_API_KEY`, and keep `EMAIL_FROM` on the verified domain.

Until the domain is verified, Resend only delivers to your own account email. That's the #1 reason "emails don't arrive".

---

## Part 5: Arrifqubundle (airtime, data, electricity, cable TV)

1. Create/log in to your account at https://www.arrifqubundle.com and **fund your wallet**. This balance is what pays for everything customers buy.
2. Open https://www.arrifqubundle.com/documentation/ (while logged in) and copy your **API token**.
   **Treat the token like a password.** Anyone with it can spend your wallet. If it has been pasted into a chat, email or shared document,
   regenerate it on the site first and use the new one.
3. In Render set `ARRIFQU_API_KEY` to the token and `ARRIFQU_BASE_URL=https://www.arrifqubundle.com/api`.
4. Set `ARRIFQU_USERNAME` and `ARRIFQU_PASSWORD` to your Arrifqubundle website login. Your real supplier prices are read from https://arrifqubundle.com/pricing/ with this login, because the API only reports the Smart user price. Then set `PROVIDER_MODE=live` and redeploy.
5. **Confirm the integration** (important, do not skip): log in as admin -> **Admin panel** -> **Overview** -> click **Provider check**.
   It prints what Arrifqubundle returns (with secrets hidden). Check:
   - `detectedBalance` equals the balance you see on the Arrifqubundle site.
   - `networkIds`, `cableIds` and `discoIds` are all numbers (not `null`), and `sampleDataPlans` / `sampleCablePlans` show real plans with prices.
   - `examPins` lists WAEC/NECO if the provider offers them (otherwise Exam PINs stay "Coming soon").
   - Read any `warnings` it shows.
   If something is wrong, copy the whole output and send it to me, or set the override in Render (`ARRIFQU_NETWORK_IDS`, `ARRIFQU_CABLE_IDS`,
   `ARRIFQU_DISCO_IDS`, see `.env.example`). If orders for electricity are rejected because of `MeterType`, set `ARRIFQU_METERTYPE_STYLE=name`.
6. Buy ₦100 airtime to your own number, then one small data plan, then (if you plan to sell them) one small electricity/cable purchase, and confirm each works.

**Things this type of provider commonly does (check with Arrifqubundle support):**
- **Account type "API".** Some providers allow only 1 purchase per minute on normal accounts. If customers see "Too many orders at once", ask support to set your account to API.
- **Allowed-IP lock.** If you saved an allowed IP in your provider account, purchases from any other IP are refused. Either remove the lock or add your Render outbound IPs.
- **Price list.** The plan prices the API lists may be the standard prices, not your reseller price. Compare with what your wallet is actually charged
  (each order stores the provider's charge) and set your Pricing markup in Admin accordingly.
- **Phone numbers** are sent in the 11-digit format (08031234567); `+234...` numbers customers type are converted automatically.

**Slow orders:** if the provider takes long to answer, the order shows "processing" and the money is held. The server re-checks it every
2 minutes (data orders can be found again by their reference even after a timeout) and refunds only if Arrifqubundle confirms it failed. If one stays stuck (for example the provider was unreachable),
open Admin -> **Transactions** and use **Mark paid** or **Refund** on that row after checking the Arrifqubundle transaction history.

**Seeing the provider balance:** Admin panel -> **Overview** shows your live Arrifqubundle wallet balance (with Refresh, an *Open provider dashboard* button,
and a red warning below `PROVIDER_LOW_BALANCE_ALERT`). Admins also see it at the top of their normal dashboard.

---

## Part 5a: Asbify (main payment gateway)

Asbify gives customers three ways to pay by bank transfer:

- **Checkout:** at checkout or on Fund wallet, the customer pays into a one-time account shown in a popup.
- **Permanent accounts:** every customer gets their own Palmpay / Paga / Safe Haven account number. Any transfer into it is added to their wallet automatically (minus the fee you set, if any).
- Both are confirmed by Asbify's webhook.

1. In the Asbify merchant dashboard, copy your **public key** and **secret key**.
2. On Render, set `ASBIFY_PUBLIC_KEY`, `ASBIFY_SECRET_KEY` and `API_PUBLIC_URL` (your backend address, e.g. `https://almubarak-backend.onrender.com`). Redeploy.
3. In Asbify, set the webhook URL to `https://<your backend>/api/webhooks/asbify`. (The admin panel's **Payment methods** page shows the exact URL.) Permanent accounts are also given this URL automatically.
4. In the admin panel, open **Payment methods** and choose which methods and which banks customers see.
5. Test: fund ₦100 with the Asbify checkout, then send ₦100 to your own permanent account. Both should appear in your history within a minute.

**Security note:** Asbify's webhook only carries a fixed signature (the MD5 of your secret key), not a signature of each message. Checkout payments are always re-checked with Asbify before anything is credited. Permanent-account deposits cannot be re-checked (Asbify has no lookup for them), so they are only credited when the account number and reference match an account this site created. Never share your secret key, and compare your Asbify dashboard with the admin panel regularly.

## Part 5b: Manual bank funding (optional)

Customers transfer to your own bank account, then press **Send notice**. You check your bank and approve or reject it under **Manual funding** in the admin panel; approving adds the money to their wallet. Add your accounts and the notes customers see under **Payment methods**. It is off until you switch it on.

## Part 6: Flutterwave (customer payments)

### 6a. Test mode first
1. Sign up at https://flutterwave.com and open the dashboard. Switch to **Test mode**.
2. **Settings** -> **API Keys**: copy the **test** Secret Key (`FLWSECK_TEST-...`) and Public Key into Render (`FLW_SECRET_KEY`, `FLW_PUBLIC_KEY`).
3. **Settings** -> **Webhooks**: set **URL** to `https://YOUR-RENDER-URL/api/webhooks/flutterwave`
   and **Secret hash** to the *same* value as `FLW_SECRET_HASH` in Render. Save.
   (The webhook credits wallets even if a customer closes the tab right after paying.)
4. Test with Flutterwave's test card from their docs (card `5531 8866 5214 2950`, expiry `09/32`, CVV `564`, PIN `3310`, OTP `12345`).

### 6b. Go live
1. Complete Flutterwave's business verification (KYC) so you can switch off test mode.
2. Copy the **live** keys into Render. Re-save the webhook URL + secret hash in **live** mode (test and live have separate settings).
3. **Withdrawals need no Flutterwave setup.** Customers request them and you pay them by hand (from your bank app or the Flutterwave dashboard), then mark
   them paid in Admin > Withdrawals. Each step emails the customer and the admins. You do not need payout/transfer access or IP whitelisting for this.
4. Check who pays the processing fee (Flutterwave's fee settings). Funding credits customers the exact amount they entered.

---

## Part 7: Admin account and pricing
1. Set `ADMIN_EMAIL` in Render, then **register with that exact email** on the website. The very first account is also made admin automatically.
2. Verify the email from the link you receive, then log in. You'll see the **Admin panel** in the sidebar.
3. Admin -> **Pricing & markup**: set your profit margins (airtime %, data %, electricity %, cable %, exam flat fee).
   All prices are calculated on the server, and customers see the final price before they confirm.

---

## Part 7a: Emails customers and admins receive

Every email uses the same Elmubarak branding (logo, green and gold, clear details table) and is sent through Resend from `no-reply@elmubarak.com.ng`.

**Customers get an email when:** an order succeeds, fails or is still processing (airtime, data, electricity with the token, cable, exam PIN), a payment or wallet top-up
is received or fails, a withdrawal is requested/paid/fails, money is sent or received, an airtime-to-cash request is received/approved/rejected, an admin changes their wallet or
suspends/reactivates their account, they verify their email with the 6-digit sign-up code (then a welcome email), **every time they log in** (time, device, IP and a "this wasn't me" button), their password changes,
or there are repeated failed login attempts on their account.

**Admins get an email when:** the provider refuses the server (IP lock) or the API key, the provider wallet is low (checked every 20 minutes), 5+ orders fail within 10 minutes,
orders are stuck for 30+ minutes, someone repeatedly guesses a customer's password, a payment webhook is rejected, a withdrawal or airtime-to-cash request needs review, or an admin
adjusts a wallet, grants/removes admin access, suspends an account, changes pricing or turns maintenance mode on/off. The same problem is never emailed more than once every 30 minutes to a few hours.

Alerts go to every admin account, or only to `ADMIN_ALERT_EMAIL` if you set it (comma separated).
In **Admin panel > Services & plans > Site** you can switch customer order emails, login emails and admin alerts on or off separately.

Emails only leave the server when `RESEND_API_KEY` is set and `elmubarak.com.ng` is verified in Resend (Part 4). Until then they are only printed in the server log.

**The app download badge** on the homepage can be switched on/off (and its link changed) in the same Site box. When it is off, the badge and the "Take Elmubarak with you" section disappear for everyone.

---

## Part 7b: The admin panel (what each page does)

Open **Admin panel** from the sidebar (admins only).

| Page | What you can do |
|---|---|
| **Overview** | Live provider balance (with low-balance warning), orders needing attention, sales and estimated profit (today / 7 / 30 days), 14-day chart, sales by service, customer count and total money held in wallets |
| **Transactions** | Search by reference, customer name, email or phone. Filter by type, status and dates. Click a row for full details (provider charge, profit, token). Export to CSV. **Mark paid / Refund** for orders stuck on processing |
| **Users** | Search customers, see their orders and spending, **adjust wallet**, **suspend / reactivate**, make or remove admins |
| **Services & plans** | Turn off whole services (airtime, data, electricity, cable, exam PINs, funding, transfers, withdrawals, airtime-to-cash), individual networks, plan types (e.g. MTN > Gifting), single data plans, electricity companies, cable providers and packages. **Maintenance mode** and a **notice banner** for all customers. Anything switched off disappears from the customer's dashboard within a minute |
| **Flutterwave transactions** | Reads Flutterwave's OWN transaction list live (same as their dashboard), for the dates you choose. All statistics (total successful, average, fees, failed, pending, success rate, by method) are calculated from those Flutterwave transactions. Also shows your Flutterwave balance, and an **On website** column (Credited / Not credited yet / Not from this website) with a **Credit now** button for payments Flutterwave received but the website has not credited. Search, filters, CSV export |
| **Airtime to cash setup** | The number customers send airtime to, per network (empty = that network is not offered), and the payout rate. Customer flow: choose line, amount, see payout, Proceed, see your number, send, tick "I have sent the airtime", place request; you are emailed with the details |
| **Refresh prices** (Overview, and above the price lists) | Makes the website forget the supplier prices it remembered and read them again with your current account type (needed after the supplier moves your account, for example to the API plan). The price lists say which price field is in use |
| **Pricing & markup** | Your markups, plus collapsible price lists (airtime, data per network, cable per provider, electricity, exam PINs) showing supplier IDs, supplier price, your website price and profit |
| **Withdrawals** | Customers request a withdrawal and the money is held from their wallet. You see the bank details (with a Copy button), send the money yourself, then click **Mark paid** (add your payment reference) or **Reject** (refunds the wallet). **Start processing** is optional and tells the customer it is on its way. Customer and admins are emailed at every step, and the customer sees the status under Withdraw |
| **Airtime to cash** | Review each request, confirm the airtime arrived, then **Approve** or **Reject**. The automatic option is OFF (it is not connected to any provider) |
| **Send a notice** | Type a title and message (optional button), choose all customers or one customer, and pick email, popup or both. Customers get the email (with your branding) and a popup the next time they open their dashboard. Past notices stay under "Notices" in their menu. **Send a test to me first.** Shows how many were emailed and popped up |
| **Activity log** | Every login, failed login, order, payment, admin action and provider problem, searchable, with the provider's raw reply on order entries. Exports to CSV. Kept 90 days |
| **System check** | Shows which settings are missing (email key, Flutterwave hash, provider key, wrong FRONTEND_URL, etc.) and the exact webhook URL to paste into Flutterwave |

**Exam PINs and automatic airtime-to-cash are OFF by default.** Automatic airtime-to-cash is not connected to any verification provider, so it stays off (customers only see the manual review option).

**Exam PINs are OFF by default.** Arrifqubundle's catalogue lists WAEC/NECO, but the purchase call for PINs hasn't been confirmed. Turn them on under *Services & plans*
only after buying one cheap PIN yourself and checking it arrives (the Activity log shows the provider's reply).

**How customers pay now:** at checkout they choose **Wallet** (greyed out if the balance is too low) or **Card / bank transfer / USSD (Flutterwave)**. A Flutterwave
payment is credited to their wallet and the order runs straight away. If the order itself fails, the money stays in their wallet.

---

## Part 8: Test everything (do this before real money)

**Stage A: mock (`PROVIDER_MODE=mock`):**
- [ ] Admin -> System check: everything green (in mock mode some items are expected to show as missing).
- [ ] Admin -> Services & plans: switch MTN data plan type off, confirm it disappears from the customer's data page, switch it back on.
- [ ] At checkout with a small balance the Wallet option is greyed out and Flutterwave is selected.
- [ ] Register -> the sign-up window shows six boxes -> type the 6-digit code from the email (or paste it) -> you are signed in on the same page and taken to the dashboard. (In mock/no-key mode the code is printed in the server log.) Wrong code shows how many tries are left; after 5 wrong tries ask for a new code.
- [ ] Log in before verifying -> the same six-box window opens and a fresh code is sent.
- [ ] "Forgot password?" -> reset link -> new password -> log in. Eye icons work on every password field.
- [ ] Fund wallet, buy airtime/data/electricity/cable/exam. Receipt appears each time.
- [ ] Phone `00000000000` simulates a failure (wallet refunded); `11111111111` simulates a slow "processing" order.

**Stage B: real provider + Flutterwave test keys (`PROVIDER_MODE=live`):**
- [ ] Real 6-digit sign-up code email arrives from `no-reply@elmubarak.com.ng` (check spam once).
- [ ] Fund wallet with the test card -> redirected back -> balance credited.
- [ ] Provider check shows the right balance and IDs (Part 5, step 5).
- [ ] Buy ₦100 airtime and a small data plan; meter/smartcard verification returns the customer name.
- [ ] Admin Overview shows your Arrifqubundle balance.

**Stage C: production:** switch to Flutterwave live keys (Part 6b), then do one small real funding, and request one small withdrawal yourself and pay it by hand, before announcing.

---

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Sign-up code never arrives | Same as the next line (Resend domain / key). The customer can tap **Resend code** after 60 seconds. Codes last 10 minutes and allow 5 tries |
| Emails never arrive | Resend domain not **Verified** yet; wrong `RESEND_API_KEY`; check Render logs for "Resend error"; check spam |
| Verification link goes to wrong site, or System check shows "Website address" in red | `FRONTEND_URL` holds more than one address. Set it to exactly `https://elmubarak.com.ng` (one address, no comma, no spaces, no trailing slash). Several addresses belong only in `CLIENT_ORIGIN` |
| Customers are logged out by themselves | By design: everyone is logged out after 15 minutes without clicking, typing or scrolling (a warning shows in the last minute) |
| Browser shows CORS error | `CLIENT_ORIGIN` missing `https://elmubarak.com.ng` (and `www`) |
| "Could not reach the server" | `API_BASE_URL` in `js/config.js` wrong, or Render is waking up (free tier) |
| Admin balance card says the provider rejected the key | Wrong or regenerated `ARRIFQU_API_KEY`, or the token has a stray space |
| Balance card says it could not find the balance | Run **Provider check** and send me the output so I can map the field |
| Customer gets "service temporarily unavailable" for one network/disco | That ID is missing/wrong: run **Provider check**, fix with the ARRIFQU_*_IDS overrides |
| Paid on Flutterwave but wallet not credited | Webhook URL/secret hash mismatch; wait a minute and refresh (the app also re-verifies); check logs |
| Customers cannot see Withdraw or the bank-account settings | The Withdrawals checkbox is switched off in Admin > Services & plans |
| A withdrawal request is waiting | Admin > Withdrawals: send the money, then Mark paid (or Reject to refund) |
| Orders stuck on "processing" | Normal for a few minutes; they settle automatically. Still stuck after ~30 min: check Arrifqubundle's transaction history, then use **Mark paid** / **Refund** in Admin -> Transactions |
| Customers see "service temporarily unavailable" everywhere | Your Arrifqubundle wallet is empty. Top it up |

## Security checklist before launch
- `JWT_SECRET` is long and random; `.env` is never committed to GitHub.
- `CLIENT_ORIGIN` lists only your real domains.
- Keys in Render are **live** keys only after testing is complete; never paste keys, tokens or API documentation containing them into chats, screenshots or repositories.
- Keep Render, Atlas, Resend, Arrifqubundle and Flutterwave logins protected with 2-factor authentication.


---

## Notes on PINs and tokens
Electricity tokens and exam PINs are stored with the transaction, so customers can always find them again under **History** (filter *PINs & tokens*, then *View PIN / token*). Admins can see them in Transactions details, so treat them as private.


---

## Part 9: Going live: clear all test data

Do this ONCE, before real customers use the website. It removes every test transaction, order, payment record, withdrawal, airtime-to-cash request, notice and activity-log entry, and sets wallet balances back to zero. It keeps admin accounts, pricing, service switches and the airtime-to-cash numbers. **It cannot be undone**, so it saves a backup file first.

Run it from your own computer (Render's free plan has no shell):

1. Install Node.js, open a terminal in the backend folder (`almubarak-backend-main`) and run `npm install`.
2. Create a file called `.env` in that folder containing one line: `MONGODB_URI=` followed by the same connection string your Render server uses. (MongoDB Atlas > Network Access must allow your computer, or `0.0.0.0/0`.)
3. **Dry run** (changes nothing, shows what would be removed and how much money customers currently hold):
   `node scripts/reset-for-launch.js`
4. If everything on the list is test data, run it for real:
   `node scripts/reset-for-launch.js --confirm=RESET`
   Add `--delete-customers` to also delete every non-admin account (your test customers). Add `--keep-logs` to keep the activity log.
5. A backup is written to the `backups` folder. Keep it private and delete it later.
6. In the admin panel, open Overview and Transactions to confirm they are empty. Switch to live keys, then make one small real purchase.

Before you run step 4, make sure no real customer money is in the wallets. The dry run prints the total in customer wallets.


---

## Notes: supplier prices and account type
Supplier prices come from the supplier's own lists for **your account** (data plans, cable packages and exam PINs). They are remembered for about 2 minutes. After the supplier changes your account type (for example from TopUser to API) or changes prices, press **Refresh prices** in the admin panel (Overview, or above the price lists in Pricing). The price lists show which price field is being used for your account type. If a price still differs from the supplier's website, open **Provider check** and send the "priceBasis" and "samplePlanPriceFields" parts to your developer.

## Support contact
The customer support WhatsApp number is **+234 814 727 2610**. It is used by the floating WhatsApp button on the website pages, the WhatsApp icon in the footer, and every email. To change it, replace `2348147272610` in the frontend HTML files and in `services/email.js` (the `WHATSAPP` line).
