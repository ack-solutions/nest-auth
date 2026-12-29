/**
 * Passkeys, end to end, in a real browser.
 *
 * Drives the example React app against the example Nest backend in headless
 * Chromium, using Chrome's own virtual authenticator (DevTools protocol), so no
 * fingerprint is needed. No dependencies: Node 22+ (global fetch / WebSocket).
 *
 * Run (with both example apps started; see apps/example-nest/README.md, "Passkeys"):
 *
 *   CHROME_PATH="/path/to/chrome" pnpm --filter example-react test:passkeys
 *
 * Environment:
 *   CHROME_PATH  Chrome / Chromium binary (required)
 *   APP_URL      default http://localhost:4200
 *   API_URL      default http://localhost:3333/api
 *
 * It only creates throwaway accounts (random addresses under @passkey-e2e.test)
 * in a fresh temporary browser profile: no saved logins, no autofill.
 */
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = process.env.CHROME_PATH;
const APP = (process.env.APP_URL || 'http://localhost:4200').replace(/\/$/, '');
const API = (process.env.API_URL || 'http://localhost:3333/api').replace(/\/$/, '');
if (!CHROME) {
  console.error('Set CHROME_PATH to a Chrome / Chromium binary.');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

// ── Throwaway accounts, created through the API ──────────────────────────────
const run = randomBytes(4).toString('hex');
const account = (name) => ({ email: `${name}-${run}@passkey-e2e.test`, password: `${randomBytes(12).toString('base64url')}aA1!` });
const alice = account('alice');
const bob = account('bob');
async function api(path, { method = 'GET', body, token } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = {};
  try { json = await res.json(); } catch { /* empty body */ }
  return { status: res.status, body: json };
}
const tokenOf = (body) => body?.accessToken ?? body?.tokens?.accessToken;
const apiLogin = async (who) => tokenOf((await api('/auth/login', { method: 'POST', body: { providerName: 'email', credentials: who } })).body);

// ── Browser over the DevTools protocol ───────────────────────────────────────
const profile = mkdtempSync(join(tmpdir(), 'passkey-e2e-'));
const port = 9400 + Math.floor(Math.random() * 400);
const chrome = spawn(CHROME, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--headless=new', '--no-first-run', '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
let ws; let seq = 0;
const pending = new Map();
const calls = []; // { status, path } of every auth API response
const sent = new Map(); // requestId -> { path, postData, authorization }
let lastVerify = null;

async function connect() {
  for (let i = 0; i < 60 && !ws; i++) {
    try {
      const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page');
      if (page) ws = new WebSocket(page.webSocketDebuggerUrl);
    } catch { await sleep(200); }
  }
  if (!ws) throw new Error('Chrome did not start');
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
    }
    if (msg.method === 'Network.requestWillBeSent' && msg.params.request.url.startsWith(API)) {
      const path = msg.params.request.url.slice(API.length);
      const entry = { path, postData: msg.params.request.postData, authorization: msg.params.request.headers.Authorization ?? msg.params.request.headers.authorization };
      sent.set(msg.params.requestId, entry);
      if (path === '/auth/passkey/login/verify' && entry.postData) lastVerify = entry.postData;
    }
    if (msg.method === 'Network.responseReceived' && msg.params.response.url.startsWith(API) && msg.params.type !== 'Preflight') {
      calls.push({ status: msg.params.response.status, path: msg.params.response.url.slice(API.length) });
    }
  };
}
const cdp = (method, params = {}) => new Promise((res, rej) => { const n = ++seq; pending.set(n, { res, rej }); ws.send(JSON.stringify({ id: n, method, params })); });
const js = async (expression) => {
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'evaluation failed');
  return r.result.value;
};
const waitFor = async (expression, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const v = await js(expression); if (v) return v; } catch { /* navigating */ }
    await sleep(150);
  }
  return null;
};
const goto = async (path) => { await cdp('Page.navigate', { url: `${APP}${path}` }); await sleep(700); };
// React-controlled inputs need the native value setter plus an input event.
const fill = (selector, value) => js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
const click = (expr) => js(`(() => { const el = ${expr}; if (!el) return false; el.click(); return true; })()`);
const testId = (id) => `document.querySelector('[data-testid=${id}]')`;
const signOutLocally = async () => { await cdp('Network.clearBrowserCookies'); await js('localStorage.clear(); sessionStorage.clear(); true'); };
const lastCall = (path) => [...calls].reverse().find((c) => c.path === path);
const latestToken = () => [...sent.values()].reverse().find((r) => r.authorization)?.authorization?.replace(/^Bearer /, '');

async function passwordSignIn(who) {
  await goto('/login');
  await waitFor(`!!document.querySelector('input[type=email]')`);
  await fill('input[type=email]', who.email);
  await fill('input[type=password]', who.password);
  await click(`document.querySelector('form button[type=submit]')`);
  return !!(await waitFor(`location.pathname === '/dashboard'`));
}
async function openPasskeysTab() {
  await goto('/security');
  await waitFor(`Array.from(document.querySelectorAll('button')).some((b) => b.textContent.trim() === 'Passkeys')`);
  await click(`Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Passkeys')`);
  return waitFor(`!!${testId('passkey-add')} && (!!${testId('passkey-list')} || !!${testId('passkey-empty')})`);
}
const listedLabels = () => js(`Array.from(document.querySelectorAll('[data-testid=passkey-list] li')).map((li) => li.querySelector('.MuiListItemText-primary')?.textContent)`);
async function addPasskey(label) {
  await fill('input[placeholder="MacBook"]', label);
  await click(testId('passkey-add'));
}
async function passkeySignIn() {
  await signOutLocally();
  await goto('/login');
  await waitFor(`!!${testId('passkey-login')}`);
  const before = calls.length;
  await click(testId('passkey-login'));
  const reached = !!(await waitFor(`location.pathname === '/dashboard'`, 8000));
  return { reached, verify: calls.slice(before).find((c) => c.path === '/auth/passkey/login/verify') };
}
const signedInAs = (who) => waitFor(`document.body.textContent.includes(${JSON.stringify(who.email)})`, 5000);

// One virtual authenticator at a time, like one device at a time.
let authenticatorId;
async function newAuthenticator() {
  if (authenticatorId) await cdp('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
  ({ authenticatorId } = await cdp('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  }));
}
const exportCredentials = async () => (await cdp('WebAuthn.getCredentials', { authenticatorId })).credentials;
async function deviceWith(credentials) {
  await newAuthenticator();
  for (const credential of credentials) await cdp('WebAuthn.addCredential', { authenticatorId, credential });
}

let failed = 1;
try {
  // Accounts first, through the API.
  const a = await api('/auth/signup', { method: 'POST', body: alice });
  const b = await api('/auth/signup', { method: 'POST', body: bob });
  if (a.status >= 300 || b.status >= 300) throw new Error(`could not create test accounts: ${a.status} ${JSON.stringify(a.body)}`);

  await connect();
  await cdp('Page.enable'); await cdp('Runtime.enable'); await cdp('Network.enable'); await cdp('WebAuthn.enable');
  console.log(`Browser: ${(await cdp('Browser.getVersion')).product}   App: ${APP}   API: ${API}\n`);

  // ── 1. Register ────────────────────────────────────────────────────────────
  await newAuthenticator();
  check('the login page offers "Sign in with a passkey"', (await goto('/login'), await waitFor(`!!${testId('passkey-login')}`)));
  check('password sign-in works (existing method untouched)', await passwordSignIn(alice));
  check('a new account has no passkeys', (await openPasskeysTab()) && (await js(`!!${testId('passkey-empty')}`)));

  await addPasskey('Laptop');
  await waitFor(`${testId('passkey-list')}?.textContent.includes('Laptop')`);
  const laptop = await exportCredentials();
  check('a passkey is registered and listed', (await listedLabels())?.includes('Laptop') && laptop.length === 1 && laptop[0].isResidentCredential, 'discoverable credential on the device');

  // The same device again: the browser itself refuses (it is excluded).
  const beforeDup = calls.length;
  await addPasskey('Laptop again');
  await waitFor(`!!${testId('passkey-error')}`, 6000);
  check('the same device cannot be registered twice', (await listedLabels())?.length === 1 && !calls.slice(beforeDup).some((c) => c.path === '/auth/passkey/register/verify' && c.status === 200));

  // ── 2. A second passkey, on a second device ────────────────────────────────
  await newAuthenticator();
  await openPasskeysTab();
  await addPasskey('Phone');
  await waitFor(`${testId('passkey-list')}?.textContent.includes('Phone')`);
  const phone = await exportCredentials();
  check('a second passkey can be added (multiple per account)', JSON.stringify((await listedLabels())?.sort()) === JSON.stringify(['Laptop', 'Phone']));

  // ── 3. Sign in with each ───────────────────────────────────────────────────
  let res = await passkeySignIn();
  check('sign-in with the second passkey: no email, no password', res.reached && (await signedInAs(alice)), `verify ${res.verify?.status}`);
  let phoneNow = await exportCredentials(); // the device as it is now (its signature counter moved)

  await deviceWith(laptop);
  res = await passkeySignIn();
  check('sign-in with the first passkey works too', res.reached && (await signedInAs(alice)));
  res = await passkeySignIn();
  check('signing in again works (signature counter moves on)', res.reached);
  const laptopNow = await exportCredentials();

  // A copy of the key taken earlier has an older signature counter: a clone.
  await deviceWith(laptop);
  await cdp('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled: true }).catch(() => undefined);
  const stale = laptop[0].signCount;
  res = await passkeySignIn();
  check('a copy of a key with an older signature counter is refused (clone detection)', !res.reached && res.verify?.status === 401, `copy counter ${stale}, real key at ${laptopNow[0].signCount}`);
  await deviceWith(laptopNow);
  res = await passkeySignIn();
  check('...while the real key keeps working', res.reached);
  const laptopLive = await exportCredentials();

  // ── 4. A challenge cannot be reused ────────────────────────────────────────
  const replay = await api('/auth/passkey/login/verify', { method: 'POST', body: JSON.parse(lastVerify) });
  check('replaying a captured sign-in answer is refused', replay.status === 400 && replay.body.code === 'PASSKEY_CHALLENGE_INVALID', `${replay.status} ${replay.body.code}`);

  // ── 5. Account isolation ───────────────────────────────────────────────────
  const aliceToken = await apiLogin(alice);
  const bobToken = await apiLogin(bob);
  const alicePasskeys = (await api('/auth/passkeys', { token: aliceToken })).body;
  const bobList = await api('/auth/passkeys', { token: bobToken });
  const bobDelete = await api(`/auth/passkeys/${alicePasskeys[0].id}`, { method: 'DELETE', token: bobToken });
  const bobRename = await api(`/auth/passkeys/${alicePasskeys[0].id}`, { method: 'PATCH', token: bobToken, body: { label: 'mine now' } });
  check("another account cannot see, rename or remove someone's passkeys",
    bobList.body.length === 0 && bobDelete.status === 404 && bobRename.status === 404 && (await api('/auth/passkeys', { token: aliceToken })).body.length === 2,
    `list ${bobList.body.length}, delete ${bobDelete.status}, rename ${bobRename.status}`);

  await signOutLocally();
  check('the other account signs in with its password and sees no passkeys', (await passwordSignIn(bob)) && (await openPasskeysTab()) && (await js(`!!${testId('passkey-empty')}`)));
  // Bob's session, Alice's device: registering from it adds a passkey for Bob, never touches Alice.
  await newAuthenticator();
  await addPasskey('Bob key');
  await waitFor(`${testId('passkey-list')}?.textContent.includes('Bob key')`);
  res = await passkeySignIn();
  check("each passkey signs in to its own account only", res.reached && (await signedInAs(bob)) && !(await js(`document.body.textContent.includes(${JSON.stringify(alice.email)})`)));

  // ── 6. Cancelled prompt, then the password still works ─────────────────────
  await signOutLocally();
  await cdp('WebAuthn.removeVirtualAuthenticator', { authenticatorId }); authenticatorId = undefined;
  await goto('/login');
  await waitFor(`!!${testId('passkey-login')}`);
  const beforeCancel = calls.length;
  await click(testId('passkey-login'));
  await sleep(1500);
  await cdp('Page.navigate', { url: `${APP}/login` }); // leaving the page dismisses the prompt, like pressing Cancel
  await sleep(900);
  const afterCancel = calls.slice(beforeCancel);
  check('a dismissed passkey prompt signs nobody in', (await js('location.pathname')) === '/login' && !afterCancel.some((c) => c.path === '/auth/passkey/login/verify'));
  check('password sign-in still works after a dismissed passkey prompt', (await passwordSignIn(alice)) && (await signedInAs(alice)));

  // A device with no passkey for this site: the browser has nothing to offer.
  await newAuthenticator();
  res = await passkeySignIn();
  check('a device without a passkey for this site cannot sign in', !res.reached && !res.verify && (await js('location.pathname')) === '/login');

  // A passkey the server does not know.
  const stranger = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  await deviceWith([{ credentialId: randomBytes(32).toString('base64'), isResidentCredential: true, rpId: new URL(APP).hostname, privateKey: stranger, userHandle: Buffer.from('nobody').toString('base64'), signCount: 0 }]);
  res = await passkeySignIn();
  check('a passkey the server does not know is refused', !res.reached && res.verify?.status === 401, `verify ${res.verify?.status}`);
  check('...and the page shows an error', await waitFor(`!!document.querySelector('.MuiAlert-root')`, 4000));

  // ── 7. Removal ─────────────────────────────────────────────────────────────
  // A fresh passkey session right before the removal, so nothing but the
  // removal can explain it ending (the example app keeps 5 sessions per user).
  await deviceWith(phoneNow);
  res = await passkeySignIn();
  const phoneSessionToken = latestToken();
  phoneNow = await exportCredentials();
  check('the session created with a passkey is live before removal', res.reached && (await api('/auth/me', { token: phoneSessionToken })).status === 200);
  await signOutLocally();
  await passwordSignIn(alice);
  await openPasskeysTab();
  const passwordSessionToken = latestToken();
  await click(`document.querySelector('[aria-label="Remove Phone"]')`);
  await waitFor(`!${testId('passkey-list')}?.textContent.includes('Phone')`);
  check('a passkey can be removed from the page', JSON.stringify(await listedLabels()) === JSON.stringify(['Laptop']));
  check('removing a passkey ends the session created with it', (await api('/auth/me', { token: phoneSessionToken })).status === 401);
  check('...and leaves other sessions alone', (await js('location.pathname')) === '/security' && passwordSessionToken !== phoneSessionToken && (await api('/auth/me', { token: passwordSessionToken })).status === 200);

  await deviceWith(phoneNow);
  res = await passkeySignIn();
  check('the removed passkey no longer signs in', !res.reached && res.verify?.status === 401);
  await deviceWith(laptopLive);
  res = await passkeySignIn();
  check('the remaining passkey still signs in', res.reached && (await signedInAs(alice)));

  failed = results.filter((r) => !r.ok).length;
} catch (error) {
  check('the run completed', false, String(error?.stack ?? error));
  failed = results.filter((r) => !r.ok).length;
} finally {
  try { ws?.close(); } catch { /* already closed */ }
  chrome.kill();
  await sleep(300);
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* best effort */ }
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}
