/**
 * End-to-end run in a real browser against `next start` and a throwaway database.
 *
 *   npm run build && npm run e2e
 *
 * Needs a local MongoDB replica set (MONGODB_URI, default mongodb://localhost:27017/?replicaSet=rs0).
 * Drops and recreates the database named by E2E_DB (default agri_wms_e2e). Screenshots go to
 * tests/e2e/screenshots. Exit code is non-zero if any step fails.
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium, devices } = require("playwright");
const { MongoClient } = require("mongodb");

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const shots = join(root, "tests", "e2e", "screenshots");
mkdirSync(shots, { recursive: true });

const PORT = Number(process.env.E2E_PORT ?? 3100);
const BASE = process.env.E2E_BASE_URL ?? `http://localhost:${PORT}`;
const URI = process.env.MONGODB_URI ?? "mongodb://localhost:27017/?replicaSet=rs0";
const DB = process.env.E2E_DB ?? "agri_wms_e2e";
const SETUP_TOKEN = "e2e-setup-token-0123456789abcdef";
const ADMIN = { username: "e2e.admin", name: "E2E Admin", password: "E2e-Admin-Pass1!" };
const SUP = { username: "e2e.supervisor", name: "Sam Supervisor", password: "Sup-Pass-456!" };

const results = [];
const serverErrors = [];
let step = "";

async function check(name, fn) {
  step = name;
  const t = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t });
    console.log(`  ✓ ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    results.push({ name, ok: false, error: e.message });
    console.log(`  ✗ ${name}\n      ${String(e.message).split("\n").slice(0, 6).join("\n      ")}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function stopServer(proc) {
  if (!proc) return;
  try {
    process.kill(-proc.pid, "SIGTERM");
  } catch {
    proc.kill();
  }
}

async function startServer() {
  if (process.env.E2E_BASE_URL) return null;
  const env = { ...process.env, PORT: String(PORT), MONGODB_URI: URI, MONGODB_DB: DB, SETUP_TOKEN, CRON_SECRET: "e2e-cron-secret-0123456789", NEXT_TELEMETRY_DISABLED: "1" };
  const busy = await fetch(`${BASE}/login`).then(() => true, () => false);
  if (busy) throw new Error(`Port ${PORT} is already in use; stop that server or set E2E_PORT`);
  const proc = spawn(join(root, "node_modules", ".bin", "next"), ["start", "-p", String(PORT)], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const onOut = (b) => {
    const s = b.toString();
    if (/error|exception|unhandled/i.test(s) && !/nightly housekeeping/.test(s)) serverErrors.push(`[${step}] ${s.trim().slice(0, 800)}`);
  };
  proc.stdout.on("data", onOut);
  proc.stderr.on("data", onOut);
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/login`);
      if (r.ok) return proc;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  stopServer(proc);
  throw new Error("next start did not come up");
}

/** Opens a page and fails on HTTP errors, error screens and browser errors. */
async function visit(page, path, { shot, expect } = {}) {
  const errors = [];
  const onErr = (e) => errors.push(e.message ?? String(e));
  const onConsole = (m) => m.type() === "error" && !/favicon|Failed to load resource: the server responded with a status of 4/.test(m.text()) && errors.push(m.text());
  page.on("pageerror", onErr);
  page.on("console", onConsole);
  try {
    const res = await page.goto(BASE + path, { waitUntil: "networkidle" });
    const status = res?.status() ?? 0;
    const text = await page.locator("body").innerText();
    assert(status < 400, `${path}: HTTP ${status}`);
    assert(!/Application error|Internal Server Error|This page could not be found|Something went wrong/i.test(text), `${path}: error screen: ${text.slice(0, 300)}`);
    assert(!/\/no-access|\/login/.test(new URL(page.url()).pathname) || /\/login/.test(path), `${path}: redirected to ${page.url()}`);
    if (expect) assert(text.includes(expect), `${path}: expected "${expect}" on the page`);
    if (shot) await page.screenshot({ path: join(shots, `${shot}.png`), fullPage: true });
    assert(errors.length === 0, `${path}: browser errors: ${errors.join(" | ")}`);
    return text;
  } finally {
    page.off("pageerror", onErr);
    page.off("console", onConsole);
  }
}


const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls the database until fn returns a truthy value. */
async function until(fn, what, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

/** Fills the receive form for one PO line card. */
async function receiveLine(page, itemCode, { batch, expiry, count, qtyEach }) {
  const card = page.locator("div.rounded-lg.border").filter({ hasText: itemCode }).first();
  const include = card.locator('input[type="checkbox"]').first();
  if (!(await include.isChecked())) await include.check();
  await card.getByLabel("Supplier batch *").fill(batch);
  if (expiry) await card.getByLabel("Expiry date").fill(expiry);
  await card.getByLabel("LPNs").fill(String(count));
  await card.getByLabel(/Qty each/).fill(String(qtyEach));
}

async function excludeLine(page, itemCode) {
  const card = page.locator("div.rounded-lg.border").filter({ hasText: itemCode }).first();
  const include = card.locator('input[type="checkbox"]').first();
  if (await include.isChecked()) await include.uncheck();
}

async function receivePo(page, db, poNumber, lines, exclude = []) {
  const po = await db.collection("purchase_orders").findOne({ poNumber });
  assert(po, `no PO ${poNumber}`);
  await visit(page, `/receiving?po=${po._id}`);
  await page.getByLabel("Delivery note no. *").fill(`DN-${poNumber.slice(-4)}`);
  for (const l of ["Delivery note matches the PO", "Product name matches", "Supplier name matches"]) await page.getByLabel(l).check();
  for (const code of exclude) await excludeLine(page, code);
  for (const [code, l] of Object.entries(lines)) await receiveLine(page, code, l);
  await page.getByRole("button", { name: /^Receive and create \d+ LPN/ }).click();
  await page.getByText(/Received on GRN-/).waitFor();
  const receipt = await db.collection("receipts").find({ poId: po._id }).sort({ _id: -1 }).limit(1).next();
  return receipt;
}

async function yesNo(page, label, value) {
  const row = page.locator("div.justify-between").filter({ hasText: label }).last();
  const btn = row.getByRole("button", { name: value ? "Yes" : "No", exact: true });
  if ((await btn.getAttribute("aria-pressed")) !== "true") await btn.click();
}

/** Completes an inspection so every check passes, then signs the release. */
async function passAndRelease(page, db, inspectionId, password, shot) {
  await visit(page, `/quality/inspections/${inspectionId}`);
  const insp = await db.collection("qc_inspections").findOne({ _id: inspectionId });
  if (insp.type === "INCOMING") {
    for (const l of ["Delivery note matches the PO", "Product name matches", "Supplier name matches"]) await yesNo(page, l, true);
    for (const l of ["Tears, holes or leaks?", "Moisture damage?", "Contamination?"]) await yesNo(page, l, false);
    await yesNo(page, "Photograph taken?", true);
  }
  const rows = page.locator("table.tbl tbody tr");
  const n = await rows.count();
  for (let i = 0; i < n; i++) {
    const row = rows.nth(i);
    const cells = await row.locator("td").allInnerTexts();
    const [spec, limits] = [cells[1] ?? "", cells[2] ?? ""];
    const coa = row.locator('input[aria-label$="COA value"]');
    if (await coa.count()) {
      const m = limits.match(/(-?[\d.]+) to (-?[\d.]+)/);
      const t = spec.match(/^(-?[\d.]+)/);
      const v = m ? (Number(m[1]) + Number(m[2])) / 2 : t ? Number(t[1]) : 1;
      await coa.fill(String(Math.round(v * 10000) / 10000));
      const meas = row.locator('input[aria-label$="measured"]');
      if (await meas.count()) await meas.fill(String(Math.round(v * 10000) / 10000));
    } else {
      await row.locator('input[aria-label$="observed"]').fill(spec.trim() || "As specified");
      const yes = row.getByRole("button", { name: "Yes", exact: true });
      if ((await yes.getAttribute("aria-pressed")) !== "true") await yes.click();
    }
  }
  await page.getByText("All checks match: the batch can be released").waitFor();
  await page.getByRole("button", { name: "Save inspection" }).click();
  await page.getByRole("button", { name: "Saved" }).waitFor();
  if (shot) await page.screenshot({ path: join(shots, `${shot}.png`), fullPage: true });
  await page.locator('input[type="password"]').last().fill(password);
  await page.getByRole("button", { name: "Sign: release" }).click();
  await until(async () => (await db.collection("lots").findOne({ _id: insp.lotId }))?.qcStatus === "RELEASED", `lot ${insp.lotCode} released`);
}

const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const VERDICT = '[role="status"].flash-in, [role="alert"].flash-in';
const lastVerdict = new WeakMap();

/** Scans a code into the scanner screen's scan field (as a keyboard-wedge scanner would). */
async function scan(page, code) {
  const v = page.locator(VERDICT).first();
  lastVerdict.set(page, (await v.count()) ? await v.innerText() : "");
  const input = page.locator("input[aria-label]:not([disabled])").last();
  await input.fill(code);
  await input.press("Enter");
}

/** The result panel shown after the last scan (waits until it changes). */
async function verdict(page) {
  const prev = lastVerdict.get(page) ?? "";
  const end = Date.now() + 15_000;
  for (;;) {
    const v = page.locator(VERDICT).first();
    const t = (await v.count()) ? await v.innerText() : "";
    if (t && t !== prev) {
      lastVerdict.set(page, t);
      return t;
    }
    if (Date.now() > end) throw new Error(`no new scan result (still: ${prev.slice(0, 120)})`);
    await sleep(100);
  }
}

/** The input, select or textarea inside the form label whose caption is `name` (a trailing * is ignored). */
function field(scope, name) {
  return scope
    .locator("label")
    .filter({ has: scope.page().locator("span.caps", { hasText: new RegExp(`^\\s*${esc(name)}( \\*)?\\s*$`) }) })
    .locator("input, select, textarea")
    .first();
}

/** Selects the first option whose text matches. */
async function choose(select, match) {
  const opts = await select.locator("option").evaluateAll((os) => os.map((o) => ({ v: o.value, t: o.textContent ?? "" })));
  const o = opts.find((x) => (match instanceof RegExp ? match.test(x.t) : x.t === match));
  if (!o) throw new Error(`no option ${match} in ${opts.map((x) => x.t).join(" | ")}`);
  await select.selectOption(o.v);
}

/** Fills and submits an Action dialog. */
async function action(page, label, fields = {}, submit) {
  await page.getByRole("button", { name: label, exact: true }).first().click();
  const dlg = page.getByRole("dialog");
  await dlg.waitFor();
  for (const [name, value] of Object.entries(fields)) {
    const f = field(dlg, name);
    const tag = await f.evaluate((el) => el.tagName + ":" + (el.getAttribute("type") ?? ""));
    if (tag.startsWith("SELECT")) await choose(f, value);
    else if (tag.endsWith(":checkbox")) await (value ? f.check() : f.uncheck());
    else await f.fill(String(value));
  }
  await dlg.getByRole("button", { name: submit ?? /Confirm|Save|Approve|Release|Create|Complete/ }).last().click();
  // Either the dialog closes, or it shows a success message with a Close button.
  const end = Date.now() + 20_000;
  for (;;) {
    if (!(await dlg.count())) return null;
    const alert = dlg.locator('[role="alert"]');
    if (await alert.count()) throw new Error(`${label}: ${(await alert.allInnerTexts()).join(" ")}`);
    const close = dlg.getByRole("button", { name: "Close", exact: true }).filter({ hasText: "Close" });
    if (await close.count()) {
      const text = await dlg.innerText();
      await close.click();
      await dlg.waitFor({ state: "detached" });
      return text;
    }
    if (Date.now() > end) throw new Error(`${label}: dialog still open. ${(await dlg.innerText()).slice(0, 300)}`);
    await sleep(150);
  }
}

async function main() {
  const mongo = await MongoClient.connect(URI);
  await mongo.db(DB).dropDatabase();
  const db = mongo.db(DB);
  const server = await startServer();
  const browser = await chromium.launch();
  const desk = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await desk.newPage();
  page.setDefaultTimeout(15_000);
  console.log(`E2E against ${BASE}, database ${DB}`);

  try {
    // ------------------------------------------------------------------ set-up and sign-in
    await check("set-up page refuses a wrong token", async () => {
      await page.goto(`${BASE}/setup`);
      await page.locator('input[autocomplete="current-password"]').fill("wrong-token-wrong-token");
      await page.getByRole("button", { name: "Run set-up" }).click();
      await page.getByText("Wrong set-up token").waitFor();
    });
    await check("set-up page migrates, seeds demo data and creates the first admin", async () => {
      await page.locator('input[autocomplete="current-password"]').fill(SETUP_TOKEN);
      await page.getByLabel("Username").fill(ADMIN.username);
      await page.getByLabel("Full name").fill(ADMIN.name);
      await page.locator('input[autocomplete="new-password"]').fill(ADMIN.password);
      await page.getByRole("button", { name: "Run set-up" }).click();
      await page.getByText("Set-up complete").waitFor({ timeout: 60_000 });
      await page.screenshot({ path: join(shots, "00-setup.png") });
      const counts = { sites: await db.collection("sites").countDocuments(), items: await db.collection("items").countDocuments(), pos: await db.collection("purchase_orders").countDocuments() };
      assert(counts.sites === 9, `expected 9 sites, got ${counts.sites}`);
      assert(counts.items >= 60, `expected 60+ items, got ${counts.items}`);
      assert(counts.pos > 0, "expected demo POs");
    });
    await check("sign in", async () => {
      await page.goto(`${BASE}/login`);
      await page.getByLabel("Username").fill(ADMIN.username);
      await page.locator('input[type="password"]').fill(ADMIN.password);
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.waitForURL((u) => !u.pathname.startsWith("/login"));
      const text = await visit(page, "/", { shot: "01-dashboard" });
      assert(/Dimbulah|AU-DB/.test(text), "dashboard should show the pilot site");
    });

    // ------------------------------------------------------------------ asking for an account
    const NEWBIE = { username: "e2e.newbie", name: "Nora Newbie", email: "nora@example.com", password: "Newbie-Pass-789!" };
    await check("sign-in screen shows the warehouse icon, on desktop and phone", async () => {
      const anon = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const ap = await anon.newPage();
      await ap.goto(`${BASE}/login`);
      await ap.locator("svg.lucide-warehouse").waitFor();
      await ap.waitForTimeout(700); // let the fade-in finish
      await ap.screenshot({ path: join(shots, "01a-login.png") });
      await anon.close();
      const phone = await browser.newContext({ ...devices["Pixel 7"] });
      const pp = await phone.newPage();
      await pp.goto(`${BASE}/login`);
      await pp.locator("svg.lucide-warehouse").waitFor();
      await pp.waitForTimeout(700);
      await pp.screenshot({ path: join(shots, "01b-login-phone.png") });
      await phone.close();
    });
    await check("someone asks for an account; it waits for approval and cannot sign in yet", async () => {
      const anon = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const ap = await anon.newPage();
      await ap.goto(`${BASE}/login`);
      await ap.getByRole("button", { name: "Create your account" }).click();
      await ap.locator('input[name="name"]').fill(NEWBIE.name);
      await ap.locator('input[name="username"]').fill(NEWBIE.username);
      await ap.locator('input[name="email"]').fill(NEWBIE.email);
      await choose(ap.locator('select[name="site"]'), /^AU-DB/);
      await ap.locator('input[autocomplete="new-password"]').nth(0).fill(NEWBIE.password);
      await ap.locator('input[autocomplete="new-password"]').nth(1).fill(NEWBIE.password);
      await ap.screenshot({ path: join(shots, "01c-signup.png") });
      await ap.getByRole("button", { name: "Create account" }).click();
      await ap.getByText("waiting for approval").waitFor();
      await ap.getByRole("button", { name: "Back to sign in" }).click();
      await ap.locator('input[name="username"]').fill(NEWBIE.username);
      await ap.locator('input[type="password"]').fill(NEWBIE.password);
      await ap.getByRole("button", { name: "Sign in" }).click();
      await ap.getByText("Your account is waiting for approval").waitFor();
      const u = await db.collection("users").findOne({ username: NEWBIE.username });
      assert(u?.pending === true && u.active === false && u.role === "VIEWER", "sign-up is a locked, pending Viewer");
      await anon.close();
    });
    await check("the administrator sees the sign-up, approves it with a role, and the person signs in", async () => {
      await visit(page, "/admin/users");
      await page.getByText("Waiting for Approval (1)").waitFor();
      const badge = await page.locator("nav a[href='/admin']").first().innerText();
      assert(/\b1\b/.test(badge), `Admin menu should show 1 waiting, got "${badge}"`);
      await page.screenshot({ path: join(shots, "01d-users-approval.png") });
      await action(page, "Approve", { Role: "Warehouse operator" }, "Approve");
      const u = await db.collection("users").findOne({ username: NEWBIE.username });
      assert(u && !u.pending && u.active && u.role === "WAREHOUSE_OPERATOR", "approved as warehouse operator");
      const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const np = await ctx2.newPage();
      await np.goto(`${BASE}/login`);
      await np.locator('input[name="username"]').fill(NEWBIE.username);
      await np.locator('input[type="password"]').fill(NEWBIE.password);
      await np.getByRole("button", { name: "Sign in" }).click();
      // Their own password: straight in, no forced change.
      await np.waitForURL((x) => x.pathname === "/");
      await ctx2.close();
    });
    await check("reset password gives a readable temporary password and forces a change", async () => {
      await visit(page, "/admin/users");
      await page.getByRole("button", { name: `Reset password for ${NEWBIE.name}` }).click();
      const dlg = page.getByRole("dialog");
      await dlg.getByRole("button", { name: "Reset password" }).click();
      const code = dlg.locator("code");
      await code.waitFor();
      const temp = (await code.innerText()).trim();
      assert(/^[A-Z][a-z]{3}-[a-z]{4}-\d\d[a-z]\d$/.test(temp), `temporary password format: ${temp}`);
      await dlg.getByRole("button", { name: "Close", exact: true }).filter({ hasText: "Close" }).click();
      await page.getByText("TEMPORARY PASSWORD").first().waitFor();
      const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const np = await ctx2.newPage();
      await np.goto(`${BASE}/login`);
      await np.locator('input[name="username"]').fill(NEWBIE.username);
      await np.locator('input[type="password"]').fill(temp);
      await np.getByRole("button", { name: "Sign in" }).click();
      await np.waitForURL(/\/password/);
      await ctx2.close();
    });

    // ------------------------------------------------------------------ every page renders
    const pages = [
      "/orders", "/orders/new", "/orders/import", "/orders/shipments", "/receiving", "/receiving?unplanned=1",
      "/quality", "/quality/blocked", "/quality/holds", "/quality/samples", "/quality/specs",
      "/inventory", "/inventory/lpns", "/inventory/lots", "/inventory/locations", "/inventory/ledger", "/inventory/counts",
      "/tasks", "/production", "/production/recipes", "/production/recipes/new",
      "/outbound", "/outbound/new", "/outbound/shipments", "/trace", "/labels", "/reports", "/audit",
      "/admin", "/admin/sites", "/admin/locations", "/admin/items", "/admin/suppliers", "/admin/customers", "/admin/containers", "/admin/reasons", "/admin/users", "/admin/import",
      "/m", "/m/status", "/m/putaway", "/m/move", "/m/pick", "/m/consume", "/m/count", "/m/lpn",
    ];
    for (const p of pages) await check(`renders ${p}`, () => visit(page, p));

    // detail pages reached from lists
    await check("opens a PO, an item, a spec, a recipe and a location from their lists", async () => {
      for (const [list, re] of [["/orders", /^\/orders\/[a-f0-9]{24}$/], ["/admin/items", /^\/admin\/items\/[a-f0-9]{24}$/], ["/quality/specs", /^\/quality\/specs\/[a-f0-9]{24}$/], ["/production/recipes", /^\/production\/recipes\/[a-f0-9]{24}$/], ["/inventory/locations", /^\/inventory\/locations\/[^/]+$/]]) {
        await page.goto(BASE + list);
        const hrefs = await page.locator("main a[href]").evaluateAll((as) => as.map((a) => a.getAttribute("href")));
        const href = hrefs.find((h) => re.test(h ?? ""));
        assert(href, `${list}: no detail link`);
        await visit(page, href);
      }
    });

    // ------------------------------------------------------------------ the operational flow
    const hand = await browser.newContext({ ...devices["Pixel 7"] });
    await hand.addCookies(await desk.cookies());
    const m = await hand.newPage();
    m.setDefaultTimeout(15_000);
    const lpnsOf = async (receipt) => {
      const lotIds = (await db.collection("lots").find({ receiptId: receipt._id }).toArray()).map((l) => l._id);
      return db.collection("lpns").find({ lotId: { $in: lotIds } }).sort({ code: 1 }).toArray();
    };
    const S = {};

    await check("receives a sea-freight PO (2 lines, 3 LPNs) into QUARANTINE", async () => {
      const r = await receivePo(page, db, "DEMO-4500101", {
        AUS_0076: { batch: "CN-2611-A", expiry: "2028-06-30", count: 2, qtyEach: 1000 },
        D_BAP: { batch: "BA-2611-7", expiry: "2029-01-31", count: 1, qtyEach: 100 },
      });
      await page.screenshot({ path: join(shots, "10-received.png"), fullPage: true });
      const lpns = await lpnsOf(r);
      assert(lpns.length === 3 && lpns.every((l) => l.qcStatus === "QUARANTINE"), "3 LPNs in QUARANTINE");
      S.cn = lpns.filter((l) => l.itemCode === "AUS_0076").map((l) => l.code);
      S.bap = lpns.find((l) => l.itemCode === "D_BAP").code;
      S.rcpt1 = r;
    });
    await check("receives the preservative and a second, unreleased calcium nitrate batch", async () => {
      const r2 = await receivePo(page, db, "DEMO-4500102", { L_PRO: { batch: "PX-77", expiry: "2027-12-31", count: 1, qtyEach: 20 } }, ["L_PHA", "D_PHF"]);
      S.pro = (await lpnsOf(r2))[0].code;
      const r3 = await receivePo(page, db, "DEMO-4500107", { AUS_0076: { batch: "CN-2612-B", expiry: "2028-12-01", count: 1, qtyEach: 1000 } }, ["D_CNP"]);
      S.cnQ = (await lpnsOf(r3))[0].code;
    });
    await check("prints the LPN labels for the receipt and exports ZPL", async () => {
      await visit(page, `/print/labels?receipt=${S.rcpt1._id}`, { shot: "11-labels", expect: S.cn[0] });
      const zpl = await page.request.get(`${BASE}/api/labels/zpl?receipt=${S.rcpt1._id}`);
      const body = await zpl.text();
      assert(zpl.ok() && (body.match(/\^XA/g) ?? []).length === 3, "ZPL with 3 labels");
    });
    await check("scanner status check shows amber QUARANTINE for a new LPN", async () => {
      await visit(m, "/m", { shot: "20-scanner-home" });
      await visit(m, "/m/status");
      await scan(m, S.cn[0]);
      const v = await verdict(m);
      assert(/QUARANTINE: DO NOT USE/.test(v), `got: ${v}`);
      await m.screenshot({ path: join(shots, "21-scanner-quarantine.png"), fullPage: true });
    });
    await check("QC completes the digital QC-INC form and releases three batches with an e-signature", async () => {
      const insps = await db.collection("qc_inspections").find({ type: "INCOMING", lotCode: { $exists: true } }).toArray();
      const lotOf = async (code) => (await db.collection("lpns").findOne({ code })).lotId;
      for (const [i, code] of [S.cn[0], S.bap, S.pro].entries()) {
        const lotId = await lotOf(code);
        const insp = insps.find((x) => x.lotId.equals(lotId));
        assert(insp, `inspection for ${code}`);
        await passAndRelease(page, db, insp._id, ADMIN.password, i === 0 ? "12-inspection" : undefined);
      }
      await visit(page, "/quality", { shot: "13-quality" });
    });
    await check("scanner status check now shows green RELEASED", async () => {
      await visit(m, "/m/status");
      await scan(m, S.cn[0]);
      const v = await verdict(m);
      assert(/RELEASED: OK TO USE/.test(v), `got: ${v}`);
      await m.screenshot({ path: join(shots, "22-scanner-released.png"), fullPage: true });
    });
    await check("scanner putaway sends each LPN to a directed location (oxidiser to a DG bay)", async () => {
      for (const code of [...S.cn, S.bap, S.pro, S.cnQ]) {
        await visit(m, "/m/putaway");
        await scan(m, code);
        const first = m.locator("li.ring-2 span.mono").first();
        await first.waitFor();
        const loc = await first.innerText();
        if (code === S.cn[0]) await m.screenshot({ path: join(shots, "23-scanner-putaway.png"), fullPage: true });
        await scan(m, loc);
        const v = await verdict(m);
        assert(/PUT AWAY TO/.test(v), `${code} → ${loc}: ${v}`);
        const lpn = await db.collection("lpns").findOne({ code });
        assert(lpn.locationCode === loc && lpn.status === "STORED", `${code} stored at ${loc}`);
        S[`loc:${code}`] = loc;
      }
      const ox = await db.collection("locations").findOne({ code: S[`loc:${S.cn[0]}`] });
      assert(/DG|OX/.test(ox.type + ox.code) || (ox.dgClasses ?? []).length > 0, `calcium nitrate (oxidiser) went to ${ox.code} (${ox.type})`);
    });
    await check("plans and releases a production order: FEFO allocation of released stock only", async () => {
      await visit(page, "/production");
      await action(page, "New production order", { Recipe: /DEMO-CALBOR/, "Batch size (recipe unit)": 1000, Tank: /^TNK-01/ }, "Create");
      await page.waitForURL(/\/production\/[a-f0-9]{24}$/);
      S.mo = page.url().split("/").pop();
      await action(page, "Release to floor", {}, "Confirm");
      const tasks = await until(async () => {
        const t = await db.collection("tasks").find({ type: "PICK", refCode: { $regex: "^MO-" } }).toArray();
        return t.length === 3 && t;
      }, "3 pick tasks");
      const cnTask = tasks.find((t) => t.itemCode === "AUS_0076");
      assert(S.cn.includes(cnTask.lpnCode), `allocated LPN ${cnTask.lpnCode} must be from the released batch`);
      await visit(page, `/production/${S.mo}`, { shot: "30-production-order" });
    });
    await check("PICK SCAN OF QUARANTINED STOCK IS REFUSED (red screen, logged)", async () => {
      await visit(m, "/m/pick");
      await m.getByRole("button", { name: /Calcium nitrate|AUS_0076/i }).first().click();
      await scan(m, S.cnQ);
      const v = await verdict(m);
      assert(/QUARANTINE: DO NOT USE/.test(v) && (await m.locator('[role="alert"].scan-block').count()) === 1, `expected a red block, got: ${v}`);
      await m.screenshot({ path: join(shots, "24-scanner-pick-blocked.png"), fullPage: true });
      const logged = await until(() => db.collection("audit_logs").findOne({ action: "SCAN_BLOCKED", entityCode: S.cnQ }), "SCAN_BLOCKED audit entry");
      assert(logged.details?.code === "LOT_QUARANTINE", "block code LOT_QUARANTINE");
      await visit(page, "/quality/blocked", { expect: S.cnQ, shot: "14-blocked-scans" });
    });
    await check("the released pallet picks green; the other picks complete", async () => {
      const task = await db.collection("tasks").findOne({ type: "PICK", itemCode: "AUS_0076", refCode: { $regex: "^MO-" } });
      await scan(m, task.lpnCode);
      const v = await verdict(m);
      assert(/PICKED: RELEASED STOCK/.test(v), `got: ${v}`);
      await m.screenshot({ path: join(shots, "25-scanner-pick-ok.png"), fullPage: true });
      for (const t of await db.collection("tasks").find({ type: "PICK", status: "OPEN", refCode: { $regex: "^MO-" } }).toArray()) {
        await visit(m, "/m/pick");
        await m.getByRole("button", { name: new RegExp(t.code) }).click();
        await scan(m, t.lpnCode);
        assert(/PICKED/.test(await verdict(m)), `pick ${t.code}`);
      }
      const staged = await db.collection("lpns").find({ status: "STAGED" }).toArray();
      assert(staged.length === 3, `3 LPNs staged, got ${staged.length}`);
      S.staged = staged.map((l) => l.code);
    });
    await check("add to tank: quarantined stock refused, staged materials consumed into a bulk batch", async () => {
      await visit(m, "/m/consume");
      await scan(m, S.cnQ);
      assert(/QUARANTINE/.test(await verdict(m)), "quarantined LPN refused at the tank");
      // Whole pallets are staged: the scanner needs the quantity that goes into the tank.
      const order = await db.collection("production_orders").findOne({ code: { $regex: "^MO-" } });
      for (const code of S.staged) {
        const lpn = await db.collection("lpns").findOne({ code });
        const line = order.lines.find((l) => l.itemCode === lpn.itemCode);
        await m.locator('input[type="number"]').fill(String(line.requiredQty - line.consumedQty));
        await scan(m, code);
        const v = await verdict(m);
        assert(/ADDED TO TNK-01/.test(v), `${code}: ${v}`);
        await sleep(300);
      }
      await m.screenshot({ path: join(shots, "26-scanner-tank.png"), fullPage: true });
      const mo = await db.collection("production_orders").findOne({ code: { $regex: "^MO-" } });
      assert(mo.status === "IN_PROGRESS" && mo.lines.every((l) => l.consumedQty === l.requiredQty), "all lines consumed");
      S.bulkLot = mo.bulkLotCode;
    });
    await check("in-process checks, operator sign-off, supervisor e-signature, fill 45 x 20 L, complete", async () => {
      await visit(page, `/production/${S.mo}`);
      const rec = async (name, fields) => {
        const row = page.locator("tr").filter({ hasText: name }).first();
        await row.getByRole("button", { name: "Record" }).click();
        const dlg = page.getByRole("dialog");
        for (const [k, v] of Object.entries(fields)) await field(dlg, k).fill(String(v));
        await dlg.getByRole("button", { name: "Save" }).click();
        await dlg.waitFor({ state: "detached" });
      };
      await rec("Specific gravity", { "Specific gravity": 1.35 });
      await rec("pH", { pH: 6.1 });
      await rec("Appearance", { 'Appearance: expected "Clear, colourless" (or type PASS)': "Clear, colourless" });
      await action(page, "Operator sign-off", {}, "Sign off");
      // Four-eyes: the person who verifies cannot be the one who signed off.
      await visit(page, "/admin/users");
      const created = await action(page, "Add user", { Username: SUP.username, "Full name": SUP.name, Role: "Production supervisor" }, "Create user");
      const temp = created?.match(/[A-Z][a-z]{3}-[a-z]{4}-\d\d[a-z]\d/)?.[0];
      assert(temp, `the new user's temporary password is shown once: ${created}`);
      const supCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
      const sp = await supCtx.newPage();
      await sp.goto(`${BASE}/login`);
      await sp.getByLabel("Username").fill(SUP.username);
      await sp.locator('input[type="password"]').fill(temp);
      await sp.getByRole("button", { name: "Sign in" }).click();
      await sp.waitForURL(/\/password/);
      const pw = sp.locator('input[type="password"]');
      await pw.nth(0).fill(temp);
      await pw.nth(1).fill(SUP.password);
      await pw.nth(2).fill(SUP.password);
      await sp.getByRole("button", { name: "Save password" }).click();
      await sp.waitForURL((u) => !u.pathname.startsWith("/password"));
      await visit(sp, `/production/${S.mo}`);
      await action(sp, "Supervisor verify", { "Your password": SUP.password }, "Verify");
      await until(async () => (await db.collection("production_orders").findOne({ code: { $regex: "^MO-" } })).status === "VERIFIED", "MO verified");
      await supCtx.close();
      await visit(page, `/production/${S.mo}`);
      await action(page, "Fill containers", { "Finished product": /DEMO-FG-CALBOR-20|20 L/, "Containers filled": 45 }, "Record fill");
      const fg = await until(async () => {
        const l = await db.collection("lpns").find({ itemCode: "DEMO-FG-CALBOR-20" }).sort({ code: 1 }).toArray();
        return l.length === 2 && l;
      }, "2 FG LPNs");
      assert(fg.map((l) => l.qty).join(",") === "40,5", "40 cans per pallet + 5");
      assert(fg.every((l) => l.qcStatus === "QUARANTINE"), "FG starts in QUARANTINE");
      S.fg = fg.map((l) => l.code);
      await action(page, "Complete order", { Note: "Line flush" }, "Complete");
      await until(async () => (await db.collection("production_orders").findOne({ code: { $regex: "^MO-" } })).status === "COMPLETED", "MO completed");
      await visit(page, `/production/${S.mo}`, { shot: "31-production-complete" });
      await visit(page, `/print/batch/${S.mo}`, { shot: "32-batch-record", expect: S.bulkLot });
    });
    await check("QC releases the finished goods; scanner puts them away to FG storage", async () => {
      const fgLot = (await db.collection("lpns").findOne({ code: S.fg[0] })).lotId;
      const insp = await db.collection("qc_inspections").findOne({ lotId: fgLot });
      assert(insp?.type === "FG", "FG inspection created");
      await passAndRelease(page, db, insp._id, ADMIN.password);
      for (const code of S.fg) {
        await visit(m, "/m/putaway");
        await scan(m, code);
        const first = m.locator("li.ring-2 span.mono").first();
        await first.waitFor();
        await scan(m, await first.innerText());
        assert(/PUT AWAY TO/.test(await verdict(m)), `FG ${code} put away`);
      }
    });
    await check("sales order: FEFO allocation, scanner pick to dispatch, signed dispatch checklist", async () => {
      await visit(page, "/outbound/new");
      await choose(page.getByLabel("Customer *"), /DEMO-TABLE/);
      await page.getByPlaceholder("Finished product").fill((await page.locator("#so-items option").evaluateAll((os) => os.map((o) => o.value))).find((v) => v.startsWith("DEMO-FG-CALBOR-20")));
      await page.getByPlaceholder(/^Qty/).fill("40");
      await page.getByRole("button", { name: "Create sales order" }).click();
      await page.waitForURL(/\/outbound\/[a-f0-9]{24}$/);
      S.so = page.url().split("/").pop();
      await action(page, "Allocate (FEFO)", {}, "Confirm");
      const tasks = await until(async () => {
        const t = await db.collection("tasks").find({ type: "PICK", status: "OPEN", refCode: { $regex: "^SO-" } }).toArray();
        return t.length > 0 && t;
      }, "SO pick tasks");
      for (const t of tasks) {
        await visit(m, "/m/pick");
        await m.getByRole("button", { name: new RegExp(t.code) }).click();
        await scan(m, t.lpnCode);
        assert(/PICKED/.test(await verdict(m)), `SO pick ${t.code}`);
      }
      await visit(page, `/outbound/${S.so}`);
      await page.getByRole("button", { name: "Dispatch", exact: true }).click();
      const dlg = page.getByRole("dialog");
      for (const cb of await dlg.locator('input[type="checkbox"]').all()) await cb.check();
      await dlg.getByLabel("Carrier").fill("Demo Freight");
      await dlg.getByLabel("Your password (approval)").fill(ADMIN.password);
      await page.screenshot({ path: join(shots, "40-dispatch-check.png") });
      await dlg.getByRole("button", { name: "Approve and ship" }).click();
      await page.waitForURL(/\/outbound\/shipments\/[a-f0-9]{24}$/);
      await visit(page, page.url().replace(BASE, ""), { shot: "41-shipment" });
      assert((await db.collection("sales_orders").findOne({})).status === "SHIPPED", "SO shipped");
    });
    await check("trace: from a raw calcium nitrate LPN forward to the customer, and back", async () => {
      const text = await visit(page, `/trace?q=${S.cn[0]}`, { shot: "50-trace-forward" });
      assert(text.includes("DEMO Tablelands Growers"), "recall reaches the customer");
      const back = await visit(page, `/trace?q=${S.fg[0]}`, { shot: "51-trace-back" });
      assert(back.includes("CN-2611-A") && back.includes("DEMO-4500101"), "trace back shows the supplier batch and PO");
    });
    await check("ledger balances with every LPN", async () => {
      const lpns = await db.collection("lpns").find({}).toArray();
      for (const l of lpns) {
        const sum = await db.collection("inventory_transactions").aggregate([{ $match: { lpnId: l._id } }, { $group: { _id: null, q: { $sum: "$qtyDelta" } } }]).next();
        const expected = l.status === "SHIPPED" ? 0 : l.qty; // a shipped LPN keeps its qty as the record of what left
        assert(Math.abs((sum?.q ?? 0) - expected) < 0.001, `${l.code}: ledger ${sum?.q} vs expected ${expected}`);
      }
    });
    await check("nightly job needs CRON_SECRET", async () => {
      const no = await page.request.get(`${BASE}/api/cron/nightly`);
      assert(no.status() === 401, `without secret: ${no.status()}`);
      const yes = await page.request.get(`${BASE}/api/cron/nightly`, { headers: { Authorization: "Bearer e2e-cron-secret-0123456789" } });
      assert(yes.ok(), `with secret: ${yes.status()}`);
    });
    await check("dashboard, reports and handheld screens after the run", async () => {
      await visit(page, "/", { shot: "02-dashboard-after" });
      await visit(page, "/reports", { shot: "60-reports" });
      await visit(page, "/inventory", { shot: "61-inventory" });
      await visit(m, `/m/lpn?code=${S.cn[0]}`, { shot: "27-scanner-lpn" });
    });
    await hand.close();
  } finally {
    await browser.close();
    stopServer(server);
    await mongo.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
  if (serverErrors.length) console.log(`\nServer log errors:\n${serverErrors.slice(0, 20).join("\n---\n")}`);
  process.exitCode = failed.length || serverErrors.length ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
