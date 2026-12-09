# Handoff: fix Google sign-in, and install the Smile & Wave Meet add-on for voltcapital.asia

You are driving Ty's own computer (browser and, where needed, Google Cloud
Shell in the browser). Do the three jobs below in order and report back with the
results listed at the end. Don't touch any other Google Cloud project, don't
publish anything publicly, and don't submit anything for Google review.

Ty's Google accounts, all usually signed in to the same browser:

| Account | What it owns |
|---|---|
| `wildpoppyclub@gmail.com` | Cloud project **n8n experiments 3** (number `1021267606448`), which holds the OAuth client `1021267606448-uefpd00i50383g7aoq9bqivtg8m5vr7b.apps.googleusercontent.com` that every Smile & Wave sign-in uses |
| `ty@wildpoppy.ai` | Cloud project `smile-and-wave-wp-11230` (number `15879350240`): the Meet add-on, published **privately** to wildpoppy.ai. It works. **Leave it alone.** |
| `ty@voltcapital.asia` | Nothing yet. Job 2 creates its own copy of the add-on here. |

**With several accounts signed in, add `authuser=<the account>` to every Google
URL** (Cloud Console, Cloud Shell, Marketplace, Meet). Without it Google picks
the wrong account and you get empty pages, 400s or "permission denied".

---

## Job 1: let any Google account sign in (about 1 minute)

**Symptom:** in the Meet side panel, **Sign in with Google** shows "Access
blocked: wildpoppyclub.github.io has not completed the Google verification
process … Error 403: access_denied". The OAuth client's project is in
**Testing**, so only listed test users can sign in.

1. Open https://console.cloud.google.com/auth/audience?authuser=wildpoppyclub@gmail.com
2. In the project picker at the top, choose **n8n experiments 3**. Check that the
   page's *Clients* section, or https://console.cloud.google.com/auth/clients?authuser=wildpoppyclub@gmail.com,
   lists the client ID starting `1021267606448-uefpd00i…`. If it doesn't, stop
   and report.
3. Under **Publishing status**, if it says *Testing*, click **Publish app** ▸
   **Confirm**. If it already says *In production*, leave it.
4. Don't click "Prepare for verification" and don't change scopes, branding or
   clients.

Expected: *Publishing status: In production*. Google allows 100 users while the
app is unverified, and each person sees the "Google hasn't verified this app"
screen once (Advanced ▸ Go to …).

---

## Job 2: a private copy of the add-on for voltcapital.asia (about 5 minutes)

A private Marketplace add-on only reaches one Workspace organization, so Volt
gets its own, from a project **inside the voltcapital.asia organization**. A
project owned by a personal @gmail.com account does **not** work: Workspace
users get "Add-ons owned by users outside of your organization may not be
installed", and personal accounts see an empty Add-ons tab.

### 2a. Project, APIs and deployment (Cloud Shell)

1. Open https://shell.cloud.google.com/?authuser=ty@voltcapital.asia and wait for
   the terminal. If it asks to authorize, click **Authorize**.
2. Check the account: `gcloud config get account` must print
   `ty@voltcapital.asia`. If it doesn't, run `gcloud config set account ty@voltcapital.asia`.
3. Paste this as one line and press Enter:

```
P=saw-volt-$RANDOM && gcloud projects create $P --name="Smile and Wave" && gcloud config set project $P && gcloud services enable gsuiteaddons.googleapis.com appsmarket-component.googleapis.com && N=$(gcloud projects describe $P --format='value(projectNumber)') && (git clone -q -b ccr-f101b33a-estixi https://github.com/wildpoppyclub/Smile-and-wave ~/saw 2>/dev/null; cd ~/saw && git pull -q && node scripts/deploy-meet-addon.mjs --project $N) && echo "DONE: project $P, number $N"
```

4. It should end with `Created projects/<number>/deployments/smile_and_wave_meet,
   and installed it for your account.` and then `DONE: project saw-volt-…, number …`.
   **Write down the project ID and number.**

If `gcloud projects create` fails:
- **Permission denied / no organization:** the voltcapital.asia Workspace may not
  let users create projects. Report the exact error.
- **"oauthScopes": null rejected:** that field must be left out. The repo's
  `meet/deployment.json` has none, so this shouldn't happen.
- Don't fall back to a project under a different account.

The deploy script puts the project number in the side panel's URL
(`…/meet/side-panel.html?sawProject=<number>`). The page passes that number to
Meet. If it doesn't match the project that owns the deployment, the panel hangs
on "Loading Smile & Wave".

### 2b. Marketplace SDK: App Configuration (Cloud Console)

Open
`https://console.cloud.google.com/apis/api/appsmarket-component.googleapis.com/googleapps_sdk?project=<project ID from 2a>&authuser=ty@voltcapital.asia`
and check that the project picker shows the `saw-volt-…` project. Then open the
**App Configuration** tab and set:

| Field | Value |
|---|---|
| App visibility | **Private** (voltcapital.asia only). This can't be changed later. |
| Installation settings | **Individual + admin install** |
| App integration | tick **Google Workspace add-on** ▸ **Deploy using cloud deployment resource** ▸ choose **smile_and_wave_meet** |
| OAuth scopes | `openid`, `https://www.googleapis.com/auth/userinfo.email`, `https://www.googleapis.com/auth/userinfo.profile`, `https://www.googleapis.com/auth/drive.file` (per-file access: followers hand each call's doc over in Google's file picker) |
| Developer name | Volt Capital Asia |
| Developer website | https://github.com/wildpoppyclub/Smile-and-wave |
| Developer email | ty@voltcapital.asia |

Click **Save**. If a field refuses a value, report the field and the exact message.

### 2c. Store Listing, then publish privately

**Store Listing** tab:

| Field | Value |
|---|---|
| App name | Smile & Wave |
| Short description | Live notes, transcript and business map of your call, inside Meet. |
| Detailed description | Follow a call inside Google Meet: its live AI notes, transcript, comments, team notes and enterprise map (value streams, capabilities, organization), and ask the map to change as you talk. The host runs the Smile & Wave desktop app or Chrome extension to listen to the call; everyone else follows here. Each person signs in with their own Google account; there is no Smile & Wave server. |
| Category | Productivity (or Business tools) |
| Icons | from https://wildpoppyclub.github.io/Smile-and-wave/icons/icon128.png. Upload as 128×128 and, if asked, a 32×32 version (resize it). |
| Screenshots | any of https://github.com/wildpoppyclub/Smile-and-wave/tree/HEAD/docs/store (1280×800) |
| Terms of service, privacy policy, support URLs | https://github.com/wildpoppyclub/Smile-and-wave/blob/HEAD/docs/privacy.md (and https://github.com/wildpoppyclub/Smile-and-wave/issues for support, if it takes a separate one) |

Click **Publish**. For a private app this is immediate: no Google review. Copy
the listing URL it shows (`https://workspace.google.com/marketplace/app/…/<number>`).

### 2d. Install and check in Meet

1. Open the listing URL with `?authuser=ty@voltcapital.asia` ▸ **Install** ▸ allow.
2. Open https://meet.google.com/new?authuser=ty@voltcapital.asia ▸ join ▸
   **Meeting tools** (the nine dots, bottom right) ▸ **Add-ons**. **Smile & Wave**
   should be listed. Open it.
3. The side panel should load to "Not listening / No call to follow yet". If it
   hangs on "Loading Smile & Wave", the project number in the URL doesn't match:
   report it.
4. Click **Follow a shared call** ▸ **Sign in with Google**, and sign in as
   ty@voltcapital.asia. Expect Google's "hasn't verified this app" screen ▸
   **Advanced** ▸ **Go to wildpoppyclub.github.io** ▸ allow. After that the
   dialog asks for the call's Google Doc link. That's success; there's no call to
   paste yet.

---

## Job 3: check sign-in works for wildpoppy.ai too

1. Open https://meet.google.com/new?authuser=ty@wildpoppy.ai ▸ Meeting tools ▸
   Add-ons ▸ **Smile & Wave** ▸ **Follow a shared call** ▸ **Sign in with Google**
   as ty@wildpoppy.ai.
2. Expected: the "unverified app" screen, then signed in, now that Job 1 is done.
   Before Job 1 this showed "Access blocked".

---

## Report back

- Job 1: publishing status before and after.
- Job 2: Volt project ID and number, the Marketplace listing URL, and whether
  Smile & Wave shows in Meet ▸ Add-ons for ty@voltcapital.asia.
- Jobs 2d and 3: whether Sign in with Google worked in the side panel, with a
  screenshot of anything else.
- Any error, exactly as shown, with the step it happened at.

Also keep in mind:
- Pop-ups: if the sign-in window doesn't open, allow pop-ups for meet.google.com.
- Brave can block Google's sign-in window or third-party cookies in the Meet
  panel. If sign-in fails only in Brave, try Chrome.
- The project's own OAuth consent screen (in the Volt project) isn't used by
  sign-in: sign-in goes through the n8n experiments 3 client from Job 1. Don't
  create a new OAuth client.
