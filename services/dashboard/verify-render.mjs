/**
 * Load the dashboard in a real browser and report what the browser complains
 * about.
 *
 * WHY THIS EXISTS
 *
 * Nothing else here opens the page. verify-e2e.sh makes 29 assertions and every
 * one of them is an HTTP status or a JSON body, so a dashboard that returns 200
 * and renders a blank screen passes all of them. That is not hypothetical: the
 * Content-Security-Policy added to the nginx config could have blocked the
 * bundle, and the only symptom would have been an empty <div id="root"> that no
 * curl-based check can see.
 *
 * So this logs in, walks every link in the navigation, and fails if the browser
 * reports a CSP violation or the page fails to mount. The nav is DISCOVERED
 * rather than listed: the first version guessed the labels and missed "API
 * keys" and "Audit log", which are the two views with the most inline styles
 * and therefore the two that matter most to style-src.
 *
 * Not in CI. It needs a live cluster and a browser binary, which is the same
 * reason verify-e2e.sh and verify-oauth.sh are not in CI either.
 *
 * It lives beside the dashboard rather than in scripts/ because ESM resolves
 * playwright-core from the importing FILE's directory, not the working
 * directory, and that dependency belongs to this package.
 *
 * Usage, from services/dashboard:
 *   npm run verify:render
 *   BASE=https://app.example.com npm run verify:render
 *   CHROME=/path/to/chrome npm run verify:render
 */

import { readFileSync } from 'node:fs';

const BASE = process.env.BASE ?? 'http://app.localtest.me:8080';
const SECRETS = process.env.SECRETS ?? '../../deploy/values-secrets.yaml';

let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  console.log('  skipped: playwright-core is not installed');
  console.log('  install it with: npm ci');
  process.exit(0);
}

const problems = [];
const csp = [];
let browser;
try {
  browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  });
} catch (err) {
  // A missing browser binary is a setup gap, not a failing dashboard.
  console.log(`  skipped: no browser available (${String(err).split('\n')[0].slice(0, 120)})`);
  console.log('  install one with: npx playwright install chromium');
  process.exit(0);
}

const page = await browser.newPage();
page.on('console', (m) => {
  const t = m.text();
  if (m.type() !== 'error' && m.type() !== 'warning') return;
  // Kept as a guard rather than a live filter: the chart now sends COOP only
  // when TLS is on, precisely because a browser ignores it over plain http and
  // logs a red error saying so. This still catches a deployment configured for
  // TLS but reached over http, where the header would be sent and declined.
  if (/cross-origin-opener-policy header has been ignored/i.test(t)) return;
  // The pre-login probe. 401 is the correct answer to it.
  if (/401/.test(t)) return;
  (/content security policy|refused to/i.test(t) ? csp : problems).push(`${m.type()}: ${t}`);
});
page.on('pageerror', (e) => problems.push(`pageerror: ${String(e).slice(0, 200)}`));
page.on('requestfailed', (r) =>
  problems.push(`requestfailed: ${r.url().slice(0, 100)} (${r.failure()?.errorText})`),
);
page.on('response', (r) => {
  if (r.status() >= 400 && !r.url().includes('/api/auth/me')) {
    problems.push(`http ${r.status()}: ${r.url().slice(0, 100)}`);
  }
});

await page.goto(BASE, { waitUntil: 'networkidle', timeout: 45000 });
const mounted = await page.$eval('#root', (el) => el.innerHTML.length).catch(() => 0);

let loggedIn = false;
const visited = [];
const pw = (readFileSync(SECRETS, 'utf8').match(/bootstrapAdminPassword:\s*"([^"]+)"/) ?? [])[1];
if (pw) {
  await page.fill('input[type="email"], input[name="email"]', 'admin@urumi.local');
  await page.fill('input[type="password"], input[name="password"]', pw);
  await page.click('button[type="submit"], button:has-text("Sign in")');
  await page.waitForTimeout(3500);
  loggedIn = !(await page.$('input[type="password"]'));
}
if (loggedIn) {
  const labels = await page.$$eval('nav a, nav button, header a, header button, [role="tab"]', (els) =>
    els.map((e) => (e.textContent ?? '').trim()).filter((t) => t && t.length < 24),
  );
  for (const label of [...new Set(labels)]) {
    if (/sign out/i.test(label)) continue; // leave the session alive
    try {
      await page.click(`text="${label}"`, { timeout: 4000 });
      await page.waitForTimeout(1200);
      visited.push(label);
    } catch { /* not a view */ }
  }
}
await browser.close();

const ok = csp.length === 0 && problems.length === 0 && mounted > 0 && loggedIn;
console.log(`  page mounted:    ${mounted > 0 ? `yes (${mounted} chars in #root)` : 'NO'}`);
console.log(`  signed in:       ${loggedIn}`);
console.log(`  views walked:    ${visited.join(', ') || 'none'}`);
console.log(`  CSP violations:  ${csp.length}`);
csp.forEach((c) => console.log(`     ${c.slice(0, 200)}`));
console.log(`  other problems:  ${problems.length}`);
problems.forEach((p) => console.log(`     ${p.slice(0, 200)}`));
console.log(ok ? '  the dashboard renders and the browser reports nothing' : '  THE DASHBOARD HAS PROBLEMS');
process.exit(ok ? 0 : 1);
