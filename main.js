// Walker: DOM wiring. Connects to LUNA, follows the focused session, and plays the bassist
// from logic.js on an instrument track while LUNA's transport runs. Every listener returned
// by onChange is kept so it can be released when the session changes.

const W = AddOnLogic;
const $ = (id) => document.getElementById(id);
const STORE_KEY = 'com.uaudio.walker.settings';
const TICK_MS = 4; // how often the performer checks the playhead

let luna;
let session;
let midi;
let releases = [];
const keep = (u) => releases.push(u);
const release = () => {
  for (const u of releases) u();
  releases = [];
};

// Settings are a per-viewer convenience, so browser storage is fine (and optional).
const settings = { key: 5, form: 'jazz', feel: 'auto', busy: 0.4, leadMs: 20, armed: true, trackId: null, gmProgram: 32 };
try { Object.assign(settings, JSON.parse(localStorage.getItem(STORE_KEY) || '{}')); } catch {}
const save = () => { try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch {} };

const bassist = W.createBassist({ key: settings.key, form: settings.form, feel: settings.feel, busy: settings.busy });
let performer = null;
let clock = null;
let loop = null;

// ---- Controls -------------------------------------------------------------------------

function fillSelect(el, entries, value) {
  el.innerHTML = '';
  for (const [v, label] of entries) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label;
    el.appendChild(o);
  }
  el.value = String(value);
}

fillSelect($('key'), W.NOTE_NAMES.map((n, i) => [i, n]), settings.key);
fillSelect($('form'), Object.entries(W.FORMS).map(([id, f]) => [id, f.name]), settings.form);
fillSelect($('feel'), Object.entries(W.FEELS), settings.feel);
fillSelect($('sound'), W.GM_BASSES, settings.gmProgram);
$('sound').onchange = () => {
  settings.gmProgram = Number($('sound').value);
  save();
  applyProgram();
};

/** Apple's General MIDI synth forgets its program; send the chosen bass before playing. */
function applyProgram() {
  const track = selectedTrack();
  if (!track || !midi || !W.isGeneralMidi(track)) return;
  midi.sendProgramChange(session.uid, track.id, settings.gmProgram).catch(() => {});
}
$('busy').value = settings.busy;
$('lead').value = settings.leadMs;

function changed(patch) {
  Object.assign(settings, patch);
  save();
  bassist.set({ key: settings.key, form: settings.form, feel: settings.feel, busy: settings.busy });
  if (performer && clock) performer.replan(clock.tick(performance.now()));
  renderChart();
  renderLabels();
}

$('key').onchange = () => changed({ key: Number($('key').value) });
$('form').onchange = () => changed({ form: $('form').value });
$('feel').onchange = () => changed({ feel: $('feel').value });
$('busy').oninput = () => { settings.busy = Number($('busy').value); renderLabels(); };
$('busy').onchange = () => changed({ busy: Number($('busy').value) });
$('lead').oninput = () => {
  settings.leadMs = Number($('lead').value);
  save();
  performer?.setLead(settings.leadMs);
  renderLabels();
};
$('arm').onclick = () => {
  settings.armed = !settings.armed;
  save();
  if (!settings.armed) performer?.stop();
  renderLabels();
};
$('track').onchange = () => {
  performer?.stop(); // release the note on the old track first
  settings.trackId = $('track').value || null;
  save();
  watchInstrument().then(applyProgram);
};

function renderLabels() {
  $('busy-val').textContent = `${Math.round(settings.busy * 100)}%`;
  $('lead-val').textContent = `${settings.leadMs > 0 ? '+' : ''}${settings.leadMs} ms`;
  $('arm').classList.toggle('on', settings.armed);
  $('arm').textContent = settings.armed ? 'Walking' : 'Resting';
}

// ---- Chart ----------------------------------------------------------------------------

function renderChart() {
  const chart = $('chart');
  chart.innerHTML = '';
  const chords = W.chordsOf(settings.form, settings.key);
  for (let bar = 0; bar < 12; bar++) {
    const cell = document.createElement('div');
    cell.className = 'bar';
    cell.dataset.bar = bar;
    cell.textContent = chords.filter((c) => c.bar === bar).map((c) => c.name).join('  ');
    chart.appendChild(cell);
  }
}

let shownBar = -1;
function renderPosition() {
  if (!performer || !clock) return;
  const tick = clock.tick(performance.now());
  const pos = tick === null ? null : performer.position(tick);
  const bar = pos && session?.transport.playing.value ? pos.bar : -1;
  if (bar !== shownBar) {
    for (const el of $('chart').children) el.classList.toggle('now', Number(el.dataset.bar) === bar);
    shownBar = bar;
  }
  $('chorus').textContent = pos ? `Chorus ${pos.chorus + 1}` : '';
  const last = performer.lastPlayed;
  $('note').textContent = performer.held !== null ? W.noteName(performer.held) : last ? W.noteName(last.note) : '–';
  $('note').classList.toggle('sounding', performer.held !== null);
}

// ---- Tracks ---------------------------------------------------------------------------

let watchedSlot = null; // release for the selected track's instrument-slot listener

async function renderTracks() {
  const tracks = W.bassTracks(session);
  if (!tracks.some((t) => t.id === settings.trackId)) settings.trackId = tracks[0]?.id ?? null;
  fillSelect($('track'), tracks.map((t) => [t.id, t.name.value ?? t.id]), settings.trackId ?? '');
  $('track').disabled = tracks.length === 0;
  $('new-track').hidden = tracks.length > 0;
  await watchInstrument();
}

/** Follow the selected track's instrument slot, so the page can say when it makes no sound. */
async function watchInstrument() {
  watchedSlot?.();
  watchedSlot = null;
  const track = selectedTrack();
  if (track) {
    await track.effects.load?.();
    const slot = W.instrumentSlot(track);
    if (slot) {
      const offs = [slot.pluginId.onChange(hint), slot.pluginError?.onChange(hint)].filter(Boolean);
      watchedSlot = () => offs.forEach((u) => u());
    }
  }
  hint();
}

const selectedTrack = () => (session && settings.trackId ? session.tracks.byId(settings.trackId) : null);

async function loadSound(track) {
  $('load-sound').disabled = true;
  $('hint').textContent = 'Loading a bass sound...';
  const result = await W.loadBassInstrument(luna, session, track).catch(() => null);
  $('load-sound').disabled = false;
  await watchInstrument();
  applyProgram();
  if (!result) $('hint').textContent = 'No instrument would load (none licensed?). Load one on the track in LUNA.';
  else $('hint').textContent = `Loaded ${result.plugin}${result.preset ? `: ${result.preset}` : ''}. Press play.`;
}

$('new-track').onclick = async () => {
  const [track] = await session.newTrack({ name: 'Walker Bass', trackType: 'instrument', stemFormat: 'stereo' }); // the GM synth runs only in stereo
  settings.trackId = track.id;
  save();
  await renderTracks();
  await loadSound(track);
};
$('load-sound').onclick = () => { const t = selectedTrack(); if (t) loadSound(t); };

function hint() {
  const ts = session?.transport.timeSignature.value;
  const track = selectedTrack();
  const silent = track && track.effects.items.length > 0 && !W.hasInstrument(track);
  $('load-sound').hidden = !silent;
  $('sound-row').hidden = !(track && W.isGeneralMidi(track));
  $('hint').classList.toggle('warn', Boolean(silent));
  let text = '';
  if (!settings.trackId) text = 'Add an instrument track with a bass sound, then press play.';
  else if (silent) text = 'This track has no instrument loaded, so Walker\'s notes make no sound.';
  else if (ts && (ts.numerator !== 4 || ts.denominator !== 4)) text = `Walker plays in 4/4; the session is in ${Luna.formatTimeSignature(ts)}.`;
  else text = 'Arm the bass track to record what Walker plays.';
  $('hint').textContent = text;
}

// ---- Session --------------------------------------------------------------------------

async function bindSession() {
  release();
  watchedSlot?.();
  watchedSlot = null;
  performer?.stop();
  clearInterval(loop);
  performer = null;
  clock = null;
  session = luna.sessions.current();
  if (!session) {
    $('status').textContent = 'no session open';
    return;
  }
  await session.ready();
  $('status').textContent = session.name.value ?? session.uid;

  const t = session.transport;
  const timeline = session.musical.timeline;
  clock = W.createClock(timeline);
  performer = W.createPerformer({
    bassist,
    timeline,
    bar1Tick: timeline.tickAtBar(1),
    leadMs: settings.leadMs,
    send: (note, velocity, on) => {
      if (!settings.trackId) return;
      midi.sendMidiNote(session.uid, settings.trackId, note, velocity, on).catch(() => {});
    },
  });

  const onLocation = () => {
    const loc = t.location.value;
    if (loc?.tick === undefined) return;
    clock.push(loc.tick, performance.now(), t.playing.value === true);
    $('location').textContent = Luna.formatBarBeat(loc.bar_beat);
  };
  const onPlaying = () => {
    $('play').classList.toggle('on', t.playing.value === true);
    if (t.playing.value !== true) performer.stop();
    else applyProgram();
    onLocation();
  };
  const onTempo = () => { $('tempo').textContent = t.tempo.value ? `${Math.round(t.tempo.value * 10) / 10} BPM` : ''; };
  onLocation();
  onPlaying();
  onTempo();
  keep(t.location.onChange(onLocation));
  keep(t.playing.onChange(onPlaying));
  keep(t.tempo.onChange(onTempo));
  keep(t.timeSignature.onChange(hint));
  // A tempo or meter edit moves bar 1 and every planned note: replan from the next bar.
  keep(timeline.onChange(() => {
    performer.setBar1(timeline.tickAtBar(1));
    performer.replan(clock.tick(performance.now()));
  }));
  $('play').onclick = () => t.play();
  $('stop').onclick = () => t.stop();

  renderTracks();
  keep(session.tracks.onChange(renderTracks));
  for (const track of session.visibleTracks) keep(track.name.onChange(renderTracks));

  loop = setInterval(() => {
    if (settings.armed && t.playing.value === true) performer.update(clock.tick(performance.now()));
  }, TICK_MS);
  keep(() => clearInterval(loop));
}

function frame() {
  renderPosition();
  requestAnimationFrame(frame);
}

async function connect() {
  for (;;) {
    try {
      // Inside LUNA the page URL carries ?port=; in a browser this falls back to LUNA on
      // localhost.
      luna = await Luna.connect();
      break;
    } catch (e) {
      $('status').textContent = e instanceof Luna.NotRunning ? 'waiting for LUNA...' : e.message;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  midi = new Luna.SendMidi(luna);
  // LUNA's standard undo, redo, play and record keys, for any key this page does not handle.
  Luna.bindShortcuts(luna);
  await luna.sessions.ready();
  luna.sessions.focused.onChange(bindSession);
  luna.sessions.items.onChange(bindSession);
  luna.status.onChange(() => {
    if (luna.status.value === 'disconnected') {
      $('status').textContent = 'reconnecting...';
      performer?.stop();
    }
  });
  await bindSession();
}

renderChart();
renderLabels();
requestAnimationFrame(frame);
connect();
