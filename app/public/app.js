"use strict";

const el = id => document.getElementById(id);
const player = el("player");
const audioControls = el("audio-controls");
const accountDialog = el("account-dialog");
const resetDialog = el("reset-dialog");
const artwork = el("artwork");
const dial = el("dial");
const dialMarks = [...dial.querySelectorAll(".dial-marks i")];
const slider = el("level");
const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const widgetOrigin = "https://widget.deezer.com";
const tracksById = new Map(catalogue.map(track => [track.id, track]));
const key = "music-discovery.v1.";
const appVersion = "1.1.0";
const labels = ["Stay close", "Mostly familiar", "Balanced", "Adventurous", "Surprise me"];
const help = ["Focus on what you know.", "One adventurous pick in four.", "Two adventurous picks in four.", "Three adventurous picks in four.", "Focus on less familiar artists and styles."];
const votes = Object.create(null);
let seen = [], current = null, level = 2, slot = 0, replay = null;
let libraryOpen = false, autoSound = "unset", phone = false, theme = "dark";
let storageWarning = "", widget = null;
let profile = null, accountSave = null, accountFailure = null;
let pendingProgress = false, unconfirmedProgress = null;
const pendingStudyEvents = [];
let draw = null, impressionRecorded = false;
let accountBusy = false;
let sleeveMotion;

function announce(message = "") {
  el("status").textContent = [message, storageWarning].filter(Boolean).join(" ");
}

// Charge la progression d'un seul profil et ignore les morceaux retirés du catalogue.
function applyProgress(state, likes = []) {
  for (const id of Object.keys(votes)) delete votes[id];
  for (const id of likes) {
    if (tracksById.has(id)) votes[id] = 1;
  }
  if (Array.isArray(state.dislikes)) {
    for (const id of state.dislikes) if (tracksById.has(id) && !votes[id]) votes[id] = -1;
  }
  seen = Array.isArray(state.seen) ? [...new Set(state.seen.filter(id => tracksById.has(id)))] : [];
  current = (!votes[state.current] && tracksById.get(state.current)) || null;
  draw = null;
  impressionRecorded = false;
  replay = (votes[state.replay] === 1 && tracksById.get(state.replay)) || null;
  level = Number.isInteger(state.level) && labels[state.level] ? state.level : 2;
  slot = Number.isInteger(state.slot) && state.slot >= 0 ? state.slot % 4 : 0;
  autoSound = ["on", "off"].includes(state.autoSound) ? state.autoSound : "unset";
}

// Lit le thème et le format du navigateur pour l'invité comme pour les comptes.
function restoreDevicePreferences() {
  try {
    const storedTheme = localStorage.getItem(key + "theme");
    if (["light", "dark"].includes(storedTheme)) theme = storedTheme;
    phone = localStorage.getItem(key + "phone") === "1";
  } catch {
    storageWarning = "Storage is unavailable. Your choices are still available on this page.";
  }
}

// Restaure les données de l'invité enregistrées avant la connexion.
function restoreGuest() {
  const likes = [];
  let state = {};
  try {
    // One key per track keeps favorites compatible with the original version and other tabs.
    for (const track of catalogue) {
      if (localStorage.getItem(key + track.id) === "1") likes.push(track.id);
    }
    state = JSON.parse(sessionStorage.getItem(key + "session") || "{}") || {};
  } catch {
    storageWarning = "Storage is unavailable. Your choices are still available on this page.";
  }
  applyProgress(state, likes);
}

// Enregistre la progression au bon endroit selon le profil actif.
function persistSession(progressChanged = false) {
  if (profile) {
    if (progressChanged) {
      pendingProgress = true;
      window.addEventListener("beforeunload", warnBeforeLeaving);
      void flushAccountProgress();
    }
    return;
  }
  try {
    const dislikes = Object.keys(votes).filter(id => votes[id] === -1);
    sessionStorage.setItem(key + "session", JSON.stringify({ current: current?.id, replay: replay?.id, seen, dislikes, level, slot, autoSound }));
  } catch {
    storageWarning = "This tab can’t save your progress.";
  }
}

// Le navigateur prévient l'utilisateur si une sauvegarde est encore en cours ou en échec.
function warnBeforeLeaving(event) {
  event.preventDefault();
  event.returnValue = true;
}

function writePreference(name, value) {
  try {
    if (value === null) localStorage.removeItem(key + name);
    else localStorage.setItem(key + name, value);
  } catch {
    storageWarning = "This change applies to this page only.";
  }
}

function saveLike(id, liked) {
  if (liked) votes[id] = 1;
  else delete votes[id];
  if (!profile) writePreference(id, liked ? "1" : null);
}

// Keep the HTTP status so the account UI can distinguish conflicts from network errors.
async function requestAccount(data) {
  const options = { signal: AbortSignal.timeout(8000) };
  if (data) {
    options.method = "POST";
    options.headers = { "Content-Type": "application/json" };
    options.body = JSON.stringify(data);
    // Un dernier envoi peut se terminer après la fermeture de la page.
    options.keepalive = ["save", "track"].includes(data.action) && options.body.length < 64000;
  }
  const response = await fetch("api/account.php", options);
  const json = response.headers.get("Content-Type")?.includes("application/json") ? await response.json() : null;
  if (!response.ok || !json) {
    throw Object.assign(new Error(json?.error || "The account service is unavailable."), { status: response.status });
  }
  return json;
}

function studyEvent(type, track = current) {
  const ranked = track && draw?.track === track ? draw : null;
  const pool = adventurous => adventurous ? "adventurous" : "familiar";
  return {
    id: crypto.randomUUID(), type, track: track?.id ?? null, time: Date.now(), level, version: appVersion,
    requested: ranked ? (ranked.requested === null ? "starter" : pool(ranked.requested)) : null,
    actual: ranked ? (ranked.requested === null ? "starter" : pool(ranked.adventure)) : null
  };
}

function queueStudyEvent(type, track) {
  if (profile?.studyConsent) pendingStudyEvents.push(studyEvent(type, track));
}

async function recordStudyImpression() {
  if (!profile?.studyConsent || !current || replay || libraryOpen || impressionRecorded
    || accountDialog.open || audioControls.open || document.hidden) return;
  const rect = artwork.getBoundingClientRect();
  if (rect.height === 0 || rect.bottom <= 0 || rect.top >= window.innerHeight) return;
  impressionRecorded = true;
  const data = { action: "track", profileId: profile.id, studyConsent: profile.studyConsent, events: [studyEvent("impression")] };
  try {
    await requestAccount(data);
  } catch (error) {
    if ((!error.status || error.status >= 500) && profile?.studyConsent === data.studyConsent) {
      // Reuse the same event ID if the response was lost.
      await requestAccount(data).catch(() => {});
    }
  }
}

function updateStudySettings() {
  el("study-settings").hidden = !profile;
  el("study-toggle").textContent = profile?.studyConsent ? "Leave study and delete activity" : "Join study";
}

// Rend une erreur de sauvegarde visible dans le flux et dans le dialogue.
function showAccountStatus(message = "") {
  const reload = accountFailure?.status === 401 || accountFailure?.status === 409;
  let warning = "Your latest changes are unsaved. Open Account to retry.";
  if (reload) {
    warning = pendingProgress || unconfirmedProgress
      ? "Reload to resume from the server. Your latest changes are unsaved."
      : "Your session changed. Reload the page to continue.";
  }
  el("account-alert").hidden = !accountFailure;
  el("account-alert").textContent = accountFailure ? warning : "";
  const status = el("account-status");
  status.textContent = message || (accountFailure ? warning : "");
  status.hidden = !status.textContent;
  el("retry-save").hidden = !accountFailure || reload;
  el("reload-progress").hidden = !reload;
}

// Écrit les changements dans l'ordre et regroupe ceux arrivés pendant un envoi.
function flushAccountProgress() {
  if (accountSave) return accountSave;
  const unsaved = pendingProgress || unconfirmedProgress !== null;
  if (!unsaved || accountFailure?.status === 401 || accountFailure?.status === 409) {
    return Promise.resolve(!unsaved);
  }
  accountSave = (async () => {
    while (pendingProgress || unconfirmedProgress) {
      // Si la réponse se perd, renvoie le même instantané avant d'écrire le suivant.
      if (!unconfirmedProgress) {
        const events = pendingStudyEvents.splice(0, 250);
        pendingProgress = pendingStudyEvents.length > 0;
        const ids = Object.keys(votes);
        unconfirmedProgress = {
          studyConsent: profile.studyConsent, events,
          progress: {
            current: current?.id ?? null, seen: [...seen], level, slot,
            likes: ids.filter(id => votes[id] === 1),
            dislikes: ids.filter(id => votes[id] === -1)
          }
        };
      }
      try {
        const saved = await requestAccount({
          action: "save", profileId: profile.id, revision: profile.revision, ...unconfirmedProgress
        });
        profile.revision = saved.revision;
        unconfirmedProgress = null;
      } catch (error) {
        accountFailure = error;
        showAccountStatus();
        return false;
      }
    }
    accountFailure = null;
    window.removeEventListener("beforeunload", warnBeforeLeaving);
    showAccountStatus();
    return true;
  })().finally(() => { accountSave = null; });
  return accountSave;
}

// Charge le compte ou l'invité et ouvre sa carte dans le flux.
function openProfile(nextProfile) {
  profile = nextProfile;
  if (profile) {
    storageWarning = "";
    const progress = profile.progress || {};
    applyProgress(progress, progress.likes);
  } else {
    restoreGuest();
  }
  el("account").textContent = profile ? "Account" : "Sign in";
  el("account-title").textContent = profile ? "Account" : "Sign in";
  el("account-login").hidden = Boolean(profile);
  el("account-actions").hidden = !profile;
  updateStudySettings();
  updatePreferences();
  if (!current) advance(!profile);
  displayCard(false);
  announce();
}

// Empêche les doubles clics et garde le dialogue ouvert pendant un changement de session.
function setAccountBusy(busy) {
  accountBusy = busy;
  for (const id of ["close-account", "sign-in", "sign-out", "retry-save", "reload-progress", "study-toggle"]) {
    el(id).disabled = busy;
  }
}

function setIcon(button, name) {
  button.querySelector("use").setAttribute("href", `#icon-${name}`);
}

function updatePreferences() {
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]').content = theme === "dark" ? "#11131b" : "#e4e9f2";
  const themeButton = el("theme");
  const label = theme === "dark" ? "Switch to light theme" : "Switch to dark theme";
  themeButton.title = label;
  themeButton.setAttribute("aria-label", label);
  setIcon(themeButton, theme === "dark" ? "sun" : "moon");
  el("shell").classList.toggle("phone", phone);
  const formatButton = el("format");
  const formatLabel = phone ? "Desktop view" : "Phone view";
  formatButton.title = formatLabel;
  formatButton.setAttribute("aria-label", formatLabel);
  formatButton.setAttribute("aria-pressed", String(phone));
  formatButton.querySelector("span").textContent = formatLabel;
  setIcon(formatButton, phone ? "screen" : "phone");
}

// Choisit la prochaine carte à partir de la progression active.
function advance(save = true) {
  draw = rankNext(catalogue, votes, seen, level, slot);
  current = draw?.track ?? null;
  impressionRecorded = false;
  if (current) {
    seen.push(current.id);
    if (Object.keys(votes).length) slot = (slot + 1) % 4;
  }
  if (save) persistSession(true);
}

function stopAudio() {
  // Removing the widget stops ongoing and pending playback.
  widget = null;
  player.replaceChildren();
}

function updateSound() {
  const sound = el("sound");
  const active = autoSound === "on";
  sound.setAttribute("aria-label", active ? "Turn off automatic playback" : "Turn on automatic playback");
  sound.setAttribute("aria-pressed", String(active));
  sound.querySelector("span").textContent = active ? "Sound on" : "Turn on sound";
  setIcon(sound, active ? "sound" : "mute");
}

function mountAudio(track) {
  const iframe = document.createElement("iframe");
  iframe.title = `Deezer preview: ${track.title} by ${track.artist}`;
  const url = new URL(`/widget/${theme}/track/${track.deezerId}`, widgetOrigin);
  url.searchParams.set("tracklist", "false");
  // The widget accepts this setting. The browser decides whether sound can start.
  if (autoSound === "on") url.searchParams.set("autoplay", "1");
  iframe.src = url;
  iframe.allow = "autoplay; encrypted-media; clipboard-write";
  iframe.addEventListener("error", () => {
    if (widget === iframe) announce("The Deezer player is unavailable. Use the Deezer link to open this track.");
  });
  widget = iframe;
  player.replaceChildren(iframe);
  el("open-deezer").href = `https://www.deezer.com/en/track/${track.deezerId}`;
}

function updateLevel() {
  slider.value = level;
  dial.style.setProperty("--angle", `${(level - 2) * 60}deg`);
  dialMarks.forEach((mark, index) => mark.classList.toggle("active", index === level));
  el("level-name").textContent = labels[level];
  slider.setAttribute("aria-valuetext", labels[level]);
  el("level-help").textContent = Object.keys(votes).length ? help[level]
    : "This setting takes effect after your first vote.";
}

function setLevel(value) {
  if (value === level) return;
  level = value;
  slot = 0;
  updateLevel();
  queueStudyEvent("dial");
  persistSession(true);
}

function turnDial(event) {
  const { x, y, width, height } = dial.getBoundingClientRect();
  const horizontal = event.clientX - x - width / 2;
  const vertical = event.clientY - y - height / 2;
  if (Math.hypot(horizontal, vertical) < width * .12) return;
  const angle = Math.atan2(horizontal, -vertical) * 180 / Math.PI;
  // The sector below the dial separates its two stops.
  if (Math.abs(angle) <= 150) setLevel(Math.max(0, Math.min(4, Math.round(angle / 60) + 2)));
}

function updateNavigation() {
  const inLibrary = libraryOpen || Boolean(replay);
  el("discover").removeAttribute("aria-current");
  el("library").removeAttribute("aria-current");
  el(inLibrary ? "library" : "discover").setAttribute("aria-current", "page");
  const count = Object.values(votes).filter(vote => vote === 1).length;
  el("count").textContent = count;
  el("count").hidden = !count;
}

function displayCard(focus = true) {
  stopAudio();
  audioControls.close();
  const track = replay || current;
  libraryOpen = false;
  el("saved").hidden = true;
  el("feed").hidden = false;
  el("card").hidden = !track;
  el("empty").hidden = Boolean(track);
  el("feed-footer").hidden = !track || Boolean(replay);
  updateNavigation();
  if (!track) {
    el("restart").hidden = catalogue.every(item => votes[item.id]);
    el("end-note").textContent = el("restart").hidden ? "You’ve rated every track." : "Open your favorites or give skipped tracks another try.";
    if (focus) el("empty").querySelector("h1").focus({ preventScroll: true });
    return;
  }
  el("title").textContent = track.title;
  el("artist").textContent = track.artist;
  el("album").textContent = track.album;
  el("add-spotify").href = `https://open.spotify.com/search/${encodeURIComponent(`${track.title} ${track.artist}`)}`;
  el("card").classList.toggle("long-metadata", track.title.length > 44 || track.artist.length > 30 || track.album.length > 46);
  const tags = new Set([track.subgenre, track.mood].filter(Boolean));
  el("tags").replaceChildren(...Array.from(tags, tag => {
    const chip = document.createElement("span");
    chip.textContent = tag;
    return chip;
  }));
  const cover = el("cover");
  cover.hidden = !track.cover;
  el("cover-error").hidden = Boolean(track.cover);
  cover.alt = `Cover for ${track.album}`;
  if (track.cover) cover.src = track.cover;
  else cover.removeAttribute("src");
  sleeveMotion?.cancel();
  if (focus && !reduceMotion.matches) {
    sleeveMotion = artwork.animate([
      { opacity: .68, transform: "perspective(860px) translateY(11px) rotateX(-7deg)" },
      { opacity: 1, transform: "none" }
    ], { duration: 260, easing: "cubic-bezier(.22, .77, .31, 1)" });
  }
  mountAudio(track);
  el("reactions").hidden = Boolean(replay);
  el("explore").hidden = Boolean(replay);
  el("back").hidden = !replay;
  updateLevel();
  updateSound();
  if (focus) {
    window.scrollTo(0, 0);
    el("title").focus({ preventScroll: true });
  }
  requestAnimationFrame(recordStudyImpression);
}

function showLibrary(focus = true) {
  stopAudio();
  audioControls.close();
  libraryOpen = true;
  if (replay) {
    replay = null;
    persistSession();
  }
  el("feed").hidden = true;
  el("saved").hidden = false;
  updateNavigation();
  const liked = catalogue.filter(track => votes[track.id] === 1);
  el("saved-empty").hidden = Boolean(liked.length);
  el("saved-note").hidden = !liked.length;
  el("saved-note").textContent = `${liked.length} ${liked.length === 1 ? "saved track" : "saved tracks"}`;
  el("saved-list").replaceChildren();
  for (const track of liked) {
    const row = document.createElement("li");
    const play = document.createElement("button");
    play.className = "replay";
    const thumbnail = document.createElement("img");
    thumbnail.src = track.cover;
    thumbnail.alt = "";
    thumbnail.loading = "lazy";
    const metadata = document.createElement("span");
    metadata.className = "saved-meta";
    metadata.textContent = track.title;
    const artist = document.createElement("small");
    artist.textContent = track.artist;
    metadata.append(artist);
    const playIcon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", "#icon-play");
    playIcon.setAttribute("aria-hidden", "true");
    playIcon.append(use);
    play.append(thumbnail, metadata, playIcon);
    play.setAttribute("aria-label", `Replay ${track.title}, ${track.artist}`);
    play.onclick = () => {
      replay = track;
      if (autoSound === "unset") autoSound = "on";
      persistSession();
      displayCard();
    };
    const remove = document.createElement("button");
    remove.className = "quiet remove";
    remove.textContent = "Remove";
    remove.setAttribute("aria-label", `Remove ${track.title} from favorites`);
    remove.onclick = () => {
      saveLike(track.id, false);
      queueStudyEvent("remove_like", track);
      if (profile) persistSession(true);
      showLibrary();
      announce("Removed from favorites.");
    };
    row.append(play, remove);
    el("saved-list").append(row);
  }
  if (focus) {
    window.scrollTo(0, 0);
    el("saved-title").focus({ preventScroll: true });
  }
}

function react(vote, gesture = false) {
  if (!current || replay || libraryOpen) return;
  void recordStudyImpression();
  queueStudyEvent(vote === 1 ? "like" : vote === -1 ? "dislike" : "skip");
  // Stop the player before picking a track to avoid overlap during rapid gestures.
  stopAudio();
  if (!gesture && autoSound === "unset") autoSound = "on";
  if (vote === 1) saveLike(current.id, true);
  if (vote === -1) votes[current.id] = -1;
  advance();
  displayCard();
  announce(vote === 1 ? "Added to favorites." : vote === -1 ? "Vote recorded." : "");
}

el("like").onclick = () => react(1);
el("dislike").onclick = () => react(-1);
el("skip").onclick = () => react(0);
slider.oninput = () => setLevel(Number(slider.value));
dial.addEventListener("pointerdown", event => {
  if (event.button !== 0 || !event.isPrimary) return;
  event.preventDefault();
  slider.focus({ preventScroll: true });
  dial.setPointerCapture(event.pointerId);
  turnDial(event);
});
dial.addEventListener("pointermove", event => {
  if (dial.hasPointerCapture(event.pointerId)) turnDial(event);
});
el("restart").onclick = () => { seen = []; slot = 0; advance(); displayCard(); announce(); };
el("library").onclick = el("back").onclick = el("open-library").onclick = () => { announce(); showLibrary(); };
el("reset-recommendations").onclick = () => resetDialog.showModal();
el("confirm-reset").onclick = () => {
  if (!profile) {
    for (const id of Object.keys(votes)) if (votes[id] === 1) writePreference(id, null);
  }
  applyProgress({ autoSound });
  queueStudyEvent("reset", null);
  resetDialog.close();
  advance();
  displayCard();
  announce("Recommendations reset.");
};
el("discover").onclick = el("back-to-feed").onclick = () => {
  if (!libraryOpen && !replay) return;
  replay = null;
  persistSession();
  displayCard();
  announce();
};
el("theme").onclick = () => { theme = theme === "dark" ? "light" : "dark"; writePreference("theme", theme); updatePreferences(); };
el("format").onclick = () => { phone = !phone; writePreference("phone", phone ? "1" : null); updatePreferences(); };

// Le dialogue garde la progression active jusqu'à ce que le serveur confirme la connexion.
el("account").onclick = () => {
  showAccountStatus();
  accountDialog.showModal();
  if (!profile) el("access-code").focus();
};
accountDialog.addEventListener("cancel", event => {
  if (accountBusy) event.preventDefault();
});
accountDialog.addEventListener("close", () => {
  el("account-login").reset();
  void recordStudyImpression();
});

el("study-toggle").onclick = async () => {
  if (accountBusy || !profile) return;
  setAccountBusy(true);
  const enabled = !profile.studyConsent;
  try {
    const result = await requestAccount({ action: "study", profileId: profile.id, enabled });
    profile.studyConsent = result.studyConsent;
    if (!enabled) {
      pendingStudyEvents.length = 0;
      if (unconfirmedProgress) unconfirmedProgress.events = [];
    }
    impressionRecorded = false;
    updateStudySettings();
    showAccountStatus(enabled ? "You joined the study." : "You left the study and your activity was deleted.");
  } catch {
    showAccountStatus("Could not change your study preference. Try again.");
  } finally {
    setAccountBusy(false);
  }
};
el("account-login").onsubmit = async event => {
  event.preventDefault();
  if (accountBusy || profile) return;
  setAccountBusy(true);
  showAccountStatus();
  try {
    const result = await requestAccount({ action: "login", code: el("access-code").value });
    openProfile(result.profile);
    accountDialog.close();
  } catch (error) {
    showAccountStatus(error.status === 401 ? error.message : "Could not sign in. Try again.");
  } finally {
    setAccountBusy(false);
  }
};

// Attend les sauvegardes avant de retourner au profil invité.
el("sign-out").onclick = async () => {
  if (accountBusy || !profile) return;
  setAccountBusy(true);
  try {
    if (!await flushAccountProgress()) return;
    await requestAccount({ action: "logout", profileId: profile.id });
    openProfile(null);
    accountDialog.close();
  } catch (error) {
    if (error.status === 401 || error.status === 409) {
      accountFailure = error;
      showAccountStatus("Your session changed. Reload the page to continue.");
    } else {
      showAccountStatus("Could not sign out. Try again.");
    }
  } finally {
    setAccountBusy(false);
  }
};
el("retry-save").onclick = () => { void flushAccountProgress(); };
el("reload-progress").onclick = () => {
  window.removeEventListener("beforeunload", warnBeforeLeaving);
  window.location.reload();
};

// Opening the controls keeps the active player and preview in place.
el("show-player").onclick = () => audioControls.showModal();
audioControls.addEventListener("close", recordStudyImpression);
document.addEventListener("visibilitychange", recordStudyImpression);
new IntersectionObserver(entries => {
  if (entries[0].isIntersecting) void recordStudyImpression();
}).observe(artwork);
el("sound").onclick = () => {
  autoSound = autoSound === "on" ? "off" : "on";
  updateSound();
  persistSession();
  stopAudio();
  mountAudio(replay || current);
};
el("cover").onerror = () => { el("cover").hidden = true; el("cover-error").hidden = false; };

window.addEventListener("message", event => {
  // A widget message signals a playback request. Detecting actual playback requires a separate check.
  if (event.origin !== widgetOrigin || event.source !== widget?.contentWindow || event.data?.action !== "play" || autoSound !== "unset") return;
  autoSound = "on";
  updateSound();
  persistSession();
});
window.addEventListener("pagehide", stopAudio);
window.addEventListener("pageshow", event => {
  if (event.persisted && !libraryOpen && (replay || current) && !widget) mountAudio(replay || current);
});

const interactive = target => target.closest("button, a, input, iframe");
const atBottom = () => window.scrollY + document.documentElement.clientHeight >= document.documentElement.scrollHeight - 3;
let touchStart = null;
function resetSwipe() {
  touchStart = null;
  artwork.style.removeProperty("--swipe-lift");
}

el("card").addEventListener("touchstart", event => {
  resetSwipe();
  if (event.touches.length !== 1 || interactive(event.target)) return;
  const touch = event.touches[0];
  const onArtwork = artwork.contains(event.target) && !replay;
  touchStart = { x: touch.clientX, y: touch.clientY, id: current?.id, onArtwork, eligible: onArtwork || atBottom() };
}, { passive: true });
el("card").addEventListener("touchmove", event => {
  if (!touchStart?.onArtwork || reduceMotion.matches) return;
  const touch = event.touches[0];
  const up = touchStart.y - touch.clientY;
  const lift = up > Math.abs(touchStart.x - touch.clientX) ? Math.min(14, up * .17) : 0;
  artwork.style.setProperty("--swipe-lift", `${-lift}px`);
}, { passive: true });
el("card").addEventListener("touchcancel", resetSwipe);
el("card").addEventListener("touchend", event => {
  const start = touchStart;
  resetSwipe();
  if (!start?.eligible || current?.id !== start.id || event.touches.length) return;
  const touch = event.changedTouches[0];
  const up = start.y - touch.clientY;
  if (up >= 52 && up > 1.4 * Math.abs(touch.clientX - start.x)) react(0, true);
}, { passive: true });
let wheelTime = 0;
let wheelDistance = 0;
el("feed").addEventListener("wheel", event => {
  if (event.ctrlKey || event.deltaY <= 0 || Math.abs(event.deltaX) >= event.deltaY || event.target.closest(".explore")) return;
  const now = performance.now();
  if (now - wheelTime > 200) wheelDistance = 0;
  wheelTime = now;
  if (!atBottom() && !event.target.closest(".artwork")) return;
  if (wheelDistance === Infinity) return;
  wheelDistance += event.deltaMode ? 42 * event.deltaY : event.deltaY;
  if (wheelDistance < 46) return;
  event.preventDefault();
  wheelDistance = Infinity;
  react(0, true);
}, { passive: false });
window.addEventListener("keydown", event => {
  if (event.key === "ArrowDown" && !event.repeat && !interactive(event.target) && atBottom() && !libraryOpen && !replay && current) {
    event.preventDefault();
    react(0, true);
  }
});

window.addEventListener("storage", event => {
  if (event.storageArea !== localStorage || (event.key !== null && !event.key.startsWith(key))) return;
  if (event.key === key + "theme" || event.key === key + "phone") {
    if (event.key.endsWith("theme")) theme = event.newValue === "light" ? "light" : "dark";
    else phone = event.newValue === "1";
    updatePreferences();
    return;
  }
  if (profile) return;
  const track = tracksById.get(event.key?.slice(key.length));
  if (!track && event.key !== null) return;
  if (track && event.newValue === "1") votes[track.id] = 1;
  else {
    for (const item of track ? [track] : catalogue) if (votes[item.id] === 1) delete votes[item.id];
  }
  const previous = current;
  if (current && votes[current.id]) advance();
  if (libraryOpen || (replay && !votes[replay.id])) showLibrary(false);
  else if (!replay && current !== previous) displayCard(false);
  else { updateNavigation(); updateLevel(); }
});

// Le serveur statique peut encore ouvrir le prototype en mode invité.
async function start() {
  restoreDevicePreferences();
  el("catalogue-count").textContent = `${catalogue.length.toLocaleString("en-US")} tracks to discover`;
  let activeProfile = null;
  try {
    const result = await requestAccount();
    activeProfile = result.profile;
    el("account").hidden = false;
  } catch (error) {
    if (error.status === 500) el("account").hidden = false;
  }
  openProfile(activeProfile);
}

void start();
