// Requests and downloads the data export from Oura's Membership Hub in a real browser.
// It follows the words on the buttons, so it may need care when Oura changes the page.
import { readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const EXPORT_URL = "https://membership.ouraring.com/data-export";
const KEEP_DEBUG_FILES = 9; // three failures, three files each

const DOWNLOAD = [/download/i, /t[eé]l[eé]charger/i, /\bindir/i, /let[oö]lt/i];
const REQUEST = [
  /request/i,
  /export/i,
  /prepare/i,
  /send/i,
  /demander?\b/i,
  /envoyer/i,
  /\biste/i,
  /talep/i,
  /\bk[eé]r/i,
  /\badat/i,
];

/**
 * @param {object} options
 * @param {(phase: string, message: string) => void} options.report
 * @param {() => Promise<string>} options.waitForOtp
 * @returns {Promise<{status: "downloaded" | "requested" | "pending", path?: string}>}
 */
export async function runMembershipExport({
  email,
  headless,
  profileDir,
  downloadsDir,
  debugDir,
  safeFilename,
  report,
  waitForOtp,
  exportUrl = EXPORT_URL,
}) {
  const { chromium } = await import("playwright");
  const context = await chromium.launchPersistentContext(profileDir, {
    headless,
    acceptDownloads: true,
    viewport: { width: 1360, height: 900 },
  });
  const page = context.pages()[0] ?? (await context.newPage());

  async function openExportPage() {
    await page.goto(exportUrl, { waitUntil: "domcontentloaded" });
    await settle(page);
    await dismissCookiePrompts(page);
  }

  async function logInIfAsked() {
    if ((await emailInput(page).count()) === 0) return false;
    report("email", "Submitting the login email.");
    const code = waitForOtp(); // ready before Oura sends it
    code.catch(() => {}); // reported by the await below, unless filling the form fails first
    await fillEmail(page, email);
    report("otp_wait", "Waiting for the Oura login code.");
    await fillOtp(page, await code);
    await settle(page);
    return true;
  }

  async function save(download) {
    const target = path.join(downloadsDir, safeFilename(download.suggestedFilename()));
    await download.saveAs(target);
    return { status: "downloaded", path: target };
  }

  try {
    page.setDefaultTimeout(15_000);
    await openExportPage();
    if (await logInIfAsked()) await openExportPage();
    if ((await emailInput(page).count()) > 0) throw new Error("Oura did not accept the login.");

    report("export_page", "Looking for the download or request button.");
    const ready = await clickForDownload(page, DOWNLOAD, 20_000);
    if (ready.download) return await save(ready.download);

    const text = await page.locator("body").innerText();
    if (/demande envoy[ée]e|request sent|en attente|pending/i.test(text)) return { status: "pending" };

    const asked = await clickForDownload(page, REQUEST, 45_000);
    if (asked.download) return await save(asked.download);
    if (asked.clicked) return { status: "requested" };
    throw new Error("There is no download or request button on the Membership Hub page.");
  } catch (error) {
    await captureDebug(page, debugDir).catch(() => {});
    throw error;
  } finally {
    await context.close();
  }
}

async function settle(page) {
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
  await Promise.race([
    emailInput(page).first().waitFor({ state: "visible", timeout: 5_000 }).catch(() => {}),
    page
      .getByText(/download|demande|request|export|membership/i)
      .first()
      .waitFor({ timeout: 5_000 })
      .catch(() => {}),
  ]);
  await page.waitForTimeout(500);
}

function emailInput(page) {
  return page.locator(
    'input[type="email"], input[name*="email" i], input[id*="email" i], ' +
      'input[placeholder*="email" i], input[autocomplete="email"]',
  );
}

async function fillEmail(page, email) {
  await emailInput(page).first().fill(email);
  await clickFirst(page, [
    /continue/i,
    /sign in/i,
    /log in/i,
    /send/i,
    /next/i,
    /continuer/i,
    /connexion/i,
    /envoyer/i,
    /suivant/i,
  ]);
}

async function fillOtp(page, code) {
  const single = page.locator('input[autocomplete="one-time-code"], input[name*="code" i]');
  const digits = page.locator('input[inputmode="numeric"], input[type="tel"], input[type="text"]');
  await single.or(digits).first().waitFor({ state: "visible" });
  if ((await single.count()) === 1) {
    await single.fill(code);
  } else {
    const count = Math.min(await digits.count(), code.length);
    for (let index = 0; index < count; index += 1) await digits.nth(index).fill(code[index]);
  }
  await clickFirst(page, [/verify/i, /continue/i, /submit/i, /sign in/i, /v[eé]rifier/i]).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
}

async function clickForDownload(page, patterns, timeout) {
  const waiting = page.waitForEvent("download", { timeout }).catch(() => null);
  const clicked = await clickFirst(page, patterns).catch(() => false);
  return { clicked, download: clicked ? await waiting : null };
}

async function clickFirst(page, patterns) {
  for (const pattern of patterns) {
    for (const locator of [
      page.getByRole("button", { name: pattern }).first(),
      page.getByRole("link", { name: pattern }).first(),
      page.locator("button, a, [role='button']", { hasText: pattern }).first(),
    ]) {
      if (!(await locator.isVisible().catch(() => false))) continue;
      if (await locator.isDisabled().catch(() => false)) continue;
      await locator.click();
      return true;
    }
  }
  return false;
}

async function dismissCookiePrompts(page) {
  await clickFirst(page, [/^accept/i, /^(i )?agree/i, /^ok$/i]).catch(() => {});
}

/** What the page looked like when it went wrong. These files hold personal data: only a few are kept. */
async function captureDebug(page, debugDir) {
  const base = path.join(debugDir, new Date().toISOString().replace(/[:.]/g, "-"));
  await writeFile(`${base}.txt`, await page.locator("body").innerText());
  await writeFile(`${base}.html`, await page.content());
  await page.screenshot({ path: `${base}.png`, fullPage: true });
  const files = (await readdir(debugDir)).sort();
  for (const old of files.slice(0, -KEEP_DEBUG_FILES)) await rm(path.join(debugDir, old));
}
