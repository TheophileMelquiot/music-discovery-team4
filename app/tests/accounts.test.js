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

// Saisit le code dans le vrai formulaire et attend l'affichage du compte.
async function signIn(page, code) {
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByLabel("Personal access code").fill(code);
  await page.locator("#sign-in").click();
  await page.getByRole("button", { name: "Account", exact: true }).waitFor();
}

// Attend la confirmation du serveur après un geste dans le flux.
async function saveAfter(page, action) {
  const [response] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/api/account")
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
  const codeCommand = (...args) => execFileSync(php, ["app/accounts.php", ...args], { cwd, env, encoding: "utf8" })
    .match(/access code: ([a-f0-9-]+)/)[1];
  const serve = spawn(php, ["-d", `session.save_path="${data}"`, "-S", address, "-t", "app/public", "app/local.php"], {
    cwd, env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true
  });
  let browser;
  try {
    const [startup] = await Promise.race([
      once(serve.stderr, "data"),
      once(serve, "exit").then(([code]) => { throw new Error(`PHP server exited with status ${code}.`); }),
    ]);
    assert.match(String(startup), /started/i);
    const firstCode = codeCommand("create");
    const secondCode = codeCommand("create");
    browser = await chromium.launch({ channel: "msedge", headless: true });

    // Deux contextes indépendants évitent de partager des cookies ou des favoris locaux.
    const desktop = await browser.newContext({ baseURL });
    const phone = await browser.newContext({ baseURL, viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });
    for (const context of [desktop, phone]) {
      await context.route("https://**/*", route => route.abort());
    }
    const page = await desktop.newPage();
    const other = await phone.newPage();
    await page.goto("/");
    await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
    const endpoint = "/api/account";
    const rejected = await desktop.request.post(endpoint, { data: { action: "login", code: "incorrect" } });
    assert.equal(rejected.status(), 401);
    assert.equal((await desktop.request.post(endpoint, { data: { action: "save", profileId: 1 } })).status(), 401);
    await page.locator("#like").click();
    assert.equal(await page.locator("#count").innerText(), "1");
    await signIn(page, firstCode);
    assert.equal(await page.locator("#count").isVisible(), false);

    // Un vote, un dislike, un skip et le cadran doivent tous survivre à la reprise.
    await saveAfter(page, () => page.locator("#like").click());
    await saveAfter(page, () => page.locator("#dislike").click());
    await saveAfter(page, () => page.locator("#skip").click());

    // Simule une sauvegarde reçue par PHP dont la réponse se perd en route.
    await page.route("**/api/account", async route => {
      const saved = await route.fetch();
      assert.equal(saved.status(), 200);
      await route.abort();
    }, { times: 1 });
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

    // Le même code restaure la même carte sur un autre appareil et après rechargement.
    await other.goto("/");
    await signIn(other, firstCode);
    assert.equal(await other.locator("#title").innerText(), title);
    assert.equal(await other.locator("#level").inputValue(), "4");
    assert.equal(await other.locator("#count").innerText(), "1");
    await other.reload();
    await other.getByRole("button", { name: "Account", exact: true }).waitFor();
    assert.equal(await other.locator("#title").innerText(), title);

    // Une révision obsolète ou un autre compte ne peuvent écraser la progression.
    const stale = { action: "save", profileId: profile.id, revision: profile.revision - 1,
      progress: { ...profile.progress, level: 0 } };
    assert.equal((await phone.request.post(endpoint, { data: stale })).status(), 409);
    await other.locator("#account").click();
    await other.locator("#sign-out").click();
    await signIn(other, secondCode);
    const second = await (await phone.request.get(endpoint)).json();
    assert.equal(second.profile.progress, null);
    assert.equal((await phone.request.post(endpoint, { data: stale })).status(), 409);

    // La déconnexion rend les favoris invités, puis la réémission conserve le profil.
    await page.locator("#account").click();
    await page.locator("#sign-out").click();
    await page.getByRole("button", { name: "Sign in", exact: true }).waitFor();
    assert.equal(await page.locator("#count").innerText(), "1");
    await signIn(page, firstCode);
    const newCode = codeCommand("reissue", String(profile.id));
    assert.deepEqual(await (await desktop.request.get(endpoint)).json(), { profile: null });
    assert.equal((await desktop.request.post(endpoint, { data: { action: "login", code: firstCode } })).status(), 401);
    const renewed = await desktop.request.post(endpoint, { data: { action: "login", code: newCode } });
    assert.deepEqual((await renewed.json()).profile, profile);
    console.log("Verified account restore, profile isolation, stale saves, guest favorites, and code reissue.");
  } finally {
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
