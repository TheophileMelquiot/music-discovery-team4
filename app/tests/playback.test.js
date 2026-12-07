"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium, devices } = require("playwright");
const { catalogue, pickNext } = require("../public/discovery.js");

const files = new Set(["/", "/index.html", "/app.js", "/catalogue.js", "/discovery.js", "/style.css",
  "/cratehop.png", "/fonts/space-grotesk-latin.woff2"]);
const base = process.env.APP_URL || "https://music-discovery.test/";
const origin = new URL(base).origin;
const deezer = "https://widget.deezer.com";

function serveLocal(route, pathname) {
  if (process.env.APP_URL) return route.continue();
  return route.fulfill({ path: path.join(__dirname, "../public", pathname === "/" ? "index.html" : pathname) });
}

function testAccount() {
  const profile = { id: 1, nickname: "PlaybackTest", revision: 0, progress: null, studyConsent: "test-consent" };
  return {
    profile,
    serve(route) {
      if (route.request().method() === "GET") return route.fulfill({ json: { profile } });
      if (route.request().postDataJSON().action === "track") return route.fulfill({ json: { studyConsent: profile.studyConsent } });
      profile.progress = route.request().postDataJSON().progress;
      profile.revision += 1;
      return route.fulfill({ json: { revision: profile.revision } });
    }
  };
}

async function checkWidget(page, track, { auto = true, theme = "dark", ready = true } = {}) {
  await page.locator("#card").waitFor();
  assert.equal(await page.locator("#title").innerText(), track.title);
  assert.equal(await page.locator("#cover").getAttribute("src"), track.cover);
  const spotify = new URL(await page.locator("#add-spotify").getAttribute("href"));
  assert.equal(spotify.origin, "https://open.spotify.com");
  assert.equal(decodeURIComponent(spotify.pathname), `/search/${track.title} ${track.artist}`);
  const locator = page.locator("#player iframe");
  assert.equal(await locator.count(), 1);
  const iframe = await locator.elementHandle();
  const url = new URL(await iframe.getAttribute("src"));
  assert.equal(url.pathname, `/widget/${theme}/track/${track.deezerId}`);
  assert.equal(url.searchParams.get("autoplay"), auto ? "1" : null);
  assert.match(await iframe.getAttribute("allow"), /autoplay/);
  const frame = await iframe.contentFrame();
  if (ready) await frame.getByRole("button", { name: "Simulated playback", includeHidden: true }).waitFor({ state: "attached" });
  return frame;
}

async function checkFirstScreen(page) {
  const layout = await page.evaluate(() => {
    const navigationTop = document.querySelector(".navigation").getBoundingClientRect().top;
    const brandRight = document.querySelector(".brand").getBoundingClientRect().right;
    const preferencesLeft = document.querySelector(".preferences").getBoundingClientRect().left;
    const essential = [...document.querySelectorAll("#artwork, #title, #artist, #show-player, #add-spotify, .reaction")];
    return {
      bottom: Math.min(navigationTop, window.visualViewport.height),
      brandFits: brandRight <= preferencesLeft,
      elements: essential.map(element => [element.id, element.getBoundingClientRect().bottom])
    };
  });
  assert.ok(layout.brandFits, "The header logo and name overlap the account controls.");
  for (const [id, bottom] of layout.elements) assert.ok(bottom <= layout.bottom, `${id} falls below the first screen (${bottom} > ${layout.bottom}).`);
}

async function swipeUp(page, context) {
  const { x, y, width, height } = await page.locator("#artwork").boundingBox();
  const cdp = await context.newCDPSession(page);
  const point = delta => ({ x: Math.round(x + width / 2), y: Math.round(y + height * 0.65 - delta) });
  try {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point(0)] });
    for (const distance of [25, 55, 85]) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point(distance)] });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally { await cdp.detach(); }
}

async function checkPlayback() {
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const ids = new Set(catalogue.map(track => String(track.deezerId)));
    const covers = new Set(catalogue.map(track => track.cover));
    const unexpected = [];
    const account = testAccount();
    let blockedId, blockedRequested = false;
    await context.route("**/*", route => {
      const address = route.request().url();
      const url = new URL(address);
      if (url.origin === deezer && ids.has(url.pathname.split("/").at(-1))) {
        if (route.request().isNavigationRequest() && url.pathname.endsWith(`/${blockedId}`)) {
          blockedRequested = true;
          return route.abort();
        }
        return route.fulfill({ contentType: "text/html; charset=utf-8", body: '<button onclick="parent.postMessage({ action: \'play\' }, \'*\')">Simulated playback</button>' });
      }
      if (covers.has(address)) {
        return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="500"/>' });
      }
      if (url.origin === origin) {
        if (url.pathname === "/api/account.php") return account.serve(route);
        if (files.has(url.pathname)) return serveLocal(route, url.pathname);
      }
      unexpected.push(address);
      return route.abort();
    });
    const page = await context.newPage();
    const reload = async () => {
      await page.waitForFunction(() => !accountSave);
      await page.reload();
      await page.locator("#account").waitFor();
    };
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(base);
    assert.equal(await page.locator("html").getAttribute("lang"), "en");
    assert.equal(await page.title(), "CrateHop · Music discovery");
    assert.equal(await page.locator(".brand").innerText(), "CrateHop");
    assert.equal(await page.locator('link[rel="icon"]').getAttribute("href"), "cratehop.png");
    await page.waitForFunction(() => document.querySelector(".brand-icon").naturalWidth === 96);
    const history = [];
    const votes = {};
    let slot = 0;
    // Predict each personalized card using the votes and dial at reservation time.
    const next = () => {
      const track = pickNext(catalogue, votes, history, 4, slot);
      history.push(track.id);
      if (Object.keys(votes).length) slot = (slot + 1) % 4;
      return track;
    };
    await page.locator("#card").waitFor();
    const starterUrl = new URL(await page.locator("#player iframe").getAttribute("src"));
    const first = catalogue.find(track => String(track.deezerId) === starterUrl.pathname.split("/").at(-1));
    assert.ok(first, "The starter widget uses a track from the catalogue.");
    history.push(first.id);
    const initial = await checkWidget(page, first, { auto: false });
    const prefetch = page.locator('link[rel="prefetch"]');
    assert.equal(await prefetch.count(), 0);
    await checkFirstScreen(page);
    assert.ok(!await page.locator("#player iframe").isVisible());
    await page.locator("#sound").tap();
    const enabled = await checkWidget(page, first);
    assert.ok(initial.isDetached());
    const queuedId = await page.evaluate(() => upcoming.draw.track.id);
    const queuedUrl = await prefetch.getAttribute("href");
    assert.ok(queuedUrl.endsWith(`/track/${catalogue.find(track => track.id === queuedId).deezerId}?tracklist=false&autoplay=1`));
    const dial = page.locator("#dial");
    const level = page.getByRole("slider", { name: "Exploration level" });
    await level.press("ArrowLeft");
    assert.equal(await level.inputValue(), "1");
    assert.equal(await level.getAttribute("aria-valuetext"), "Mostly familiar");
    const dialSize = await dial.boundingBox();
    await dial.tap({ position: { x: dialSize.width * .87, y: dialSize.height * .71 } });
    assert.equal(await level.inputValue(), "4");
    assert.equal(await page.locator("#level-name").innerText(), "Surprise me");
    assert.equal(await dial.evaluate(element => element.style.getPropertyValue("--angle")), "120deg");
    assert.ok(!enabled.isDetached());
    assert.equal(await prefetch.getAttribute("href"), queuedUrl);
    await reload();
    const restored = await checkWidget(page, first, { auto: false });
    assert.equal(await page.locator("#level").inputValue(), "4");
    const restoredQueue = await page.evaluate(() => ({
      id: upcoming.draw.track.id, requested: upcoming.draw.requested, seen: [...seen]
    }));
    const second = catalogue.find(track => track.id === restoredQueue.id);
    assert.equal(restoredQueue.requested, null);
    assert.deepEqual(restoredQueue.seen, [first.id]);
    await page.locator("#like").tap();
    votes[first.id] = 1;
    history.push(second.id);
    const secondFrame = await checkWidget(page, second);
    assert.ok(restored.isDetached());
    assert.equal(await page.locator("#count").innerText(), "1");

    const third = next();
    assert.ok((await prefetch.getAttribute("href")).includes(`/track/${third.deezerId}?`));
    await swipeUp(page, context);
    const thirdFrame = await checkWidget(page, third);
    assert.ok(secondFrame.isDetached());
    const unavailable = next();
    votes[third.id] = -1;
    blockedId = unavailable.deezerId;
    await page.locator("#dislike").click();
    await checkWidget(page, unavailable, { ready: false });
    for (let attempt = 0; attempt < 20 && !blockedRequested; attempt++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(blockedRequested, "The unavailable widget was requested.");
    assert.ok(thirdFrame.isDetached());
    await page.locator("#show-player").click();
    assert.ok(await page.locator("#open-deezer").isVisible());
    assert.equal(await page.locator("#open-deezer").getAttribute("href"), `https://www.deezer.com/en/track/${unavailable.deezerId}`);
    await page.keyboard.press("Escape");
    assert.ok(!await page.locator("#player iframe").isVisible());

    await page.locator("#skip").click();
    let current = next();
    let active = await checkWidget(page, current);
    // Only one iframe remains after several rapid skips.
    await page.evaluate(() => { for (let index = 0; index < 5; index++) document.getElementById("skip").click(); });
    for (let index = 0; index < 5; index++) current = next();
    const updated = await checkWidget(page, current);
    assert.ok(active.isDetached());
    active = updated;
    assert.equal(await page.locator("#count").innerText(), "1");

    await page.setViewportSize({ width: 1200, height: 920 });
    await page.locator("#format").click();
    assert.equal(Math.round((await page.locator("#shell").boundingBox()).width), 390);
    assert.equal(await page.locator("#title").innerText(), current.title);
    assert.ok(!active.isDetached());
    await page.setViewportSize({ width: 1200, height: 650 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await checkFirstScreen(page);
    await page.locator("#theme").click();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
    assert.ok(!active.isDetached());
    await page.locator("#format").click();
    assert.equal(Math.round((await page.locator("#shell").boundingBox()).width), 1200);
    await page.locator("#library").click();
    assert.ok(active.isDetached());
    assert.equal(await page.locator("#player iframe").count(), 0);
    assert.equal(await prefetch.count(), 0);
    await page.locator(".replay").click();
    const favorite = await checkWidget(page, first, { theme: "light" });
    await page.locator("#back").click();
    assert.ok(favorite.isDetached());
    await page.locator("#discover").click();
    const resumed = await checkWidget(page, current, { theme: "light" });
    await page.locator("#sound").click();
    assert.ok(resumed.isDetached());
    await checkWidget(page, current, { theme: "light", auto: false });
    assert.equal(await prefetch.count(), 0);

    await page.locator("#library").click();
    await page.locator(".replay").click();
    await checkWidget(page, first, { theme: "light", auto: false });
    await page.waitForFunction(() => !accountSave);
    const other = await context.newPage();
    await other.goto(base);
    await other.locator("#library").click();
    await other.getByRole("button", { name: /^Remove / }).click();
    await other.waitForFunction(() => !accountSave);
    await other.locator("#saved-empty").waitFor();
    await reload();
    assert.equal(await page.locator("#count").innerText(), "0");

    const long = catalogue.reduce((previous, track) => track.title.length > previous.title.length ? track : previous);
    const ambient = catalogue.find(track => track.subgenre === "Ambient");
    for (const [width, height] of [[320, 568], [360, 640], [390, 667], [390, 844]]) {
      await page.setViewportSize({ width, height });
      for (const track of [first, long, ambient]) {
        account.profile.progress = { current: track.id, seen: [track.id] };
        await reload();
        await page.evaluate(() => window.scrollTo(0, 0));
        await checkWidget(page, track, { theme: "light", auto: false });
        if (track === ambient) assert.equal(await page.locator("#tags span").first().textContent(), "Ambient");
        await checkFirstScreen(page);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        for (const action of ["#dislike", "#like", "#skip"]) {
          assert.ok(await page.locator(action).isVisible());
          assert.ok((await page.locator(action).boundingBox()).height >= 44);
        }
      }
      await page.keyboard.press("Tab");
      assert.ok(await page.evaluate(() => document.activeElement.matches(":focus-visible")));
    }
    account.profile.progress = { seen: catalogue.map(track => track.id) };
    await reload();
    assert.ok(await page.locator("#empty").isVisible());
    assert.equal(await page.locator("#player iframe").count(), 0);
    await page.locator("#restart").click();
    assert.ok(await page.locator("#card").isVisible());

    await page.locator("#like").click();
    await page.locator("#dislike").click();
    const beforeDial = await page.evaluate(() => ({ id: upcoming.draw.track.id, level }));
    await page.locator("#level").press("ArrowRight");
    await page.locator("#skip").click();
    const afterDial = await page.evaluate(() => ({
      id: current.id, pickedAtLevel: studyEvent("impression").level, nextLevel: upcoming.level, slot
    }));
    assert.deepEqual(afterDial, {
      id: beforeDial.id, pickedAtLevel: beforeDial.level, nextLevel: beforeDial.level + 1, slot: 0
    });
    await page.locator("#library").click();
    await page.locator("#reset-recommendations").click();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(await page.locator("#count").innerText(), "1");
    await page.locator("#reset-recommendations").click();
    await page.locator("#confirm-reset").click();
    await reload();
    await page.locator("#card").waitFor();
    assert.equal(await page.locator("#count").isVisible(), false);
    assert.equal(await page.locator("#level").inputValue(), "2");
    const progress = account.profile.progress;
    assert.deepEqual(progress.dislikes, []);
    assert.deepEqual(progress.seen, [progress.current]);
    assert.deepEqual(unexpected, []);
    assert.deepEqual(errors, []);
    console.log("Edge with a simulated widget: dial touch and keyboard input, swiping, votes, outage, favorites, themes, and first-screen controls at four sizes.");
  } finally { await browser.close(); }
}

async function checkRealPlayback() {
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  try {
    const context = await browser.newContext(devices["Pixel 7"]);
    const account = testAccount();
    await context.route(`${origin}/api/account.php`, route => account.serve(route));
    if (!process.env.APP_URL) {
      await context.route(`${origin}/**`, route => {
        const { pathname } = new URL(route.request().url());
        if (pathname === "/api/account.php") return account.serve(route);
        return files.has(pathname) ? serveLocal(route, pathname) : route.abort();
      });
    }
    await context.addInitScript(expectedOrigin => {
      if (location.origin === expectedOrigin) {
        window.addEventListener("playing", event => {
          if (!event.target.muted && event.target.volume > 0) window.testAudioStarted = Date.now();
        }, true);
      } else if (window === window.top) {
        const observer = new MutationObserver(records => {
          if (records.some(record => record.target.id === "title")) window.testCardShown = Date.now();
        });
        observer.observe(document, { childList: true, subtree: true });
      }
    }, deezer);
    const page = await context.newPage();
    await page.goto(base);
    await page.waitForFunction(() => document.getElementById("cover")?.naturalWidth > 200);
    const measurements = [];
    async function listen(action, gesture, changesCard) {
      const before = Date.now();
      await gesture();
      const active = page.locator("#player iframe");
      const handle = await active.elementHandle();
      const frame = await handle.contentFrame();
      assert.ok(!await active.isVisible());
      const plays = () => frame.waitForFunction(() => {
        const audio = document.querySelector("audio");
        return audio && !audio.paused && !audio.muted && audio.currentTime > 0.1 && window.testAudioStarted;
      }, null, { timeout: 8000, polling: 100 });
      let automatic = true, started;
      try { started = await (await plays()).jsonValue(); }
      catch {
        automatic = false;
        await page.locator("#show-player").tap();
        await frame.getByRole("button", { name: /^(Play|Lecture|Lire)$/i }).click();
        started = await (await plays()).jsonValue();
        await page.getByRole("button", { name: "Close player" }).tap();
      }
      const displayed = changesCard ? await page.evaluate(() => window.testCardShown) : before;
      const audio = frame.locator("audio");
      measurements.push({ action, title: await page.locator("#title").innerText(), automatic,
        delayMs: started - displayed, duration: Number((await audio.evaluate(element => element.duration)).toFixed(2)) });
      return frame;
    }
    const starting = await listen("Turn on sound", () => page.locator("#sound").tap(), false);
    const elapsed = () => starting.locator("audio").evaluate(audio => audio.currentTime);
    const beforeOpening = await elapsed();
    await page.locator("#show-player").tap();
    assert.ok(await page.locator("#player iframe").isVisible());
    await page.getByRole("button", { name: "Close player" }).tap();
    assert.ok(!await page.locator("#player iframe").isVisible());
    assert.ok(await elapsed() >= beforeOpening);
    const voted = await listen("Like", () => page.locator("#like").tap(), true);
    assert.ok(starting.isDetached());
    const swiped = await listen("Swipe up", () => swipeUp(page, context), true);
    assert.ok(voted.isDetached());
    await Promise.all([
      page.waitForEvent("framedetached", { predicate: frame => frame === swiped, timeout: 5000 }),
      page.locator("#library").tap()
    ]);
    assert.equal(await page.locator("#player iframe").count(), 0);
    await listen("Replay a favorite", () => page.locator(".replay").tap(), true);
    await page.locator("#back").tap();
    assert.equal(await page.locator("#player iframe").count(), 0);
    await page.locator("#discover").tap();
    await page.locator("#sound").tap();
    await page.locator("#show-player").tap();
    const manual = page.frameLocator("#player iframe");
    await manual.getByRole("button", { name: /^(Play|Lecture|Lire)$/i }).click();
    await manual.locator("audio").evaluate(audio => {
      if (!audio.paused) return;
      return new Promise((resolve, reject) => {
        audio.addEventListener("playing", resolve, { once: true });
        setTimeout(() => reject(new Error("The Deezer player did not start after pressing Play.")), 8000);
      });
    });
    await page.getByRole("button", { name: "Close player" }).tap();
    assert.ok(!await page.locator("#player iframe").isVisible());
    assert.ok(await manual.locator("audio").evaluate(audio => !audio.paused));
    console.table(measurements);
    if (process.env.APP_SCREENSHOTS) {
      await page.reload();
      await page.waitForFunction(() => document.getElementById("cover")?.naturalWidth > 200);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: path.join(process.env.APP_SCREENSHOTS, "music-discovery-mobile.png"), scale: "css" });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.screenshot({ path: path.join(process.env.APP_SCREENSHOTS, "music-discovery-desktop.png"), scale: "css" });
    }
  } finally { await browser.close(); }
}

const check = process.argv.includes("--real") ? checkRealPlayback : checkPlayback;
check().catch(error => { console.error(error); process.exitCode = 1; });
