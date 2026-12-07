"use strict";

const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const { mkdtempSync, rmSync } = require("node:fs");
const net = require("node:net");
const { once } = require("node:events");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

// Choisit un port local disponible pour isoler le test du serveur de développement.
async function localAddress() {
  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = `127.0.0.1:${listener.address().port}`;
  listener.close();
  await once(listener, "close");
  return address;
}

// Saisit les identifiants dans le vrai formulaire et attend l'affichage du compte.
async function authenticate(page, { nickname, pin, register = false, enroll = true }) {
  await page.locator("#account-dialog").waitFor();
  if (register) await page.getByRole("button", { name: "Create an account", exact: true }).click();
  await page.getByLabel("Nickname").fill(nickname);
  await page.getByLabel("4-digit PIN").fill(pin);
  await page.locator("#sign-in").click();
  await page.locator("#study-toggle, #account").filter({ visible: true }).waitFor();
  if (!enroll) return;
  const join = page.getByRole("button", { name: "Join study", exact: true });
  if (await join.isVisible()) await join.click();
  await page.getByRole("button", { name: "Account", exact: true }).waitFor();
}

// Attend la confirmation du serveur après un geste dans le flux.
async function saveAfter(page, action) {
  const [response] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/api/account.php")
      && response.request().method() === "POST" && response.request().postDataJSON().action === "save"),
    action(),
  ]);
  assert.equal(response.status(), 200);
}

// Vérifie la vraie reprise dans un second navigateur et l'isolation des profils.
async function checkAccounts() {
  const address = await localAddress();
  const baseURL = `http://${address}`;
  const data = mkdtempSync(path.join(os.tmpdir(), "onde-b-account-test-"));
  const php = process.env.ONDE_B_PHP || "php";
  const env = { ...process.env, ONDE_B_DATA_DIR: data };
  const cwd = path.join(__dirname, "../..");
  const codeCommand = (...args) => execFileSync(php, ["app/accounts.php", ...args], { cwd, env, encoding: "utf8" });
  const studyEvents = (id = 1) => JSON.parse(execFileSync(php, ["-r", `
    $db = new PDO('sqlite:' . getenv('ONDE_B_DATA_DIR') . '/accounts.sqlite');
    echo json_encode($db->query('SELECT event_type, track_id, session_key FROM tracking_events WHERE profile_id = ${id} ORDER BY occurred_ms, rowid')
        ->fetchAll(PDO::FETCH_ASSOC));
  `], { cwd, env, encoding: "utf8" }));
  const serve = spawn(php, ["-S", address, "-t", "app/public"], {
    cwd, env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true
  });
  let browser;
  let phone;
  const launchPhone = async () => {
    const context = await chromium.launchPersistentContext(path.join(data, "browser"), {
      channel: "msedge", headless: true, baseURL, viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true,
    });
    await context.route("https://**/*", route => route.abort());
    return context;
  };
  try {
    const [startup] = await Promise.race([
      once(serve.stderr, "data"),
      once(serve, "exit").then(([code]) => { throw new Error(`PHP server exited with status ${code}.`); }),
    ]);
    assert.match(String(startup), /started/i);
    const first = { nickname: "Crate-Test_1", pin: "0427" };
    const secondCredentials = { nickname: "Other", pin: "1243" };
    browser = await chromium.launch({ channel: "msedge", headless: true });

    const desktop = await browser.newContext({ baseURL });
    await desktop.route("https://**/*", route => route.abort());
    phone = await launchPhone();
    const page = await desktop.newPage();
    let other = phone.pages()[0];
    await page.goto("/");
    await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    assert.ok(await page.locator("#account-dialog").isVisible());
    assert.equal(await page.locator("#feed").isVisible(), false);
    assert.equal(await page.locator("#library").isVisible(), false);
    assert.equal(await page.locator("#player iframe").count(), 0);
    const endpoint = "/api/account.php";
    for (const pin of ["427", "04270", "42x7", 427]) {
      const rejected = await desktop.request.post(endpoint, { data: { action: "register", nickname: first.nickname, pin } });
      assert.equal(rejected.status(), 422);
    }
    assert.equal((await desktop.request.post(endpoint, { data: { action: "save", profileId: 1 } })).status(), 401);
    await authenticate(page, { ...first, register: true, enroll: false });
    const join = page.getByRole("button", { name: "Join study", exact: true });
    await join.waitFor();
    await page.keyboard.press("Escape");
    assert.ok(await join.isVisible());
    assert.equal(await page.locator("#feed").isVisible(), false);
    assert.equal(await page.locator("#player iframe").count(), 0);
    assert.deepEqual(studyEvents(), []);
    const beforeJoin = (await (await desktop.request.get(endpoint)).json()).profile;
    const withoutStudy = { action: "save", profileId: beforeJoin.id, revision: 0,
      progress: { current: null, level: 2, slot: 0, seen: [], likes: [], dislikes: [] } };
    assert.equal((await desktop.request.post(endpoint, { data: withoutStudy })).status(), 403);
    await join.click();
    await page.locator("#account").waitFor();
    assert.equal(await page.locator("#count").isVisible(), false);
    const starterTitle = await page.locator("#title").innerText();
    await page.reload();
    await page.getByRole("button", { name: "Account", exact: true }).waitFor();
    assert.equal(await page.locator("#title").innerText(), starterTitle);
    const duplicate = await phone.request.post(endpoint, { data: { action: "register", ...first, nickname: first.nickname.toLowerCase() } });
    assert.equal(duplicate.status(), 409);

    for (let attempt = 0; attempt < 6; attempt++) {
      const request = attempt % 2 ? phone.request : desktop.request;
      const nickname = attempt % 2 ? "LOCKED" : "Locked";
      const denied = await request.post(endpoint, { data: { action: "login", nickname, pin: "0000" } });
      assert.equal(denied.status(), attempt < 5 ? 401 : 429);
    }

    // Un vote, un dislike, un skip et le cadran doivent tous survivre à la reprise.
    await saveAfter(page, () => page.locator("#like").click());
    await saveAfter(page, () => page.locator("#dislike").click());
    await saveAfter(page, () => page.locator("#skip").click());

    // Simule une sauvegarde reçue par PHP dont la réponse se perd en route.
    let loseNextSave = true;
    await page.route("**/api/account.php", async route => {
      if (!loseNextSave || route.request().postDataJSON()?.action !== "save") return route.continue();
      loseNextSave = false;
      const saved = await route.fetch();
      assert.equal(saved.status(), 200);
      await route.abort();
    });
    await page.locator("#level").press("ArrowRight");
    await page.locator("#account-alert").waitFor();
    await page.locator("#level").press("ArrowRight");
    await page.locator("#account-alert").waitFor({ state: "hidden" });

    const title = await page.locator("#title").innerText();
    const { profile } = await (await desktop.request.get(endpoint)).json();
    assert.equal(profile.progress.likes.length, 1);
    assert.equal(profile.progress.dislikes.length, 1);
    assert.equal(profile.progress.seen.length, 4);
    assert.equal(profile.progress.level, 4);
    assert.equal(profile.revision, 5);

    // Le profil se restaure sur un autre appareil, après rechargement et après fermeture.
    await other.goto("/");
    const wrongPin = await phone.request.post(endpoint, { data: { action: "login", ...first, pin: "0428" } });
    assert.equal(wrongPin.status(), 401);
    await authenticate(other, { ...first, nickname: first.nickname.toLowerCase() });
    assert.equal(await other.locator("#title").innerText(), title);
    assert.equal(await other.locator("#level").inputValue(), "4");
    assert.equal(await other.locator("#count").innerText(), "1");
    await other.reload();
    await other.getByRole("button", { name: "Account", exact: true }).waitFor();
    assert.equal(await other.locator("#title").innerText(), title);
    const cookie = (await phone.cookies()).find(cookie => cookie.name === "onde_b");
    assert.ok(cookie.httpOnly && cookie.sameSite === "Strict");
    assert.ok(cookie.expires > Date.now() / 1000 + 29 * 24 * 60 * 60);
    await phone.close();
    phone = await launchPhone();
    other = phone.pages()[0];
    await other.goto("/");
    await other.getByRole("button", { name: "Account", exact: true }).waitFor();
    assert.equal(await other.locator("#title").innerText(), title);
    assert.equal(await other.locator("#count").innerText(), "1");

    // Une révision obsolète ou un autre compte ne peuvent écraser la progression.
    const stale = { action: "save", profileId: profile.id, revision: profile.revision - 1, studyConsent: profile.studyConsent,
      progress: { ...profile.progress, level: 0 } };
    assert.equal((await phone.request.post(endpoint, { data: stale })).status(), 409);
    await other.locator("#account").click();
    await other.locator("#sign-out").click();
    await other.getByRole("button", { name: "Sign in", exact: true }).waitFor();
    assert.deepEqual(await (await phone.request.get(endpoint)).json(), { profile: null });
    await authenticate(other, { ...secondCredentials, register: true });
    const second = await (await phone.request.get(endpoint)).json();
    assert.equal(second.profile.progress, null);
    assert.equal((await phone.request.post(endpoint, { data: stale })).status(), 409);

    // La déconnexion verrouille le flux, puis la réémission conserve le profil.
    await page.locator("#account").click();
    await page.locator("#sign-out").click();
    await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
    assert.equal(await page.locator("#feed").isVisible(), false);
    assert.equal(await page.locator("#player iframe").count(), 0);
    await authenticate(page, first);
    const newPin = codeCommand("reissue", String(profile.id)).match(/new PIN: (\d{4})/)[1];
    assert.deepEqual(await (await desktop.request.get(endpoint)).json(), { profile: null });
    assert.equal((await desktop.request.post(endpoint, { data: { action: "login", ...first } })).status(), 401);
    const renewed = await desktop.request.post(endpoint, { data: { action: "login", ...first, pin: newPin } });
    assert.deepEqual((await renewed.json()).profile, profile);

    await page.reload();
    await page.getByRole("button", { name: "Account", exact: true }).waitFor();
    await page.locator("#library").click();
    await page.locator("#reset-recommendations").click();
    await saveAfter(page, () => page.locator("#confirm-reset").click());
    const reset = (await (await desktop.request.get(endpoint)).json()).profile.progress;
    assert.deepEqual(reset, { current: reset.current, level: 2, slot: 0, seen: [reset.current], likes: [], dislikes: [] });

    await other.locator("#account").click();
    await other.locator("#sign-out").click();
    await authenticate(other, { ...first, pin: newPin });
    assert.equal(await other.locator("#count").isVisible(), false);
    assert.equal(await other.locator("#level").inputValue(), "2");
    assert.equal(await other.locator("#title").innerText(), await page.locator("#title").innerText());

    await page.locator("#account").click();
    await page.locator("#study-toggle").click();
    await join.waitFor();
    assert.deepEqual(studyEvents(), []);
    assert.equal(await page.locator("#feed").isVisible(), false);
    const [tracked] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith(endpoint)
        && response.request().postDataJSON()?.action === "track"),
      join.click(),
    ]);
    const impression = tracked.request().postDataJSON();
    assert.equal(tracked.status(), 200);
    assert.equal((await desktop.request.post(endpoint, { data: impression })).status(), 200);

    await saveAfter(page, () => page.locator("#like").click());
    const events = studyEvents();
    assert.equal(events.filter(event => event.event_type === "impression" && event.track_id === reset.current).length, 1);
    const like = events.find(event => event.event_type === "like");
    assert.equal(like.track_id, reset.current);
    assert.equal(like.session_key, events[0].session_key);

    await page.locator("#account").click();
    await page.locator("#study-toggle").click();
    await join.waitFor();
    assert.equal((await phone.request.post(endpoint, { data: impression })).status(), 200);
    assert.deepEqual(studyEvents(), []);
    const afterWithdrawal = (await (await desktop.request.get(endpoint)).json()).profile;
    assert.equal(afterWithdrawal.studyConsent, null);
    assert.deepEqual(afterWithdrawal.progress.likes, [reset.current]);

    await join.click();
    await page.locator("#account").waitFor();
    await desktop.clearCookies();
    await page.locator("#skip").click();
    await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
    assert.equal(await page.locator("#feed").isVisible(), false);
    assert.equal(await page.locator("#player iframe").count(), 0);

    console.log("Verified required sign-in and study enrollment, registration, progress, session expiry, and deletion of study activity.");
  } finally {
    if (phone) await phone.close();
    if (browser) await browser.close();
    if (serve.pid && serve.exitCode === null && serve.signalCode === null) {
      const closed = once(serve, "exit");
      serve.kill();
      await closed;
    }
    assert.equal(path.dirname(data), path.resolve(os.tmpdir()));
    rmSync(data, { force: true, recursive: true });
  }
}

checkAccounts().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
