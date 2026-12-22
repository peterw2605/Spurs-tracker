// Poker dice scorecard, live: one shared game that every phone at the table
// sees and edits, synced through Supabase. The rules and the card are those of
// ../app.js — a rule change belongs in both files and in the database's
// poker_dice_points_ok (supabase/poker-dice.sql).
//
// The database holds the single game and accepts only legal moves. This page
// sends moves and renders whatever state comes back; it never writes the game
// wholesale, so two phones scoring at once cannot overwrite each other.

// Rolling a combination in one throw — serving it — is worth five on top.
const SERVE_BONUS = 5;

// Rows of the card. `perDie` rows score (matching dice x value); the rest are
// fixed-value combinations, all of which can be served. `shit` is a scoring
// row here, not a zero.
const ROWS = [
  { key: 'nines', label: '9s', perDie: 1 },
  { key: 'tens', label: '10s', perDie: 2 },
  { key: 'jacks', label: 'Jacks', perDie: 3 },
  { key: 'queens', label: 'Queens', perDie: 4 },
  { key: 'kings', label: 'Kings', perDie: 5 },
  { key: 'aces', label: 'Aces', perDie: 6 },
  { key: 'straight', label: 'Straight', fixed: 20 },
  { key: 'full', label: 'Full house', fixed: 30 },
  { key: 'poker', label: 'Poker', fixed: 40 },
  { key: 'grande', label: 'Grande', fixed: 50 },
  { key: 'shit', label: 'Shit', fixed: 10 },
];

// Three passes over the same rows. Every column scores at face value — the
// ×1/×2/×4 headers are kept as labels only, and multiply nothing.
const COLUMNS = [
  { key: 'x1', label: '×1' },
  { key: 'x2', label: '×2' },
  { key: 'x4', label: '×4' },
];

const CELLS_PER_CARD = ROWS.length * COLUMNS.length;
const MAX_PLAYERS = 8;
const TABLE = 'poker_dice_game';

const STATUS_TEXT = {
  connecting: 'Connecting…',
  live: 'Live',
  reconnecting: 'Reconnecting…',
};

const state = {
  game: null, // { gameId, rev, players, history } as the database last sent it
  connection: 'connecting',
  setupNames: ['', ''],
  // The gameId on screen when New game was tapped, while players are being
  // chosen. If a different game arrives meanwhile, someone else got there first.
  settingUp: null,
  open: null, // { playerId, rowKey, colKey } while the sheet is up
  saving: false,
};

const el = {
  notConfigured: document.getElementById('not-configured'),
  notConfiguredText: document.getElementById('not-configured-text'),
  setup: document.getElementById('setup'),
  game: document.getElementById('game'),
  playerInputs: document.getElementById('player-inputs'),
  addPlayer: document.getElementById('add-player'),
  startGame: document.getElementById('start-game'),
  cancelSetup: document.getElementById('cancel-setup'),
  cards: document.getElementById('cards'),
  leaderboard: document.getElementById('leaderboard'),
  progress: document.getElementById('progress'),
  subtitle: document.getElementById('subtitle'),
  status: document.getElementById('status'),
  notice: document.getElementById('notice'),
  share: document.getElementById('share'),
  undo: document.getElementById('undo'),
  newGame: document.getElementById('new-game'),
  sheet: document.getElementById('sheet'),
  sheetPanel: document.getElementById('sheet-panel'),
  sheetTitle: document.getElementById('sheet-title'),
  sheetSub: document.getElementById('sheet-sub'),
  sheetOptions: document.getElementById('sheet-options'),
  sheetError: document.getElementById('sheet-error'),
  sheetClear: document.getElementById('sheet-clear'),
};

const players = () => state.game?.players ?? [];
const cellKey = (rowKey, colKey) => `${rowKey}:${colKey}`;
const rowByKey = (key) => ROWS.find((row) => row.key === key);
const colByKey = (key) => COLUMNS.find((col) => col.key === key);
const playerById = (id) => players().find((player) => player.id === id);

function filledCount(player) {
  return Object.keys(player.scores).length;
}

function columnTotal(player, colKey) {
  return ROWS.reduce((sum, row) => sum + (player.scores[cellKey(row.key, colKey)] || 0), 0);
}

function total(player) {
  return COLUMNS.reduce((sum, col) => sum + columnTotal(player, col.key), 0);
}

const cardComplete = (player) => filledCount(player) === CELLS_PER_CARD;
const gameComplete = () => players().length > 0 && players().every(cardComplete);
const gameStarted = () => players().some((player) => filledCount(player) > 0);

/* ---------- cell comparison ---------- */

// Once every player has written the same cell, it can be compared across the
// table: all square is yellow, otherwise a player is green or red against the
// average of the others. A crossed-out 0 counts as written, so a row everyone
// gave up on comes out yellow rather than uncoloured.
function cellComparison(player, key) {
  if (players().length < 2) return null;

  const mine = player.scores[key];
  if (mine === undefined) return null;

  const others = players().filter((other) => other !== player).map((other) => other.scores[key]);
  if (others.some((value) => value === undefined)) return null;

  if (others.every((value) => value === mine)) return 'tie';

  const average = others.reduce((sum, value) => sum + value, 0) / others.length;
  if (mine > average) return 'above';
  if (mine < average) return 'below';
  // Dead on the others' average without matching them — nothing useful to say.
  return null;
}

const COMPARISON_LABEL = {
  tie: 'level with everyone',
  above: 'above the others’ average',
  below: 'below the others’ average',
};

/* ---------- connection ---------- */

const config = window.POKER_DICE_SUPABASE || {};
const db =
  config.url && config.key && window.supabase
    ? window.supabase.createClient(config.url, config.key, { auth: { persistSession: false } })
    : null;

// Updates can arrive out of order — a move's own reply racing the broadcast of
// an earlier one — so only a newer revision replaces what is on screen.
function applyGame(next) {
  if (!next || (state.game && next.rev <= state.game.rev)) return;
  const replaced = state.game && next.gameId !== state.game.gameId;
  state.game = next;

  if (state.settingUp && next.gameId !== state.settingUp) {
    state.settingUp = null;
    flash('Someone else has started a new game.');
  }
  if (state.open && (replaced || !playerById(state.open.playerId))) closeSheet();

  show();
}

async function fetchGame() {
  const { data, error } = await db.from(TABLE).select('state').eq('id', 1).single();
  if (error) {
    flash('Couldn’t load the game. Check the connection.');
    return;
  }
  applyGame(data.state);
}

// Every change goes through one of the database's move functions. The reply is
// the new state, applied straight away rather than waiting for the broadcast.
async function move(fn, args) {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw error;
  applyGame(data);
}

function describeError(error) {
  if (/stale game/.test(error?.message ?? '')) {
    const message = 'Someone started a new game, so that wasn’t saved.';
    // Loading the new game closes the sheet; the notice outlasts it.
    flash(message);
    fetchGame();
    return message;
  }
  return 'Couldn’t save. Check the connection and try again.';
}

function setConnection(connection) {
  state.connection = connection;
  el.status.dataset.state = connection;
  el.status.textContent = STATUS_TEXT[connection];
}

let noticeTimer;
function flash(message) {
  el.notice.textContent = message;
  el.notice.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    el.notice.hidden = true;
  }, 6000);
}

/* ---------- screens ---------- */

function show() {
  const choosing = state.settingUp !== null || players().length === 0;
  // Rebuilt only on the way in, so an update from another phone cannot wipe
  // names halfway through being typed.
  if (choosing && el.setup.hidden) renderSetup();

  el.setup.hidden = !choosing;
  el.game.hidden = choosing;
  el.cancelSetup.hidden = players().length === 0;
  el.newGame.disabled = !state.game || choosing;

  if (choosing) {
    el.subtitle.textContent = players().length
      ? 'Choose the players for the next game.'
      : 'Add the players, then start. Everyone with the link joins this game.';
    el.undo.disabled = true;
  } else {
    render();
  }
}

/* ---------- setup ---------- */

function renderSetup() {
  el.playerInputs.innerHTML = '';
  state.setupNames.forEach((name, index) => {
    const item = document.createElement('li');

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'player-input';
    input.value = name;
    input.placeholder = `Player ${index + 1}`;
    input.maxLength = 20;
    input.autocomplete = 'off';
    input.setAttribute('aria-label', `Player ${index + 1} name`);
    input.addEventListener('input', () => {
      state.setupNames[index] = input.value;
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') startGame();
    });
    item.append(input);

    if (state.setupNames.length > 1) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'icon-button';
      remove.innerHTML = '&times;';
      remove.setAttribute('aria-label', `Remove player ${index + 1}`);
      remove.addEventListener('click', () => {
        state.setupNames.splice(index, 1);
        renderSetup();
      });
      item.append(remove);
    }

    el.playerInputs.append(item);
  });

  el.addPlayer.disabled = state.setupNames.length >= MAX_PLAYERS;
}

async function startGame() {
  if (el.startGame.disabled) return;
  if (gameStarted() && !confirm('Replace the game on everyone’s phone? The current scores are lost.')) return;

  const names = state.setupNames.map((name, index) => name.trim() || `Player ${index + 1}`);
  el.startGame.disabled = true;
  try {
    const { data, error } = await db.rpc('poker_dice_new_game', { p_names: names });
    if (error) throw error;
    state.settingUp = null;
    applyGame(data);
  } catch {
    flash('Couldn’t start the game. Check the connection and try again.');
  } finally {
    el.startGame.disabled = false;
  }
}

/* ---------- scorecards ---------- */

function render() {
  renderLeaderboard();
  renderCards();

  const filled = players().reduce((sum, player) => sum + filledCount(player), 0);
  const cells = players().length * CELLS_PER_CARD;
  el.progress.textContent = gameComplete()
    ? 'All cards full — game over.'
    : `${filled} of ${cells} cells filled.`;

  if (gameComplete()) {
    const best = Math.max(...players().map(total));
    const winners = players().filter((player) => total(player) === best);
    el.subtitle.textContent =
      winners.length === 1
        ? `${winners[0].name} wins with ${best}.`
        : `Tied on ${best}: ${winners.map((player) => player.name).join(', ')}.`;
  } else {
    el.subtitle.textContent = 'Tap a cell to score it.';
  }

  el.undo.disabled = state.game.history.length === 0;
}

function renderLeaderboard() {
  const ranked = [...players()].sort((a, b) => total(b) - total(a));
  el.leaderboard.innerHTML = '';
  ranked.forEach((player) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    chip.innerHTML = `<span class="chip-name"></span><span class="chip-total">${total(player)}</span>`;
    chip.querySelector('.chip-name').textContent = player.name;
    // Chips double as navigation on phones, where cards scroll horizontally.
    chip.addEventListener('click', () => {
      document
        .getElementById(`card-${player.id}`)
        ?.scrollIntoView({ behavior: 'smooth', inline: 'start', block: 'nearest' });
    });
    el.leaderboard.append(chip);
  });
}

function renderCards() {
  // Another phone's move re-renders this one: keep whichever card was in view
  // rather than snapping back to the first.
  const scrolled = el.cards.scrollLeft;
  el.cards.innerHTML = '';
  players().forEach((player) => {
    el.cards.append(buildCard(player));
  });
  el.cards.scrollLeft = scrolled;
}

function buildCard(player) {
  const card = document.createElement('section');
  card.className = 'card';
  card.id = `card-${player.id}`;

  const head = document.createElement('header');
  head.className = 'card-head';
  const name = document.createElement('h2');
  name.textContent = player.name;
  const score = document.createElement('span');
  score.className = 'card-total';
  score.textContent = total(player);
  head.append(name, score);
  card.append(head);

  const table = document.createElement('table');
  table.className = 'score-table';

  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  headRow.innerHTML = '<th scope="col"></th>';
  COLUMNS.forEach((col) => {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = col.label;
    headRow.append(th);
  });
  thead.append(headRow);
  table.append(thead);

  const tbody = document.createElement('tbody');
  ROWS.forEach((row) => {
    const tr = document.createElement('tr');
    const th = document.createElement('th');
    th.scope = 'row';
    // Kept to one line so the combination rows stay as tall as the number rows.
    th.innerHTML = `${row.label}<small>${row.perDie ? `${row.perDie}/die` : `${row.fixed} (+${SERVE_BONUS})`}</small>`;
    tr.append(th);

    COLUMNS.forEach((col) => {
      const td = document.createElement('td');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cell';
      const key = cellKey(row.key, col.key);
      const value = player.scores[key];
      if (value === undefined) {
        button.textContent = '–';
        button.classList.add('empty');
      } else {
        button.textContent = value;
        if (value === 0) button.classList.add('zero');
      }
      // Colour never carries meaning on its own: the same comparison goes into
      // the label a screen reader reads and into the tooltip.
      const comparison = cellComparison(player, key);
      if (comparison) button.classList.add(comparison);
      button.setAttribute(
        'aria-label',
        `${player.name}, ${row.label}, ${col.label}: ${value === undefined ? 'empty' : value}` +
          (comparison ? `, ${COMPARISON_LABEL[comparison]}` : ''),
      );
      if (comparison) button.title = COMPARISON_LABEL[comparison];
      button.addEventListener('click', () => openSheet(player.id, row.key, col.key));
      td.append(button);
      tr.append(td);
    });

    tbody.append(tr);
  });
  table.append(tbody);

  const tfoot = document.createElement('tfoot');
  const footRow = document.createElement('tr');
  footRow.innerHTML = '<th scope="row">Total</th>';
  COLUMNS.forEach((col) => {
    const td = document.createElement('td');
    td.textContent = columnTotal(player, col.key);
    footRow.append(td);
  });
  tfoot.append(footRow);
  table.append(tfoot);

  card.append(table);
  return card;
}

/* ---------- entry sheet ---------- */

function openSheet(playerId, rowKey, colKey) {
  const player = playerById(playerId);
  const row = rowByKey(rowKey);
  const col = colByKey(colKey);
  if (!player || !row || !col) return;

  state.open = { playerId, rowKey, colKey };
  const current = player.scores[cellKey(rowKey, colKey)];

  el.sheetTitle.textContent = `${row.label} ${col.label}`;
  el.sheetSub.textContent = row.perDie
    ? `${player.name} — how many ${row.label}? (${row.perDie} point${row.perDie === 1 ? '' : 's'} per die)`
    : `${player.name} — ${row.fixed} points, ${row.fixed + SERVE_BONUS} if served`;

  el.sheetOptions.innerHTML = '';
  const options = row.perDie
    ? [0, 1, 2, 3, 4, 5].map((count) => ({
        label: String(count),
        note: `${count * row.perDie}`,
        points: count * row.perDie,
      }))
    : [
        { label: 'Rolled it', note: `${row.fixed}`, points: row.fixed },
        { label: 'Served', note: `${row.fixed + SERVE_BONUS}`, points: row.fixed + SERVE_BONUS },
        { label: 'Cross out', note: '0', points: 0 },
      ];

  options.forEach((option) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'option';
    if (current === option.points) button.classList.add('selected');
    button.innerHTML = `<span class="option-label"></span><span class="option-note"></span>`;
    button.querySelector('.option-label').textContent = option.label;
    button.querySelector('.option-note').textContent = `${option.note} pts`;
    button.addEventListener('click', () => writeCell(option.points));
    el.sheetOptions.append(button);
  });

  el.sheetError.hidden = true;
  el.sheetClear.hidden = current === undefined;
  el.sheet.hidden = false;
  document.body.classList.add('sheet-open');
  el.sheetOptions.querySelector('button')?.focus();
}

function closeSheet() {
  el.sheet.hidden = true;
  document.body.classList.remove('sheet-open');
  state.open = null;
}

function setSaving(saving) {
  state.saving = saving;
  el.sheetPanel.classList.toggle('saving', saving);
  el.sheetPanel.querySelectorAll('.option, #sheet-clear').forEach((button) => {
    button.disabled = saving;
  });
}

// The sheet stays open until the database has the move, so a dropped
// connection shows up as an error here instead of a score that silently
// never reached the other phones. null clears the cell.
async function writeCell(points) {
  if (!state.open || state.saving) return;
  const { playerId, rowKey, colKey } = state.open;

  el.sheetError.hidden = true;
  setSaving(true);
  try {
    await move('poker_dice_set_cell', {
      p_game: state.game.gameId,
      p_player: playerId,
      p_cell: cellKey(rowKey, colKey),
      p_points: points,
    });
    closeSheet();
  } catch (error) {
    el.sheetError.textContent = describeError(error);
    el.sheetError.hidden = false;
  } finally {
    setSaving(false);
  }
}

// Undo is shared, so it says whose move it is about to take back.
async function undo() {
  const last = state.game?.history.at(-1);
  if (!last) return;
  const [rowKey, colKey] = last.cell.split(':');
  const who = playerById(last.player)?.name ?? 'a player';
  const what = `${rowByKey(rowKey)?.label ?? rowKey} ${colByKey(colKey)?.label ?? colKey}`;
  if (!confirm(`Undo the last change — ${who}’s ${what}? It is undone on every phone.`)) return;

  try {
    await move('poker_dice_undo', { p_game: state.game.gameId });
  } catch (error) {
    flash(describeError(error));
  }
}

async function share() {
  const url = location.href.split('#')[0];
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Poker Dice', text: 'Join the poker dice game', url });
    } catch {
      // Dismissing the share sheet rejects; nothing to do.
    }
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    flash('Link copied — send it to the table.');
  } catch {
    prompt('Copy this link and send it to the table:', url);
  }
}

/* ---------- wiring ---------- */

el.addPlayer.addEventListener('click', () => {
  if (state.setupNames.length >= MAX_PLAYERS) return;
  state.setupNames.push('');
  renderSetup();
  el.playerInputs.querySelector('li:last-child input')?.focus();
});

el.startGame.addEventListener('click', startGame);
el.undo.addEventListener('click', undo);
el.share.addEventListener('click', share);
el.sheetClear.addEventListener('click', () => writeCell(null));

el.newGame.addEventListener('click', () => {
  if (!state.game) return;
  state.setupNames = players().length ? players().map((player) => player.name) : ['', ''];
  state.settingUp = state.game.gameId;
  show();
});

el.cancelSetup.addEventListener('click', () => {
  state.settingUp = null;
  show();
});

el.sheet.addEventListener('click', (event) => {
  if (event.target.closest('[data-close]') && !state.saving) closeSheet();
});

document.addEventListener('keydown', (event) => {
  if (el.sheet.hidden) return;
  if (event.key === 'Escape') {
    if (!state.saving) closeSheet();
    return;
  }
  // Number rows take a digit straight from the keyboard.
  const row = rowByKey(state.open?.rowKey);
  if (row?.perDie && /^[0-5]$/.test(event.key)) {
    writeCell(Number(event.key) * row.perDie);
  }
});

function start() {
  if (!db) {
    setConnection('connecting');
    el.status.hidden = true;
    el.subtitle.textContent = 'Not connected.';
    if (config.url && config.key) {
      // Configured, but the client library did not load (offline, or blocked).
      el.notConfiguredText.textContent =
        'The live connection could not load. Check the connection and reload the page.';
    }
    el.notConfigured.hidden = false;
    return;
  }

  db.channel('poker-dice')
    .on(
      'postgres_changes',
      { event: 'UPDATE', schema: 'public', table: TABLE, filter: 'id=eq.1' },
      (payload) => applyGame(payload.new.state),
    )
    .subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        setConnection('live');
        // Catch up on anything that changed while the channel was down.
        fetchGame();
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        setConnection('reconnecting');
      }
    });

  // A locked phone drops its connection without noticing; on waking it asks
  // for the current game rather than waiting for the next change.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') fetchGame();
  });
  window.addEventListener('online', fetchGame);

  fetchGame();
}

start();
