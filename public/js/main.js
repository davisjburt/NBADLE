// public/js/main.js

import { MAX_GUESSES, COLUMNS, canBeTarget, compareGuess, teamLogoUrl } from "./compare.js";
import { getStats, recordGame, winRate } from "./stats.js";
import { shareResult, shareText } from "./share.js";

let allPlayers = [];
let players = [];
let playersLoaded = null; // Promise for the one-time /players.json load
let targetPlayer = null;  // In versus this stays null until the server reveals it
let targetImages = null;
let currentMode = "classic";
let startersOnly = false;  // shared by Solo and Versus create; remembered per device
let guessCount = 0;
let gameOver = false;
let guessRows = [];          // comparison rows for this round, oldest first
let guessedIds = new Set();  // players already guessed this round
let soloOutcome = null;      // 'won' | 'lost' | 'gaveup'

// VS state
let vsMode = false;
let vsPin = null;
let vsPlayerId = null;
let vsSlot = null;         // our seat in the room, 0–3; seat 0 created it
let vsHostSlot = 0;        // seat that starts games and rematches
let vsPlayers = [];        // latest public player list from the server
let vsCounts = {};         // seat -> highest guess count seen this round
let vsWinner = null;       // winning seat, or null
let vsWinBy = null;        // 'guess' | 'forfeit'
let vsOut = false;         // we gave up but others are still racing
let vsLateJoin = false;    // we arrived after this round was decided
let vsGameStarted = false;
let vsSocket = null;           // live updates from the room
let vsSocketRetries = 0;
let vsReconnectTimer = null;
let vsPingTimer = null;
let vsPollingInterval = null;  // fallback while the socket is down
let vsUpdateChain = Promise.resolve();
let vsRound = 1;
let vsRoomStarters = false; // the room's own setting, which joiners didn't choose
let vsCountdownTimer = null;
let vsCountingDown = false; // input locked until the round opens for everyone

// Touch detection
const IS_TOUCH = navigator.maxTouchPoints > 0 || "ontouchstart" in window;
// A touch-capable *desktop* (touchscreen laptop, Surface, Chromebook) has a real
// keyboard too, so the custom on-screen keyboard should only take over on a
// phone-sized, coarse-pointer viewport — not just because touch is present.
const SHOW_OSK = IS_TOUCH && matchMedia("(max-width: 768px) and (pointer: coarse)").matches;
const REDUCED_MOTION = window.matchMedia("(prefers-reduced-motion: reduce)");

// All screen IDs — only one shown at a time
const SCREENS = [
  "landing-screen",
  "start-screen",
  "versus-lobby-screen",
  "versus-create-screen",
  "versus-join-screen",
  "game-screen",
];

const CELL_LABELS = {
  team: "Team",
  conf: "Conf",
  div: "Div",
  pos: "Pos",
  height: "Ht",
  age: "Age",
  number: "#",
  pts: "PTS",
  reb: "REB",
  ast: "AST",
  stl: "STL",
  blk: "BLK",
  fg3m: "3PM",
};

const STATUS_TEXT = { match: "correct", partial: "close", nomatch: "no match" };

// Division names are useful context on larger boards, but a phone tile is only
// about 40px wide. Keep the full name in the tile's accessible label and use a
// conventional compact code only for the mobile visual treatment.
const DIVISION_CODES = {
  Atlantic: "ATL",
  Central: "CEN",
  Southeast: "SE",
  Pacific: "PAC",
  Northwest: "NW",
  Southwest: "SW",
  NW: "NW",
  SW: "SW",
};

const $ = (id) => document.getElementById(id);

// ── Theme preference ──────────────────────────────────────────
const THEME_STORAGE_KEY = "nbadle_theme";

function setTheme(theme) {
  const isLight = theme === "light";

  document.documentElement.dataset.theme = isLight ? "light" : "dark";
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", isLight ? "#f6f3ee" : "#161616");
  // There's one toggle per screen; keep them all in step
  document.querySelectorAll(".theme-toggle").forEach((toggle) => {
    toggle.setAttribute("aria-pressed", String(isLight));
    toggle.innerHTML = `<i data-lucide="${isLight ? "sun" : "moon"}"></i>`;
  });
  if (typeof lucide !== "undefined") lucide.createIcons();

  try {
    localStorage.setItem(THEME_STORAGE_KEY, isLight ? "light" : "dark");
  } catch {
    // The selected theme still applies for this visit if storage is unavailable.
  }
}

function setupThemeToggle() {
  let savedTheme = "dark";
  try {
    savedTheme = localStorage.getItem(THEME_STORAGE_KEY) || "dark";
  } catch {
    // Keep the existing dark theme if storage is unavailable.
  }
  setTheme(savedTheme);
  document.querySelectorAll(".theme-toggle").forEach((toggle) => {
    toggle.addEventListener("click", () => {
      setTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light");
    });
  });
}

// ── Screen manager ─────────────────────────────────────────────
function showScreen(id) {
  SCREENS.forEach((s) => {
    const el = $(s);
    if (el) el.style.display = s === id ? "" : "none";
  });
  window.scrollTo(0, 0);
}

// ── Player ID (persisted across visits) ───────────────────────
function getOrCreatePlayerId() {
  let id = null;
  try {
    id = localStorage.getItem("nbadle_player_id");
  } catch {
    // Storage unavailable; a per-page id still works for this session
  }
  if (!id) {
    id =
      "p_" +
      Math.random().toString(36).slice(2) +
      Math.random().toString(36).slice(2);
    try {
      localStorage.setItem("nbadle_player_id", id);
    } catch {
      // Not persisted
    }
  }
  return id;
}

// ── Toast / modals ─────────────────────────────────────────────
let toastTimer = null;
function toast(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.add("is-visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("is-visible"), 1800);
}

// Moving focus into the dialog on open is what makes screen readers announce its
// aria-labelledby text (e.g. "You got it!"); without it, role="dialog" is inert.
let modalLastFocused = null;
function openModal(el) {
  modalLastFocused = document.activeElement;
  el.style.display = "flex";
  const target = el.querySelector("h2") || el;
  if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
  target.focus({ preventScroll: true });
}

function closeModal(el) {
  el.style.display = "none";
  if (modalLastFocused && document.body.contains(modalLastFocused) && !modalLastFocused.disabled) {
    modalLastFocused.focus({ preventScroll: true });
  }
  modalLastFocused = null;
}

function setupModals() {
  // Result and confirm modals only close through their own buttons
  ["help-modal", "stats-modal"].forEach((id) => {
    const modal = $(id);
    modal.addEventListener("click", (e) => {
      if (e.target === modal || e.target.closest("[data-close]")) closeModal(modal);
    });
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    ["help-modal", "stats-modal", "win-modal"].forEach((id) => {
      if ($(id).style.display === "flex") closeModal($(id));
    });
    if ($("confirm-modal").style.display === "flex") $("confirm-cancel").click();
  });
}

function confirmAction({ title, text, ok }) {
  const modal = $("confirm-modal");
  $("confirm-title").textContent = title;
  $("confirm-text").textContent = text;
  $("confirm-ok").textContent = ok;
  openModal(modal);
  $("confirm-cancel").focus();
  return new Promise((resolve) => {
    const done = (answer) => {
      closeModal(modal);
      $("confirm-ok").removeEventListener("click", yes);
      $("confirm-cancel").removeEventListener("click", no);
      resolve(answer);
    };
    const yes = () => done(true);
    const no = () => done(false);
    $("confirm-ok").addEventListener("click", yes);
    $("confirm-cancel").addEventListener("click", no);
  });
}

// ── Round bookkeeping ──────────────────────────────────────────
function resetRound() {
  guessCount = 0;
  gameOver = false;
  soloOutcome = null;
  guessRows = [];
  guessedIds = new Set();
  $("guesses-container").innerHTML = "";
  $("player-input").disabled = false;
  $("player-input").value = "";
  clearSuggestions();
  renderProgress();
  hidePostGameBar();
}

function renderProgress() {
  const pips = $("guess-pips");
  const text = $("guess-count-text");
  pips.innerHTML = "";
  if (vsMode) {
    text.textContent = gameOver ? "" : "Unlimited guesses";
    return;
  }
  for (let i = 0; i < MAX_GUESSES; i++) {
    const pip = document.createElement("span");
    pip.className = "pip";
    if (i < guessCount) pip.classList.add("is-used");
    if (soloOutcome === "won" && i === guessCount - 1) pip.classList.add("is-won");
    pips.appendChild(pip);
  }
  pips.setAttribute("aria-label", `${guessCount} of ${MAX_GUESSES} guesses used`);
  const left = MAX_GUESSES - guessCount;
  text.textContent = gameOver ? "" : `${left} ${left === 1 ? "guess" : "guesses"} left`;
  renderGhosts();
}

// Dim placeholder rows for the guesses still available (solo only)
function renderGhosts() {
  const container = $("guesses-container");
  container.querySelectorAll(".is-ghost").forEach((el) => el.remove());
  if (vsMode || gameOver) return;
  const cols = COLUMNS[currentMode].filter((c) => c !== "name");
  for (let n = guessCount + 1; n <= MAX_GUESSES; n++) {
    const row = document.createElement("div");
    row.className = "guess-row is-ghost";
    row.setAttribute("aria-hidden", "true");
    const name = document.createElement("div");
    name.className = "guess-name";
    name.textContent = `Guess ${n}`;
    row.appendChild(name);
    cols.forEach(() => {
      const tile = document.createElement("div");
      tile.className = "tile";
      row.appendChild(tile);
    });
    container.appendChild(row);
  }
}

// How long the tile reveal (and win bounce) takes before showing the result
function revealDelay(won) {
  if (REDUCED_MOTION.matches) return 350;
  return won ? 1650 : 1100;
}

// ── Player fetching ────────────────────────────────────────────
function loadAllPlayers() {
  if (!playersLoaded) {
    playersLoaded = fetch("/players.json")
      .then((res) => {
        if (!res.ok) throw new Error("players.json " + res.status);
        return res.json();
      })
      .then((data) => {
        allPlayers = Array.isArray(data) ? data : [];
      })
      .catch((err) => {
        playersLoaded = null; // allow a retry on the next call
        throw err;
      });
  }
  return playersLoaded;
}

function pickRandom(list) {
  return list.length ? list[Math.floor(Math.random() * list.length)] : null;
}

function pickSoloTarget() {
  return pickRandom(players.filter((p) => canBeTarget(p, currentMode)));
}

async function fetchPlayers(skipTargetSelect = false) {
  const loader = $("loading-indicator");
  loader.textContent = "Loading roster…";
  loader.style.display = "block";
  try {
    await loadAllPlayers();
  } catch (err) {
    console.error("Could not load players", err);
    loader.textContent = "Couldn't load the roster. Check your connection and reload.";
    return;
  }
  const starters = allPlayers.filter((p) => p.is_starter);
  players = startersOnly && starters.length ? starters : [...allPlayers];
  if (!skipTargetSelect) {
    targetPlayer = pickSoloTarget();
    await loadTargetImages();
  }
  loader.style.display = "none";
  if (!skipTargetSelect && !SHOW_OSK) $("player-input").focus();
}

// Headshots are proxied through our own origin: cdn.nba.com sends no CORS
// headers, which would otherwise block drawing them on the silhouette canvas.
// In versus the server hands out the hint without revealing who the target is.
async function loadTargetImages() {
  targetImages = null;
  if (vsMode && !targetPlayer) {
    if (!vsPin) return;
    try {
      const res = await fetch("/api/vs/hint", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin: vsPin, player_id: vsPlayerId }),
      });
      if (res.ok) targetImages = await res.json();
    } catch {
      targetImages = null;
    }
    return;
  }
  if (targetPlayer) {
    targetImages = {
      headshot: "/api/headshot/" + targetPlayer.id,
      logo: teamLogoUrl(targetPlayer.team),
    };
  }
}

// ── Guess processing ───────────────────────────────────────────
async function processGuess(guess) {
  if (gameOver || !guess) return;
  if (guessedIds.has(guess.id)) {
    toast("Already guessed");
    return;
  }

  if (vsMode) {
    await processVsGuess(guess);
    return;
  }
  if (!targetPlayer) return;

  guessedIds.add(guess.id);
  guessCount++;
  const row = compareGuess(guess, targetPlayer, currentMode);
  guessRows.push(row);
  const rowEl = renderRow(row, guessCount);

  if (row.correct || guessCount >= MAX_GUESSES) {
    gameOver = true;
    soloOutcome = row.correct ? "won" : "lost";
    if (row.correct) rowEl.classList.add("is-win");
    $("player-input").disabled = true;
    recordGame(currentMode, row.correct, guessCount);
    setTimeout(showResult, revealDelay(row.correct));
  }
  renderProgress();
}

// Versus guesses are scored by the server, which alone knows the target.
let vsGuessInFlight = false;
async function processVsGuess(guess) {
  if (vsGuessInFlight || !vsPin || vsCountingDown) return;
  vsGuessInFlight = true;
  try {
    const res = await fetch("/api/vs/guess", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: vsPin, player_id: vsPlayerId, guess_id: guess.id }),
    });
    if (!res.ok) throw new Error("guess failed: " + res.status);
    const data = await res.json();
    if (gameOver) return; // round ended while the request was in flight

    guessedIds.add(guess.id);
    guessRows.push(data.row);
    const rowEl = renderRow(data.row, guessRows.length);
    if (data.row.correct) rowEl.classList.add("is-win");
    await queueVsUpdate(data);
  } catch (err) {
    console.warn("Failed to submit VS guess", err);
    toast("Couldn't send that guess. Try again.");
  } finally {
    vsGuessInFlight = false;
  }
}

// ── Render ─────────────────────────────────────────────────────
function renderRow(row, number) {
  const container = $("guesses-container");
  const rowEl = document.createElement("div");
  rowEl.className = "guess-row";

  const name = document.createElement("div");
  name.className = "guess-name";
  const num = document.createElement("span");
  num.className = "guess-num";
  num.textContent = String(number);
  const text = document.createElement("span");
  text.textContent = row.name;
  name.append(num, text);
  rowEl.appendChild(name);

  COLUMNS[currentMode]
    .filter((c) => c !== "name")
    .forEach((c, i) => rowEl.appendChild(renderTile(c, row.cells[c], i)));

  if (vsMode) {
    container.insertBefore(rowEl, container.firstChild); // unlimited guesses: newest first
  } else {
    const firstGhost = container.querySelector(".is-ghost");
    container.insertBefore(rowEl, firstGhost);
  }
  return rowEl;
}

function renderTile(col, cell, index) {
  const status = cell?.status || "nomatch";
  const tile = document.createElement("div");
  tile.className =
    `tile ${status}` +
    (col === "team" ? " tile--team" : "") +
    (col === "div" ? " tile--division" : "");
  tile.style.setProperty("--i", index);

  const arrow = (cell?.arrow || "").trim();
  const label = CELL_LABELS[col] || col;
  const direction = arrow === "▲" ? ", answer is higher" : arrow === "▼" ? ", answer is lower" : "";
  tile.setAttribute("aria-label", `${label} ${cell?.val ?? "—"}, ${STATUS_TEXT[status]}${direction}`);

  const labelEl = document.createElement("span");
  labelEl.className = "tile-label";
  labelEl.textContent = label;
  labelEl.setAttribute("aria-hidden", "true");

  const value = document.createElement("span");
  value.className = "tile-value";
  value.setAttribute("aria-hidden", "true");
  if (col === "div") value.dataset.compactValue = DIVISION_CODES[cell?.val] || cell?.val || "—";
  if (col === "team") {
    const logo = teamLogoUrl(cell?.val);
    if (logo) {
      const img = document.createElement("img");
      img.className = "tile-logo";
      img.alt = "";
      img.onerror = () => img.remove();
      img.src = logo;
      value.appendChild(img);
    }
  }
  value.append(String(cell?.val ?? "—"));
  if (arrow) {
    const arrowEl = document.createElement("span");
    arrowEl.className = "tile-arrow";
    arrowEl.textContent = arrow;
    value.appendChild(arrowEl);
  }

  tile.append(labelEl, value);
  return tile;
}

// ── Result modal ───────────────────────────────────────────────
function showResult() {
  const title = $("win-title");
  const kicker = $("win-kicker");
  const sub = $("win-subtitle");
  const shareBtn = $("share-btn");
  const playAgainBtn = $("play-again-btn");
  const rematchBtn = $("vs-rematch-btn");
  let won = false;

  if (vsMode) {
    kicker.textContent = `Versus · Round ${vsRound}`;
    const me = vsPlayers.find((p) => p.slot === vsSlot);
    const guesses = `${guessCount} ${guessCount === 1 ? "guess" : "guesses"}`;
    const winnerName = vsWinner === null ? null : vsName(vsWinner);
    won = vsWinner === vsSlot;
    if (won && vsWinBy === "forfeit") {
      title.textContent = vsOpponents().length > 1 ? "Everyone else is out" : "Opponent gave up";
      sub.textContent = "You win this round.";
    } else if (won) {
      title.textContent = "You won!";
      sub.textContent = `Solved in ${guesses}.`;
    } else if (vsLateJoin) {
      title.textContent = winnerName ? `${winnerName} got it` : "Round over";
      sub.textContent = "You joined after this round ended.";
    } else if (me?.forfeited || me?.left) {
      title.textContent = "You gave up";
      sub.textContent = winnerName ? `${winnerName} wins this round.` : "Nobody wins this round.";
    } else if (winnerName) {
      title.textContent = `${winnerName} got it`;
      sub.textContent = `They beat you to it. You'd made ${guesses}.`;
    } else {
      title.textContent = "Round over";
      sub.textContent = "Everyone gave up.";
    }
    // The host starts the rematch; everyone else's game restarts automatically
    const isHost = vsSlot === vsHostSlot;
    rematchBtn.style.display = isHost ? "" : "none";
    rematchBtn.textContent = "Play Again";
    playAgainBtn.textContent = "Leave";
    playAgainBtn.className = "btn btn--ghost";
    if (!isHost) sub.textContent += " A new round starts when the host taps Play Again.";
    shareBtn.style.display = "none";
    updateRematchControls();
    $("result-stats").innerHTML = "";
  } else {
    won = soloOutcome === "won";
    kicker.textContent =
      soloOutcome === "won"
        ? `Solved in ${guessCount}/${MAX_GUESSES}`
        : soloOutcome === "gaveup"
          ? "You gave up"
          : "Out of guesses";
    title.textContent = won ? "You got it!" : "The player was";
    sub.textContent = "";
    rematchBtn.style.display = "none";
    playAgainBtn.textContent = "New Game";
    playAgainBtn.className = "btn btn--primary";
    shareBtn.style.display = guessRows.length ? "" : "none";
    renderStatRow($("result-stats"), getStats(currentMode));
  }
  title.className = "result-title " + (won ? "is-win" : "is-loss");

  const p = targetPlayer;
  $("win-name").textContent = p ? p.name : "";
  $("win-meta").textContent = p
    ? [p.team, p.pos, p.number != null ? `#${p.number}` : null].filter(Boolean).join(" · ")
    : "";
  const headshot = $("headshot-img");
  const logo = $("result-team-logo");
  if (p) {
    headshot.src = "/api/headshot/" + p.id;
    headshot.style.display = "";
    const logoUrl = teamLogoUrl(p.team);
    logo.onerror = () => (logo.style.display = "none");
    logo.style.display = logoUrl ? "" : "none";
    if (logoUrl) logo.src = logoUrl;
  } else {
    headshot.style.display = "none";
    logo.style.display = "none";
  }

  renderResultGrid();
  showPostGameBar();
  openModal($("win-modal"));
}

// ── Post-game bar ──────────────────────────────────────────────
// Once the result modal is closed the board stays up, and this bar (in the
// search box's place) offers the modal's actions. Its buttons press the
// modal's own buttons, so each action lives in one place.
function showPostGameBar() {
  $("post-game-bar").style.display = "";
  document.querySelector(".input-container").style.display = "none";
  $("give-up-button").style.display = "none";
  hideOsk(); // nothing to type until the next round, which brings it back
  renderProgress(); // drops "Unlimited guesses" now the round is over
  syncPostGameBar();
}

function hidePostGameBar() {
  $("post-game-bar").style.display = "none";
  document.querySelector(".input-container").style.display = "";
  $("give-up-button").style.display = "";
}

function syncPostGameBar() {
  const primary = $("pg-primary");
  $("pg-leave").style.display = vsMode ? "" : "none";
  $("pg-share").style.display = vsMode ? "none" : $("share-btn").style.display;
  if (vsMode) {
    const rematch = $("vs-rematch-btn");
    const isHost = rematch.style.display !== "none";
    primary.style.display = isHost ? "" : "none";
    primary.textContent = rematch.textContent;
    primary.disabled = rematch.disabled;
  } else {
    primary.style.display = "";
    primary.textContent = "New Game";
    primary.disabled = false;
  }
}

function setupPostGameBar() {
  $("pg-result").addEventListener("click", () => openModal($("win-modal")));
  $("pg-share").addEventListener("click", () => $("share-btn").click());
  $("pg-leave").addEventListener("click", () => $("play-again-btn").click());
  $("pg-primary").addEventListener("click", () =>
    (vsMode ? $("vs-rematch-btn") : $("play-again-btn")).click(),
  );
  $("win-close").addEventListener("click", () => closeModal($("win-modal")));
}

// Play Again needs someone to play against. Players can join between rounds,
// so this follows the room live while the result is up.
function updateRematchControls() {
  if (!vsMode) return;
  const btn = $("vs-rematch-btn");
  if (btn.textContent !== "Starting…") {
    const enough = vsPlayers.filter((p) => !p.left).length >= 2;
    btn.disabled = !enough;
    btn.textContent = enough ? "Play Again" : "Waiting for players";
  }
  syncPostGameBar();
}

function renderResultGrid() {
  const grid = $("result-grid");
  grid.innerHTML = "";
  const cols = COLUMNS[currentMode].filter((c) => c !== "name");
  guessRows.forEach((row) => {
    const line = document.createElement("div");
    line.className = "result-grid-row";
    cols.forEach((c) => {
      const cell = document.createElement("span");
      cell.className = "result-grid-cell " + (row.cells[c]?.status || "nomatch");
      line.appendChild(cell);
    });
    grid.appendChild(line);
  });
}

function renderStatRow(el, s) {
  el.innerHTML = "";
  [
    [s.played, "Played"],
    [winRate(s), "Win %"],
    [s.streak, "Streak"],
    [s.best, "Best"],
  ].forEach(([value, label]) => {
    const stat = document.createElement("div");
    stat.className = "stat";
    const v = document.createElement("span");
    v.className = "stat-value";
    v.textContent = String(value);
    const l = document.createElement("span");
    l.className = "stat-label";
    l.textContent = label;
    stat.append(v, l);
    el.appendChild(stat);
  });
}

function setupShare() {
  $("share-btn").addEventListener("click", async () => {
    const text = shareText({
      mode: currentMode,
      rows: guessRows,
      cols: COLUMNS[currentMode],
      won: soloOutcome === "won",
      guesses: guessCount,
      max: MAX_GUESSES,
      url: location.origin,
    });
    const result = await shareResult(text);
    if (result === "copied") toast("Result copied");
    else if (result === "failed") toast("Couldn't copy. Try again.");
  });
}

// ── Stats modal ────────────────────────────────────────────────
function renderStatsModal(mode) {
  document.querySelectorAll("[data-stats-mode]").forEach((b) => {
    const active = b.dataset.statsMode === mode;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-selected", String(active));
  });
  const s = getStats(mode);
  renderStatRow($("stats-summary"), s);

  const dist = $("stats-dist");
  dist.innerHTML = "";
  const max = Math.max(1, ...s.dist);
  const highlight =
    !vsMode && soloOutcome === "won" && mode === currentMode ? guessCount - 1 : -1;
  s.dist.forEach((count, i) => {
    const row = document.createElement("div");
    row.className = "dist-row";
    const n = document.createElement("span");
    n.textContent = String(i + 1);
    const bar = document.createElement("span");
    bar.className = "dist-bar" + (i === highlight ? " is-highlight" : "");
    bar.style.width = `${Math.max(8, (count / max) * 100)}%`;
    bar.textContent = String(count);
    row.append(n, bar);
    dist.appendChild(row);
  });
}

function setupStatsModal() {
  $("stats-button").addEventListener("click", () => {
    renderStatsModal(currentMode);
    openModal($("stats-modal"));
  });
  document.querySelectorAll("[data-stats-mode]").forEach((b) => {
    b.addEventListener("click", () => renderStatsModal(b.dataset.statsMode));
  });
}

// ── Help modal ─────────────────────────────────────────────────
function setupHelpButton() {
  const open = () => openModal($("help-modal"));
  $("help-button").addEventListener("click", open);
  $("landing-help-btn").addEventListener("click", open);
}

// ── Autocomplete ───────────────────────────────────────────────
// Case- and accent-insensitive key, so "jokic" finds "Jokić" (the on-screen
// keyboard has no accented letters). Stripping combining marks keeps the
// character count of Latin names, so indexes line up for highlighting.
function fold(str) {
  return str.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

function findPlayerByName(text) {
  const key = fold(text.trim());
  return players.find((p) => fold(p.name) === key);
}

const MAX_SUGGESTIONS = 8;
let suggestions = [];  // players currently listed
let activeIndex = -1;

function clearSuggestions() {
  suggestions = [];
  activeIndex = -1;
  $("autocomplete-list").innerHTML = "";
  showNoMatch(false);
  $("player-input").setAttribute("aria-expanded", "false");
  $("player-input").removeAttribute("aria-activedescendant");
}

// The line lives in its own status region, outside the listbox, so it is
// announced but can't be picked. Left alone while shown, so it isn't re-read.
function showNoMatch(show) {
  const region = $("no-match");
  if (!show) {
    region.replaceChildren();
  } else if (!region.firstChild) {
    const box = document.createElement("div");
    box.className = "autocomplete";
    // Keeps focus in the input, as the suggestion rows do
    box.addEventListener("mousedown", (e) => e.preventDefault());
    const line = document.createElement("div");
    line.className = "ac-item ac-empty";
    line.textContent = "No players match";
    box.append(line);
    region.append(box);
  }
}

function setActive(index) {
  const items = $("autocomplete-list").children;
  if (activeIndex >= 0 && items[activeIndex]) items[activeIndex].classList.remove("is-active");
  activeIndex = index;
  const input = $("player-input");
  if (index >= 0 && items[index]) {
    items[index].classList.add("is-active");
    items[index].scrollIntoView({ block: "nearest" });
    input.setAttribute("aria-activedescendant", items[index].id);
  } else {
    input.removeAttribute("aria-activedescendant");
  }
}

function renderSuggestions() {
  const input = $("player-input");
  const list = $("autocomplete-list");
  const val = fold(input.value.trim());
  list.innerHTML = "";
  suggestions = [];
  activeIndex = -1;
  if (!val) {
    clearSuggestions();
    return;
  }

  // Names where a word starts with the query come first
  const scored = [];
  for (const p of players) {
    const name = fold(p.name);
    const at = name.indexOf(val);
    if (at < 0) continue;
    const wordStart = at === 0 || name[at - 1] === " ";
    scored.push({ p, at, rank: at === 0 ? 0 : wordStart ? 1 : 2 });
  }
  scored.sort((a, b) => a.rank - b.rank || a.p.name.localeCompare(b.p.name));

  scored.slice(0, MAX_SUGGESTIONS).forEach(({ p, at }, i) => {
    const item = document.createElement("div");
    item.className = "ac-item";
    item.id = `ac-${p.id}`;
    item.setAttribute("role", "option");
    const guessed = guessedIds.has(p.id);
    if (guessed) {
      item.classList.add("is-guessed");
      item.setAttribute("aria-disabled", "true");
    }

    const logo = document.createElement("img");
    logo.className = "ac-logo";
    logo.alt = "";
    logo.loading = "lazy";
    logo.onerror = () => (logo.style.visibility = "hidden");
    logo.src = teamLogoUrl(p.team);

    // Highlight the typed text with DOM nodes (no regex/innerHTML from user input)
    const name = document.createElement("span");
    name.className = "ac-name";
    const strong = document.createElement("strong");
    strong.textContent = p.name.slice(at, at + val.length);
    name.append(p.name.slice(0, at), strong, p.name.slice(at + val.length));

    const team = document.createElement("span");
    team.className = "ac-team";
    team.textContent = p.team;

    item.append(logo, name, team);
    // mousedown keeps focus in the input (click would blur it first)
    item.addEventListener("mousedown", (e) => {
      e.preventDefault();
      choosePlayer(p);
    });
    list.appendChild(item);
    suggestions.push(p);
    if (activeIndex < 0 && !guessed) activeIndex = i;
  });

  // An empty roster means it hasn't loaded, not that nothing matches
  showNoMatch(!vsMode && players.length > 0 && !suggestions.length);
  input.setAttribute("aria-expanded", suggestions.length ? "true" : "false");
  setActive(activeIndex);
}

function choosePlayer(p) {
  if (!p || gameOver) return;
  if (guessedIds.has(p.id)) {
    toast("Already guessed");
    return;
  }
  $("player-input").value = "";
  clearSuggestions();
  processGuess(p);
}

// Enter (keyboard or on-screen): the highlighted suggestion, else an exact name
function submitCurrent() {
  const input = $("player-input");
  const p = activeIndex >= 0 ? suggestions[activeIndex] : findPlayerByName(input.value);
  if (p) {
    choosePlayer(p);
  } else if (input.value.trim()) {
    toast("No player matches that name");
  }
}

function setupAutocomplete() {
  const input = $("player-input");

  input.addEventListener("input", renderSuggestions);

  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!suggestions.length) return;
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActive((activeIndex + step + suggestions.length) % suggestions.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      submitCurrent();
    } else if (e.key === "Escape") {
      clearSuggestions();
    }
  });

  document.addEventListener("click", (e) => {
    // Taps on the on-screen keyboard are typing, not clicking away
    if (!e.target.closest(".input-container, .osk")) clearSuggestions();
  });
}

// ── Hint button ────────────────────────────────────────────────
function setHintLabel(text) {
  $("hint-button").querySelector("span").textContent = text;
}

function setupHintButton() {
  const btn = $("hint-button");
  const panel = document.querySelector(".hint-panel");
  const placeholder = $("silhouette-placeholder");
  const silhouetteImg = $("silhouette-img");
  const teamLogoImg = $("team-logo-img");

  btn.addEventListener("click", async () => {
    if (!targetPlayer && !vsMode) return;
    if (vsCountingDown) return;
    const round = vsRound;
    if (!targetImages) await loadTargetImages();
    if (vsMode && round !== vsRound) return; // a rematch started while loading
    if (currentMode === "stats") {
      if (!targetImages?.logo) return;
      teamLogoImg.src = targetImages.logo;
      teamLogoImg.style.display = "block";
      silhouetteImg.style.display = "none";
    } else if (targetImages?.headshot && (await generateSilhouette(targetImages.headshot))) {
      if (vsMode && round !== vsRound) return;
      silhouetteImg.style.display = "block";
      teamLogoImg.style.display = "none";
    } else {
      return; // leave the button enabled so the hint can be retried
    }
    placeholder.style.display = "none";
    panel.classList.add("is-revealed");
    btn.disabled = true;
    setHintLabel("Hint shown");
  });
}

// Resolves true once the silhouette is drawn. On failure it never falls back to
// the raw headshot, which would give the answer away.
async function generateSilhouette(url) {
  const img = new Image();
  img.src = url;
  const sil = $("silhouette-img");
  const canvas = $("silhouette-canvas");
  const ctx = canvas.getContext("2d");
  return new Promise((res) => {
    img.onload = () => {
      // Draw at the source image's own size (headshots aren't square — the NBA's
      // are 260x190) so nothing gets stretched here; object-fit: contain on
      // #silhouette-img handles fitting it into the hint box without distorting it.
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, canvas.width, canvas.height),
        px = d.data;
      for (let i = 0; i < px.length; i += 4)
        if (px[i + 3] > 0) {
          px[i] = px[i + 1] = px[i + 2] = 0;
          px[i + 3] = 255;
        }
      ctx.putImageData(d, 0, 0);
      sil.src = canvas.toDataURL("image/png");
      res(true);
    };
    img.onerror = () => res(false);
  });
}

// ── Reset helpers ──────────────────────────────────────────────
function resetHintVisuals() {
  const sil = $("silhouette-img");
  const logo = $("team-logo-img");
  sil.style.display = "none";
  sil.removeAttribute("src");
  logo.style.display = "none";
  logo.removeAttribute("src");
  $("silhouette-placeholder").style.display = "flex";
  document.querySelector(".hint-panel").classList.remove("is-revealed");
  $("hint-button").disabled = false;
  setHintLabel("Show hint");
}

function modeName(mode) {
  return mode === "stats" ? "Stats" : "Classic";
}

function setBoardMode() {
  // Solo shows its Starters switch in the header; Versus hides it, so say it here
  $("game-mode-label").textContent =
    modeName(currentMode) + (vsMode && vsRoomStarters ? " · Starters" : "");
  $("classic-header").style.display = currentMode === "classic" ? "" : "none";
  $("stats-header").style.display = currentMode === "stats" ? "" : "none";
}

// ── VS UI helpers ──────────────────────────────────────────────
// Everyone else still in the room
function vsOpponents() {
  return vsPlayers.filter((p) => p.slot !== vsSlot && !p.left);
}

// Seats have fixed names; a two-player game keeps calling the other side "Opponent".
function vsName(slot, short = false) {
  if (vsOpponents().length === 1 && slot !== vsSlot) return "Opponent";
  if (slot === 0) return "Host";
  return short ? `P${slot + 1}` : `Player ${slot + 1}`;
}

function renderScoreboard() {
  $("vs-your-guesses").textContent = guessCount;
  const opps = vsOpponents();
  const wrap = $("vs-opponents");
  wrap.classList.toggle("score-opps--multi", opps.length > 1);
  const cells = opps.map((p) => {
    const cell = document.createElement("div");
    cell.className = "score score--opp";
    const out = p.forfeited && !vsLateJoin;
    cell.classList.toggle("is-out", out);
    const label = document.createElement("span");
    label.className = "score-label";
    label.textContent = vsName(p.slot, true);
    if (out) {
      const note = document.createElement("span");
      note.className = "sr-only";
      note.textContent = " (gave up)";
      label.append(note);
    }
    const value = document.createElement("strong");
    value.className = "score-value";
    value.textContent = vsCounts[p.slot] || 0;
    cell.append(label, value);
    return cell;
  });
  if (!cells.length) {
    // Everyone else left; keep the layout steady
    const cell = document.createElement("div");
    cell.className = "score score--opp is-out";
    cell.innerHTML = '<span class="score-label">Opponent</span><strong class="score-value">–</strong>';
    cells.push(cell);
  }
  wrap.replaceChildren(...cells);
}

function enterVsGameUi() {
  $("vs-status-bar").style.display = "";
  document.querySelector(".starter-filter").style.display = "none";
  $("stats-button").style.display = "none";
  $("give-up-button").querySelector("span").textContent = "Forfeit";
  $("vs-game-pin").textContent = vsPin || "------";
  renderScoreboard();
}

function exitVsGameUi() {
  $("vs-status-bar").style.display = "none";
  document.querySelector(".starter-filter").style.display = "";
  $("stats-button").style.display = "";
  $("give-up-button").querySelector("span").textContent = "Give up";
}

// ── OSK helpers ────────────────────────────────────────────────
function showOsk() {
  if (!SHOW_OSK) return;
  $("onscreen-keyboard").classList.add("osk--visible");
  document.body.classList.add("osk-open");
}

function hideOsk() {
  $("onscreen-keyboard").classList.remove("osk--visible");
  document.body.classList.remove("osk-open");
}

// ── Landing screen ─────────────────────────────────────────────
function setupLanding() {
  $("solo-btn").addEventListener("click", () => showScreen("start-screen"));
  $("versus-btn").addEventListener("click", () => showScreen("versus-lobby-screen"));
}

// ── Solo mode select ───────────────────────────────────────────
function setupSoloModeSelect() {
  $("solo-back-btn").addEventListener("click", () => showScreen("landing-screen"));

  document.querySelectorAll("#start-screen .mode-card[data-mode]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      currentMode = btn.dataset.mode;
      await startSoloGame();
    });
  });
}

async function startSoloGame() {
  vsMode = false;
  exitVsGameUi();
  setBoardMode();
  resetHintVisuals();
  resetRound();

  showScreen("game-screen");
  await fetchPlayers();
  showOsk();
}

// ── Versus lobby ───────────────────────────────────────────────
function setupVersusLobby() {
  $("versus-back-btn").addEventListener("click", () => showScreen("landing-screen"));

  $("create-game-btn").addEventListener("click", () => {
    $("vs-mode-select-step").style.display = "";
    $("vs-waiting-step").style.display = "none";
    showScreen("versus-create-screen");
  });

  $("join-game-btn").addEventListener("click", () => {
    openJoinScreen();
    if (!SHOW_OSK) $("pin-input").focus();
  });
}

// ── Versus create ──────────────────────────────────────────────
const PIN_RE = /^[A-HJ-NP-Z2-9]{6}$/;

function setCopyLabel(text) {
  $("copy-pin-btn").querySelector("span").textContent = text;
}

function setInviteLabel(text) {
  $("invite-link-btn").querySelector("span").textContent = text;
}

function inviteUrl(pin) {
  return `${location.origin}${location.pathname}?join=${pin}`;
}

function setupVersusCreate() {
  $("vs-create-back-btn").addEventListener("click", () => showScreen("versus-lobby-screen"));

  $("cancel-vs-btn").addEventListener("click", () => {
    leaveVsRoom();
    showScreen("versus-lobby-screen");
  });

  $("copy-pin-btn").addEventListener("click", () => {
    const pin = $("vs-pin-display").textContent;
    navigator.clipboard.writeText(pin).catch(() => {});
    setCopyLabel("Copied!");
    setTimeout(() => setCopyLabel("Copy PIN"), 2000);
  });

  $("invite-link-btn").addEventListener("click", async () => {
    if (!vsPin) return;
    const url = inviteUrl(vsPin);
    // Phones get the share sheet; everything else copies the link
    if (navigator.maxTouchPoints > 0 && navigator.share) {
      try {
        await navigator.share({ title: "NBADLE Versus", text: "Join my NBADLE game", url });
        return;
      } catch (err) {
        if (err?.name === "AbortError") return;
      }
    }
    navigator.clipboard.writeText(url).catch(() => {});
    setInviteLabel("Link copied!");
    setTimeout(() => setInviteLabel("Invite link"), 2000);
  });

  $("vs-start-btn").addEventListener("click", async () => {
    const btn = $("vs-start-btn");
    btn.disabled = true;
    btn.textContent = "Starting…";
    try {
      await queueVsUpdate(await postVs("start"));
    } catch (err) {
      toast(err.data?.error || "Couldn't start the game. Try again.");
      btn.disabled = false;
      btn.textContent = "Start game";
    }
  });

  $("vs-starter-toggle").addEventListener("change", (e) => setStartersPref(e.target.checked));

  document.querySelectorAll(".mode-card[data-vs-mode]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await createVsGame(btn.dataset.vsMode);
    });
  });
}

async function postVs(action, payload) {
  const res = await fetch("/api/vs/" + action, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pin: vsPin, player_id: vsPlayerId, ...payload }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "Request failed"), { data });
  data.received_at = performance.now();
  return data;
}

function showWaitingStep(status) {
  $("vs-mode-select-step").style.display = "none";
  $("vs-waiting-step").style.display = "";
  $("vs-pin-display").textContent = vsPin || "------";
  $("vs-waiting-status").textContent = status;
  $("vs-lobby-seats").replaceChildren();
  $("vs-lobby-mode").textContent = "";
  $("vs-start-btn").style.display = "none";
  setCopyLabel("Copy PIN");
  setInviteLabel("Invite link");
}

// Seats, status line and the host's Start button, from the room's public state
function renderLobby(state) {
  vsHostSlot = state.host_slot ?? vsHostSlot;
  vsPlayers = state.players || [];
  const present = vsPlayers.filter((p) => !p.left);
  const max = state.max_players || 4;

  const seats = [];
  for (let i = 0; i < max; i++) {
    const p = present[i];
    const li = document.createElement("li");
    li.className = "lobby-seat" + (p ? " is-filled" : "");
    if (p) {
      li.textContent = p.slot === 0 ? "Host" : `Player ${p.slot + 1}`;
      if (p.slot === vsSlot) {
        li.classList.add("is-you");
        const you = document.createElement("span");
        you.className = "lobby-you";
        you.textContent = "You";
        li.append(you);
      }
    } else {
      li.textContent = "Open seat";
    }
    seats.push(li);
  }
  $("vs-lobby-seats").replaceChildren(...seats);

  const isHost = vsSlot === vsHostSlot;
  const count = `${present.length} of ${max} players`;
  let status;
  if (!isHost) status = `${count} · waiting for the host to start`;
  else if (present.length < 2) status = "Waiting for players to join…";
  else if (present.length < max) status = `${count} · start now or wait for more`;
  else status = `${count} · lobby full`;
  $("vs-waiting-status").textContent = status;

  const startBtn = $("vs-start-btn");
  startBtn.style.display = isHost ? "" : "none";
  if (startBtn.textContent !== "Starting…") startBtn.disabled = present.length < 2;
}

function showLobby(state) {
  showWaitingStep("");
  vsRoomStarters = !!state.starters_only;
  $("vs-lobby-mode").textContent =
    `${modeName(state.mode)} · ${vsRoomStarters ? "Starters only" : "All players"}`;
  renderLobby(state);
  const startBtn = $("vs-start-btn");
  startBtn.textContent = "Start game";
  startBtn.disabled = (state.players || []).filter((p) => !p.left).length < 2;
  showScreen("versus-create-screen");
}

async function createVsGame(mode) {
  currentMode = mode;
  vsPin = null;
  showWaitingStep("Creating game…");

  try {
    const data = await postVs("create", { mode, starters_only: startersOnly });

    vsPin = data.pin;
    vsSlot = data.slot;
    vsRound = data.round;
    vsGameStarted = false;
    targetPlayer = null;
    targetImages = null;

    showLobby(data);
    // Live updates fill the seats as players join
    startVsSync();
  } catch (err) {
    console.error("Failed to create VS game", err);
    $("vs-waiting-status").textContent = "Error creating game. Tap × and try again.";
  }
}

// Gives up our seat on the server and stops listening. Fire-and-forget, so it
// still lands while the page moves on (or closes).
function leaveVsRoom() {
  const pin = vsPin;
  stopVsSync();
  vsPin = null;
  if (!pin) return;
  fetch("/api/vs/leave", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pin, player_id: vsPlayerId }),
    keepalive: true,
  }).catch(() => {});
}

// The room closed under us: the host left the lobby, or it expired.
function vsRoomGone(code) {
  if (vsGameStarted) return; // mid-game the board stays up; moves will fail politely
  stopVsSync();
  vsPin = null;
  showScreen("versus-lobby-screen");
  toast(code === 4410 ? "The host closed the lobby." : "That game has ended.");
}

// ── Versus join ────────────────────────────────────────────────
function setupVersusJoin() {
  $("vs-join-back-btn").addEventListener("click", () => showScreen("versus-lobby-screen"));
  $("join-game-submit-btn").addEventListener("click", joinVsGame);
  $("pin-input").addEventListener("keydown", async (e) => {
    if (e.key === "Enter") await joinVsGame();
  });
}

function openJoinScreen(pin = "") {
  $("pin-input").value = pin;
  $("join-error").style.display = "none";
  $("join-game-submit-btn").disabled = false;
  $("join-game-submit-btn").textContent = "Join Game";
  showScreen("versus-join-screen");
}

// An invite link (?join=PIN) drops the visitor straight into that lobby.
async function joinFromInviteLink() {
  const params = new URLSearchParams(location.search);
  const pin = (params.get("join") || "").trim().toUpperCase();
  if (!params.has("join")) return;
  // Drop the PIN from the address bar so a refresh or shared URL doesn't rejoin
  params.delete("join");
  const rest = params.toString();
  history.replaceState(null, "", location.pathname + (rest ? `?${rest}` : "") + location.hash);
  openJoinScreen(PIN_RE.test(pin) ? pin : "");
  if (PIN_RE.test(pin)) await joinVsGame();
  else {
    $("join-error").textContent = "That invite link isn't valid. Enter the PIN instead.";
    $("join-error").style.display = "";
  }
}

async function joinVsGame() {
  const pin = $("pin-input").value.trim().toUpperCase();
  const errEl = $("join-error");
  const submitBtn = $("join-game-submit-btn");

  if (pin.length !== 6) {
    errEl.textContent = "Please enter a valid PIN.";
    errEl.style.display = "";
    return;
  }

  errEl.style.display = "none";
  submitBtn.disabled = true;
  submitBtn.textContent = "Joining…";

  let data;
  try {
    vsPin = pin;
    data = await postVs("join");
  } catch (err) {
    vsPin = null;
    errEl.textContent = err.data?.error || "Connection error. Try again.";
    errEl.style.display = "";
    submitBtn.disabled = false;
    submitBtn.textContent = "Join Game";
    return;
  }

  vsSlot = data.slot;
  vsRound = data.round;
  currentMode = data.mode;
  targetImages = null;

  // Not started yet (new player, or anyone rejoining the lobby): wait there
  if (!data.started) {
    vsGameStarted = false;
    targetPlayer = null;
    showLobby(data);
    startVsSync();
    return;
  }

  // Joining or rejoining a game already in progress
  vsGameStarted = true;
  await startVsGame(data);
  startVsSync();
}

// ── VS game launch ─────────────────────────────────────────────
// `state` is the server's room state, so reconnecting players restore accurate counts.
async function startVsGame(state) {
  vsMode = true;
  vsRoomStarters = !!state.starters_only;
  // Time left until the server opens the round, measured from when this
  // state arrived (server_now cancels out any difference between clocks)
  const opensIn =
    (state.starts_at || 0) -
    (state.server_now || 0) -
    (performance.now() - (state.received_at ?? performance.now()));
  vsWinner = null;
  vsWinBy = null;
  vsOut = false;
  vsCounts = {};
  vsPlayers = state.players || [];
  const me = vsPlayers.find((p) => p.slot === vsSlot);
  vsLateJoin = !!state.round_over && !me?.guess_count && !me?.forfeited && state.winner !== vsSlot;
  targetPlayer = null;
  targetImages = null;

  setBoardMode();
  resetHintVisuals();
  resetRound();
  closeModal($("win-modal"));

  showScreen("game-screen");
  enterVsGameUi();
  showOsk();
  if (!state.round_over) startVsCountdown(opensIn);

  // Any player can be guessed in versus, regardless of the solo starters toggle
  try {
    await loadAllPlayers();
    players = [...allPlayers];
  } catch (err) {
    console.error("Could not load players", err);
  }

  await applyVsState(state);
}

// Syncs counts/winner from any server response and ends the round when decided.
async function applyVsState(state) {
  if (!state) return;
  vsHostSlot = state.host_slot ?? vsHostSlot;
  if (state.players) vsPlayers = state.players;
  // Counts only rise within a round (startVsGame resets them), and snapshots can
  // arrive out of order, so never let an older one move a count backwards.
  for (const p of vsPlayers) vsCounts[p.slot] = Math.max(vsCounts[p.slot] || 0, p.guess_count || 0);
  const me = vsPlayers.find((p) => p.slot === vsSlot);
  guessCount = Math.max(guessCount, me?.guess_count || 0);
  renderScoreboard();
  if (gameOver) updateRematchControls();

  // Gave up while others are still racing: sit out until the round ends
  if (me?.forfeited && !state.round_over && !vsOut && !gameOver) {
    vsOut = true;
    $("player-input").disabled = true;
    clearSuggestions();
    toast("You're out this round. Waiting for the others…");
  }

  if (state.round_over && !gameOver) {
    gameOver = true;
    vsWinner = state.winner ?? null;
    vsWinBy = state.win_by || null;
    if (state.target_player) {
      targetPlayer = state.target_player;
      targetImages = { headshot: "/api/headshot/" + targetPlayer.id };
    }
    $("player-input").disabled = true;
    clearSuggestions();
    // Let our own winning row finish revealing before the result appears
    setTimeout(showResult, state.row?.correct ? revealDelay(true) : 300);
  }
}

// ── VS countdown ───────────────────────────────────────────────
// Each round opens 3s after the host starts it. Everyone counts down to the
// same server moment, and the server refuses guesses and hints before it.
function setVsLocked(locked) {
  vsCountingDown = locked;
  $("player-input").disabled = locked || gameOver || vsOut;
  $("give-up-button").disabled = locked;
  const hint = $("hint-button");
  if (!document.querySelector(".hint-panel").classList.contains("is-revealed")) hint.disabled = locked;
}

function startVsCountdown(ms) {
  stopVsCountdown();
  if (!(ms > 0)) return;
  const overlay = $("vs-countdown");
  const num = $("vs-countdown-num");
  const end = performance.now() + ms;
  setVsLocked(true);
  overlay.style.display = "";
  const tick = () => {
    const left = end - performance.now();
    if (left <= 0) {
      stopVsCountdown();
      if (!SHOW_OSK) $("player-input").focus();
      return;
    }
    const secs = String(Math.ceil(left / 1000));
    if (num.textContent !== secs) {
      num.textContent = secs;
      // Restart the pop animation for each new number
      num.style.animation = "none";
      void num.offsetWidth;
      num.style.animation = "";
    }
    vsCountdownTimer = setTimeout(tick, Math.min(left, left % 1000 || 1000));
  };
  tick();
}

function stopVsCountdown() {
  clearTimeout(vsCountdownTimer);
  vsCountdownTimer = null;
  $("vs-countdown").style.display = "none";
  if (vsCountingDown) setVsLocked(false);
}

// ── VS live updates ────────────────────────────────────────────
// The room pushes its state over a WebSocket whenever anything changes. If the
// socket drops, we reconnect with backoff and poll every 3s in the meantime.
function startVsSync() {
  stopVsSync();
  connectVsSocket();
}

function stopVsSync() {
  clearTimeout(vsReconnectTimer);
  vsReconnectTimer = null;
  clearInterval(vsPingTimer);
  vsPingTimer = null;
  stopVsPolling();
  if (vsSocket) {
    const ws = vsSocket;
    vsSocket = null; // mark as intentional so onclose doesn't reconnect
    ws.close();
  }
}

function connectVsSocket() {
  if (!vsPin) return;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(
    `${proto}//${location.host}/api/vs/ws/${vsPin}?player_id=${encodeURIComponent(vsPlayerId)}`,
  );
  vsSocket = ws;

  ws.addEventListener("open", () => {
    vsSocketRetries = 0;
    stopVsPolling();
    clearInterval(vsPingTimer);
    vsPingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send("ping");
    }, 25000);
  });

  ws.addEventListener("message", (e) => {
    if (e.data === "pong") return;
    let data;
    try {
      data = JSON.parse(e.data);
    } catch {
      return;
    }
    if (data.type === "state") queueVsUpdate(data);
  });

  ws.addEventListener("close", (e) => {
    if (vsSocket !== ws) return; // replaced or closed on purpose
    vsSocket = null;
    clearInterval(vsPingTimer);
    if (!vsPin) return;
    if (e.code === 4404 || e.code === 4410) {
      vsRoomGone(e.code); // room expired or the host closed the lobby
      return;
    }
    startVsPolling();
    const delay = Math.min(30000, 1000 * 2 ** vsSocketRetries++);
    vsReconnectTimer = setTimeout(connectVsSocket, delay);
  });
}

function startVsPolling() {
  if (vsPollingInterval) return;
  vsPollingInterval = setInterval(pollVsStatus, 3000);
}

function stopVsPolling() {
  if (vsPollingInterval) {
    clearInterval(vsPollingInterval);
    vsPollingInterval = null;
  }
}

async function pollVsStatus() {
  if (!vsPin) return;
  try {
    const res = await fetch(`/api/vs/status/${vsPin}`);
    if (res.status === 404) {
      stopVsSync(); // room is gone; stop reconnecting
      vsRoomGone(4404);
      return;
    }
    if (!res.ok) return;
    queueVsUpdate(await res.json());
  } catch (_) {
    // Ignore network errors; the next poll or reconnect will catch up
  }
}

// Updates can arrive from the socket, a poll, or our own requests; apply them
// one at a time so a slow startVsGame can't interleave with the next update.
function queueVsUpdate(data) {
  data.received_at ??= performance.now();
  vsUpdateChain = vsUpdateChain.then(() => handleVsUpdate(data)).catch(() => {});
  return vsUpdateChain;
}

async function handleVsUpdate(data) {
  if (!vsPin || data.pin !== vsPin) return;

  // Phase 1 — in the lobby: fill seats until the host starts the game
  if (!vsGameStarted) {
    if (data.started) {
      vsGameStarted = true;
      vsRound = data.round;
      await startVsGame(data);
    } else {
      renderLobby(data);
    }
    return;
  }

  // Phase 3 — rematch: server round advanced (everyone detects the host's Play Again)
  if (data.round > vsRound) {
    vsRound = data.round;
    await startVsGame(data);
    return;
  }

  // Phase 2 — in-game: sync counts and detect someone winning or everyone else giving up
  if (data.round === vsRound) await applyVsState(data);
}

// ── VS rematch (host only) ─────────────────────────────────────
function setupVsRematch() {
  $("vs-rematch-btn").addEventListener("click", async () => {
    const btn = $("vs-rematch-btn");
    btn.disabled = true;
    btn.textContent = "Starting…";

    try {
      // The same state also arrives over the socket; the queue applies it once
      await queueVsUpdate(await postVs("rematch"));
    } catch (err) {
      btn.textContent = "Play Again";
      updateRematchControls();
      if (err.data?.error) toast(err.data.error);
    }
  });
}

// ── VS state reset ─────────────────────────────────────────────
function resetVsState() {
  leaveVsRoom();
  stopVsCountdown();
  vsMode = false;
  vsPin = null;
  vsSlot = null;
  vsHostSlot = 0;
  vsPlayers = [];
  vsCounts = {};
  vsWinner = null;
  vsWinBy = null;
  vsOut = false;
  vsLateJoin = false;
  vsGameStarted = false;
  vsRound = 1;
  vsRoomStarters = false;
  targetPlayer = null;
  targetImages = null;
}

// ── Back button ────────────────────────────────────────────────
function setupBackButton() {
  $("back-button").addEventListener("click", async () => {
    // Only ask when there's an active, unfinished run to lose
    if (!gameOver && guessedIds.size > 0) {
      const ok = await confirmAction({
        title: "Leave this game?",
        text: vsMode
          ? "You'll leave the match and forfeit this round."
          : "Your progress on this player won't be saved.",
        ok: "Leave",
      });
      if (!ok) return;
    }

    closeModal($("win-modal"));
    resetHintVisuals();
    hideOsk();

    if (vsMode) {
      resetVsState();
      exitVsGameUi();
      resetRound();
      showScreen("landing-screen");
    } else {
      exitVsGameUi();
      resetRound();
      showScreen("start-screen");
      targetPlayer = null;
      targetImages = null;
    }
  });
}

// ── Play again ─────────────────────────────────────────────────
function setupPlayAgain() {
  $("play-again-btn").addEventListener("click", async () => {
    closeModal($("win-modal"));

    if (vsMode) {
      resetVsState();
      exitVsGameUi();
      resetRound();
      hideOsk();
      showScreen("landing-screen");
      return;
    }

    resetHintVisuals();
    resetRound();
    targetPlayer = pickSoloTarget();
    await loadTargetImages();
    if (!SHOW_OSK) $("player-input").focus();
    showOsk();
  });
}

// ── Give up ────────────────────────────────────────────────────
function setupGiveUp() {
  $("give-up-button").addEventListener("click", async () => {
    if (gameOver) return;

    if (vsMode) {
      if (vsOut) return;
      const racing = vsOpponents().filter((p) => !p.forfeited);
      const winner = racing.length === 1 ? vsName(racing[0].slot) : null;
      const ok = await confirmAction({
        title: "Forfeit?",
        text:
          racing.length > 1
            ? "You'll sit out the rest of this round. The player is revealed when it ends."
            : `${winner === "Opponent" ? "Your opponent" : winner} wins this round and the player is revealed.`,
        ok: "Forfeit",
      });
      if (!ok || gameOver) return;
      // The server reveals the target once the round is decided
      try {
        const state = await postVs("forfeit");
        await queueVsUpdate(state);
      } catch (err) {
        console.warn("Failed to report VS forfeit", err);
        toast("Couldn't reach the game. Try again.");
      }
      return;
    }

    if (!targetPlayer) return;
    const ok = await confirmAction({
      title: "Give up?",
      text: "The player will be revealed and this counts as a loss.",
      ok: "Give up",
    });
    if (!ok || gameOver) return;
    gameOver = true;
    soloOutcome = "gaveup";
    $("player-input").disabled = true;
    clearSuggestions();
    recordGame(currentMode, false, guessCount);
    renderProgress();
    showResult();
  });
}

// ── Starter toggle ─────────────────────────────────────────────
// ── Starters preference ────────────────────────────────────────
// One setting behind both switches (Solo header, Versus create), kept across
// visits. The switches are always set from it, so a checkbox the browser
// restored on its own can't show a value the game doesn't use.
const STARTERS_KEY = "nbadle_starters_only";

function setStartersPref(on) {
  startersOnly = !!on;
  $("starter-toggle").checked = startersOnly;
  $("vs-starter-toggle").checked = startersOnly;
  try {
    localStorage.setItem(STARTERS_KEY, startersOnly ? "1" : "0");
  } catch {
    // Not persisted; still applies for this visit
  }
}

function loadStartersPref() {
  let on = false;
  try {
    on = localStorage.getItem(STARTERS_KEY) === "1";
  } catch {
    // Storage unavailable
  }
  setStartersPref(on);
}

function setupStarterToggle() {
  loadStartersPref();
  $("starter-toggle").addEventListener("change", async (e) => {
    setStartersPref(e.target.checked);
    resetHintVisuals();
    resetRound();
    await fetchPlayers();
    toast(startersOnly ? "Starters only: new player picked" : "All players: new player picked");
    if (SHOW_OSK) showOsk();
  });
}

// ── On-screen keyboard ─────────────────────────────────────────
function setupOnscreenKeyboard() {
  if (!SHOW_OSK) return;

  const keyboard = $("onscreen-keyboard");
  const input = $("player-input");

  input.removeAttribute("readonly");
  input.setAttribute("inputmode", "none");

  input.addEventListener(
    "touchstart",
    () => {
      showOsk();
      setTimeout(() => input.focus({ preventScroll: true }), 50);
    },
    { passive: true },
  );

  // A light tap under the finger, like a native keyboard. Android has the
  // Vibration API and taps on touch down. iOS Safari (and every iOS browser,
  // all WebKit) has no Vibration API and only plays a haptic when a finger
  // really taps a native switch; flipping one from script is silent. So on iOS
  // each key becomes a label wrapping a hidden switch: the browser's own click
  // after the tap toggles it and plays the haptic. That click must not be
  // cancelled, so iOS keys don't preventDefault on touchstart.
  const canVibrate = typeof navigator.vibrate === "function";

  function hapticTap() {
    if (canVibrate) navigator.vibrate(8);
  }

  if (!canVibrate) {
    keyboard.querySelectorAll("button.osk-key").forEach((btn) => {
      const key = document.createElement("label");
      for (const { name, value } of btn.attributes) key.setAttribute(name, value);
      key.setAttribute("role", "button");
      key.append(...btn.childNodes);
      const sw = document.createElement("input");
      sw.type = "checkbox";
      sw.setAttribute("switch", "");
      sw.hidden = true;
      sw.tabIndex = -1;
      key.append(sw);
      btn.replaceWith(key);
    });
    // Keep the caret in the search box after the switch toggles
    keyboard.addEventListener("change", () => input.focus({ preventScroll: true }));
  }

  const backspace = $("osk-backspace");
  const enterBtn = $("osk-enter");

  function flash(el, haptic = true) {
    if (!el) return;
    if (haptic) hapticTap();
    el.classList.add("osk-key--pressed");
    setTimeout(() => el.classList.remove("osk-key--pressed"), 100);
  }

  function pressKey(char) {
    if (gameOver) return;
    input.value += char;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flash(keyboard.querySelector(`[data-char="${char}"]`));
    input.focus({ preventScroll: true });
  }

  keyboard.querySelectorAll(".osk-key[data-char]").forEach((key) => {
    key.addEventListener(
      "touchstart",
      (e) => {
        if (canVibrate) e.preventDefault();
        pressKey(key.dataset.char);
      },
      { passive: false },
    );
  });

  let bsTimer = null, bsInterval = null;

  // Held backspace repeats silently; only the first press taps
  function doBackspace(repeat = false) {
    if (gameOver) return;
    input.value = input.value.slice(0, -1);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flash(backspace, !repeat);
    input.focus({ preventScroll: true });
  }

  backspace.addEventListener(
    "touchstart",
    (e) => {
      if (canVibrate) e.preventDefault();
      doBackspace();
      bsTimer = setTimeout(() => {
        bsInterval = setInterval(() => doBackspace(true), 80);
      }, 400);
    },
    { passive: false },
  );

  const stopBs = () => {
    clearTimeout(bsTimer);
    clearInterval(bsInterval);
  };
  backspace.addEventListener("touchend", stopBs);
  backspace.addEventListener("touchcancel", stopBs);

  enterBtn.addEventListener(
    "touchstart",
    (e) => {
      if (canVibrate) e.preventDefault();
      flash(enterBtn);
      if (gameOver) return;
      submitCurrent();
      input.focus({ preventScroll: true });
    },
    { passive: false },
  );
}

// ── Init ───────────────────────────────────────────────────────
function init() {
  if (typeof lucide !== "undefined") lucide.createIcons();
  vsPlayerId = getOrCreatePlayerId();
  setupModals();
  setupLanding();
  setupSoloModeSelect();
  setupVersusLobby();
  setupVersusCreate();
  setupVersusJoin();
  setupVsRematch();
  setupPostGameBar();
  setupBackButton();
  setupPlayAgain();
  setupGiveUp();
  setupAutocomplete();
  setupHintButton();
  setupStarterToggle();
  setupThemeToggle();
  setupHelpButton();
  setupStatsModal();
  setupShare();
  setupOnscreenKeyboard();
  // Prefetch players in background so autocomplete is ready
  fetchPlayers(true);
  joinFromInviteLink();
}

init();
