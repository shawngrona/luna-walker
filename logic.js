// Walker: logic that does not touch the DOM, so tests can exercise it against Luna.MockEngine.
//
// Three parts:
//   createBassist  - the musician: improvises one chorus of bass at a time over a form.
//   createClock    - LUNA pushes the playhead only a few times a second; this estimates it
//                    between pushes from the wall clock and the session's tempo map.
//   createPerformer - turns the playhead into live MIDI: plans choruses, fires each note when
//                    the playhead reaches it, follows seeks, loops and setting changes.

const NOTE_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

const QUALITIES = {
  7: { label: '7', tones: [0, 4, 7, 10], scale: [0, 2, 4, 5, 7, 9, 10] },
  m7: { label: 'm7', tones: [0, 3, 7, 10], scale: [0, 2, 3, 5, 7, 9, 10] },
  dim7: { label: '°7', tones: [0, 3, 6, 9], scale: [0, 2, 3, 5, 6, 8, 9, 11] },
  alt: { label: '7alt', tones: [0, 4, 10, 1], scale: [0, 1, 3, 4, 6, 8, 10] },
};

// Each bar is a list of [degree above the key, quality, beats]. All forms are 12 bars of 4/4.
const FORMS = {
  jazz: {
    name: 'Jazz Blues',
    bars: [
      [[0, '7', 4]], [[5, '7', 4]], [[0, '7', 4]], [[7, 'm7', 2], [0, '7', 2]],
      [[5, '7', 4]], [[6, 'dim7', 4]], [[0, '7', 4]], [[9, 'alt', 4]],
      [[2, 'm7', 4]], [[7, '7', 4]], [[0, '7', 2], [9, 'alt', 2]], [[2, 'm7', 2], [7, '7', 2]],
    ],
  },
  basic: {
    name: 'Basic Blues',
    bars: [
      [[0, '7', 4]], [[5, '7', 4]], [[0, '7', 4]], [[0, '7', 4]],
      [[5, '7', 4]], [[5, '7', 4]], [[0, '7', 4]], [[0, '7', 4]],
      [[7, '7', 4]], [[5, '7', 4]], [[0, '7', 4]], [[7, '7', 4]],
    ],
  },
  minor: {
    name: 'Minor Blues',
    bars: [
      [[0, 'm7', 4]], [[5, 'm7', 4]], [[0, 'm7', 4]], [[0, 'm7', 4]],
      [[5, 'm7', 4]], [[5, 'm7', 4]], [[0, 'm7', 4]], [[0, 'm7', 4]],
      [[8, '7', 4]], [[7, 'alt', 4]], [[0, 'm7', 4]], [[7, 'alt', 4]],
    ],
  },
};

const FEELS = { auto: 'Two, then walk', walk: 'Walk', two: 'Two feel' };

const BEATS_PER_BAR = 4;
const LOWEST = 28; // E1, a four-string bass
const HIGHEST = 55; // G3: the ceiling the line works up to over the first choruses

const pc = (n) => ((n % 12) + 12) % 12;

/** Seeded random numbers (mulberry32), so tests can replay a performance. */
function makeRng(seed = Date.now()) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The form's chords in order, each with its start beat within the chorus. */
function chordsOf(formId, key) {
  const out = [];
  let beat = 0;
  FORMS[formId].bars.forEach((bar, barIndex) => {
    for (const [degree, quality, beats] of bar) {
      const root = pc(key + degree);
      out.push({ root, quality, beats, beat, bar: barIndex, name: NOTE_NAMES[root] + QUALITIES[quality].label });
      beat += beats;
    }
  });
  return out;
}

function noteName(n) {
  return NOTE_NAMES[pc(n)] + (Math.floor(n / 12) - 1);
}

/**
 * The bass player. `chorus(index)` improvises the next chorus and returns its notes as
 * `{ beat, note, velocity, length, offsetMs, ghost }`, beats counted from the chorus start.
 * Each chorus carries on from where the last one ended, so the line never resets.
 *
 * options: key (0 = C .. 11 = B), form ('jazz' | 'basic' | 'minor'),
 *          feel ('auto' | 'walk' | 'two'), busy (0..1), rng.
 */
function createBassist(options = {}) {
  const opts = { key: 5, form: 'jazz', feel: 'auto', busy: 0.4, rng: Math.random, ...options };
  const rng = opts.rng;
  let last = null;
  let dir = 1;
  let aim = null; // the note the last approach led into

  const weighted = (cands) => {
    const total = cands.reduce((s, c) => s + c.w, 0);
    let r = rng() * total;
    for (const c of cands) if ((r -= c.w) <= 0) return c.note;
    return cands[cands.length - 1].note;
  };

  // How natural a leap from `from` to `to` is for a walking line.
  const leapWeight = (from, to) => {
    const d = Math.abs(to - from);
    if (d === 0) return 0.03;
    if (d <= 2) return 1;
    if (d <= 4) return 0.75;
    if (d <= 7) return 0.35;
    if (d === 12) return 0.25;
    return 0.08;
  };

  // Every octave of a pitch class inside the range.
  const octaves = (pitchClass, hi) => {
    const out = [];
    for (let n = LOWEST; n <= hi; n++) if (pc(n) === pitchClass) out.push(n);
    return out;
  };

  const towardsMiddle = (note, hi) => (note > hi - 4 ? -1 : note < LOWEST + 5 ? 1 : 0);

  function pick(pitchClasses, hi, base = 1) {
    const cands = [];
    for (const { pcl, w } of pitchClasses) {
      for (const n of octaves(pcl, hi)) {
        let weight = w * base * (last === null ? (Math.abs(n - 38) < 7 ? 1 : 0.1) : leapWeight(last, n));
        if (last !== null) {
          const pull = towardsMiddle(last, hi);
          const motion = Math.sign(n - last);
          if (pull && motion === pull) weight *= 2.5;
          else if (!pull && motion === dir) weight *= 1.8;
        }
        if (weight > 0) cands.push({ note: n, w: weight });
      }
    }
    return weighted(cands);
  }

  function chorus(index = 0) {
    const chords = chordsOf(opts.form, opts.key);
    const firstNext = chordsOf(opts.form, opts.key)[0];
    const hi = Math.min(HIGHEST, 49 + index * 2); // the line climbs as the choruses build
    const two = opts.feel === 'two' || (opts.feel === 'auto' && index === 0);
    const busy = Math.max(0, Math.min(1, opts.busy));
    const notes = [];

    const push = (beat, note, length, accent = 0) => {
      if (last !== null && note !== last && rng() < 0.2) dir = Math.sign(note - last) || dir;
      if (last !== null && rng() < 0.15) dir = -dir;
      last = note;
      notes.push({
        beat,
        note,
        length,
        velocity: Math.max(1, Math.min(127, Math.round(86 + accent + (rng() - 0.5) * 14))),
        offsetMs: Math.round((rng() - 0.5) * 14),
        ghost: false,
      });
    };

    chords.forEach((ch, i) => {
      const next = chords[i + 1] ?? firstNext;
      const Q = QUALITIES[ch.quality];
      const chordPc = (t) => pc(ch.root + t);
      const downbeat = () => {
        // Land where the approach was heading, nearly always.
        const target = aim;
        aim = null;
        if (target !== null && pc(target) === ch.root && rng() < 0.9) return target;
        return pick([
          { pcl: ch.root, w: 7 },
          { pcl: chordPc(Q.tones[1]), w: 1 },
          { pcl: chordPc(Q.tones[2]), w: 0.8 },
        ], hi);
      };
      const approach = () => {
        const near = last === null ? 38 : last;
        const target = octaves(next.root, hi).sort((a, b) => Math.abs(a - near) - Math.abs(b - near))[0];
        const fifth = pc(next.root + 7);
        const cands = [
          { pcl: pc(target + 1), w: 3 },
          { pcl: pc(target - 1), w: 3 },
          { pcl: pc(target + 2), w: 1.5 },
          { pcl: pc(target - 2), w: 1.5 },
          { pcl: fifth, w: 1.4 },
        ];
        // Stay within a step or two of the target note itself, not just its pitch class.
        const all = [];
        for (const c of cands) for (const n of octaves(c.pcl, hi)) {
          const d = Math.abs(n - target);
          if (d <= 2 || (c.pcl === fifth && (d === 5 || d === 7))) all.push({ note: n, w: c.w * leapWeight(near, n) });
        }
        aim = target;
        return all.length ? weighted(all) : downbeat();
      };
      const inner = () => {
        const cands = [];
        for (let s = 0; s < 12; s++) {
          const pcl = chordPc(s);
          const w = Q.tones.includes(s) ? 2 : Q.scale.includes(s) ? 1.4 : 0.35 * busy;
          if (w > 0) cands.push({ pcl, w });
        }
        return pick(cands, hi);
      };

      if (two) {
        // Half notes: root, then the fifth or an approach to the next chord.
        push(ch.beat, downbeat(), 1.85, ch.beat === 0 ? 6 : 0);
        if (ch.beats === 4) {
          if (rng() < 0.25 + busy * 0.4) {
            push(ch.beat + 2, inner(), 0.9);
            push(ch.beat + 3, approach(), 0.9);
          } else {
            push(ch.beat + 2, rng() < 0.6 ? pick([{ pcl: chordPc(7), w: 1 }], hi) : approach(), 1.85);
          }
        }
        return;
      }

      for (let b = 0; b < ch.beats; b++) {
        const lastBeat = b === ch.beats - 1;
        const note = b === 0 ? downbeat() : lastBeat ? approach() : inner();
        const length = rng() < 0.1 ? 0.5 : 0.92; // mostly legato, the odd short one
        push(ch.beat + b, note, length, b === 0 && ch.beat === 0 ? 6 : 0);
      }
    });

    // Skip notes: a ghosted triplet just before a beat, the way a player rakes into it.
    if (!two) {
      for (let i = 1; i < notes.length; i++) {
        if (rng() < busy * 0.18) {
          const prev = notes[i - 1];
          const target = notes[i].note;
          prev.length = Math.min(prev.length, 0.6);
          notes.push({
            beat: notes[i].beat - 1 / 3,
            note: rng() < 0.5 ? prev.note : target + (rng() < 0.5 ? 1 : -1),
            length: 0.28,
            velocity: 52 + Math.round(rng() * 12),
            offsetMs: 0,
            ghost: true,
          });
        }
      }
      notes.sort((a, b) => a.beat - b.beat);
    }
    return notes;
  }

  return {
    chorus,
    get options() { return { ...opts }; },
    /** Change key, form, feel or busy; the line carries on from its last note. */
    set(changes) { Object.assign(opts, changes); },
    /** Carry on from this note (after a replan cut the old plan short). */
    continueFrom(note) { if (note !== null && note !== undefined) { last = note; aim = null; } },
  };
}

/**
 * Estimates the playhead between LUNA's location pushes. `push` with each pushed tick; `tick`
 * answers the estimate for any wall-clock time. Small differences between estimate and push
 * are eased in, so push jitter does not wobble the groove; a big one (a seek) is taken at once.
 *
 * timeline: an object with `seconds(tick)` and `tickAtSeconds(s)` (session.musical.timeline).
 */
function createClock(timeline) {
  let anchorSec = null;
  let anchorMs = 0;
  let running = false;
  const SNAP_SECONDS = 0.12;

  return {
    push(tick, nowMs, playing = true) {
      const reported = timeline.seconds(tick);
      if (!playing) {
        running = false;
        anchorSec = reported;
        anchorMs = nowMs;
        return;
      }
      if (!running || anchorSec === null) {
        running = true;
        anchorSec = reported;
        anchorMs = nowMs;
        return;
      }
      const predicted = anchorSec + (nowMs - anchorMs) / 1000;
      const diff = reported - predicted;
      anchorSec = Math.abs(diff) > SNAP_SECONDS ? reported : predicted + diff * 0.25;
      anchorMs = nowMs;
    },
    tick(nowMs) {
      if (anchorSec === null) return null;
      const s = running ? anchorSec + (nowMs - anchorMs) / 1000 : anchorSec;
      return timeline.tickAtSeconds(s);
    },
    get running() { return running; },
  };
}

/**
 * Plays a bassist live. Call `update(tick)` often (every few ms) with the playhead estimate;
 * it fires each note-on and note-off whose time has come through `send(note, velocity, on)`.
 *
 * options: bassist, send, timeline (tempoAt(tick)), bar1Tick (tick of bar 1),
 *          leadMs (fire early by this much to make up for transport latency).
 */
function createPerformer({ bassist, send, timeline, bar1Tick = 0, leadMs = 0 }) {
  const TPB = Luna.TICKS_PER_BEAT;
  const chorusBeats = () => FORMS[bassist.options.form].bars.length * BEATS_PER_BAR;
  let queue = []; // { tick, on, note, velocity, chorus, beat }
  let planned = -1; // highest chorus index already planned
  let cursor = null; // playhead at the last update
  let held = null; // note currently sounding
  let lead = leadMs;
  let lastPlayed = null; // most recent note-on, for display

  const msToTicks = (ms, tick) => (ms / 1000) * (timeline.tempoAt(tick) / 60) * TPB;
  const beatTick = (chorus, beat) => bar1Tick + (chorus * chorusBeats() + beat) * TPB;

  function plan(chorus, fromBeat = 0) {
    for (const n of bassist.chorus(chorus)) {
      if (n.beat < fromBeat) continue;
      const on = beatTick(chorus, n.beat);
      const t = on + msToTicks(n.offsetMs, on);
      queue.push({ tick: t, on: true, note: n.note, velocity: n.velocity, chorus, beat: n.beat });
      queue.push({ tick: t + n.length * TPB, on: false, note: n.note, chorus, beat: n.beat });
    }
    queue.sort((a, b) => a.tick - b.tick || (a.on ? 1 : -1));
    planned = Math.max(planned, chorus);
  }

  function silence() {
    if (held !== null) send(held, 0, false);
    held = null;
  }

  function position(tick) {
    const beats = (tick - bar1Tick) / TPB;
    if (beats < 0) return null;
    const chorus = Math.floor(beats / chorusBeats());
    const beatInChorus = beats - chorus * chorusBeats();
    return { chorus, beat: beatInChorus, bar: Math.floor(beatInChorus / BEATS_PER_BAR) };
  }

  function restart(tick) {
    silence();
    queue = [];
    planned = -1;
    const pos = position(tick);
    // Catch the note on (or just after) the beat we start on: a push lands a few ms late.
    if (pos) plan(pos.chorus, pos.beat - 0.12);
  }

  return {
    update(tick) {
      if (tick === null || tick === undefined) return;
      if (cursor === null || tick < cursor - TPB / 4 || tick > cursor + 2 * TPB) restart(tick);
      else if (tick < cursor) return; // a small backward correction from the clock: wait
      cursor = tick;

      const pos = position(tick);
      if (!pos) return;
      // Plan the next chorus two bars before it starts.
      if (planned < pos.chorus) plan(pos.chorus, pos.beat - 0.12);
      if (planned === pos.chorus && pos.beat > chorusBeats() - 2 * BEATS_PER_BAR) plan(pos.chorus + 1);

      const horizon = tick + msToTicks(lead, tick);
      while (queue.length && queue[0].tick <= horizon) {
        const ev = queue.shift();
        if (ev.on) {
          if (held !== null) send(held, 0, false);
          send(ev.note, ev.velocity, true);
          held = ev.note;
          lastPlayed = ev;
        } else if (held === ev.note) {
          send(ev.note, 0, false);
          held = null;
        }
      }
    },
    /** Transport stopped: release the sounding note and forget the plan. */
    stop() {
      silence();
      queue = [];
      planned = -1;
      cursor = null;
    },
    /** Settings changed: keep what is already sounding and replan from the next bar. */
    replan(tick) {
      const pos = tick === null ? null : position(tick);
      if (!pos) { queue = []; planned = -1; return; }
      const nextBar = (pos.bar + 1) * BEATS_PER_BAR;
      const cut = beatTick(pos.chorus, nextBar);
      queue = queue.filter((e) => e.tick < cut || (!e.on && e.tick < cut + TPB));
      planned = pos.chorus - 1;
      const kept = queue.filter((e) => e.on).pop();
      bassist.continueFrom(kept ? kept.note : held);
      plan(pos.chorus, nextBar);
    },
    setBar1(tick) { bar1Tick = tick; },
    setLead(ms) { lead = ms; },
    position,
    get held() { return held; },
    get lastPlayed() { return lastPlayed; },
    get queued() { return queue.length; },
  };
}

/** Instrument tracks the bass could play on, a track named like "bass" first. */
function bassTracks(session) {
  const tracks = session.visibleTracks.filter((t) => t.trackType.value === 'instrument');
  return tracks.sort((a, b) => (/bass/i.test(b.name.value ?? '') ? 1 : 0) - (/bass/i.test(a.name.value ?? '') ? 1 : 0));
}

/** The track's instrument slot (loaded or empty), once `track.effects` has loaded. */
function instrumentSlot(track) {
  return track.effects.items.find((e) => e.id === 'instrument');
}

/** True when the track has an instrument that loaded, so the notes Walker sends make sound. */
function hasInstrument(track) {
  const slot = instrumentSlot(track);
  return Boolean(slot?.pluginId.value) && !slot.pluginError?.value;
}

// Apple's General MIDI synth, which every Mac has; comp-machine plays its bass the same way.
// It runs only on a stereo track, and picks its sound by MIDI program change.
const GM_NAME = 'DLSMusicDevice';
const GM_BASSES = [
  [32, 'Acoustic Bass'], [33, 'Electric Bass (finger)'], [34, 'Electric Bass (pick)'],
  [35, 'Fretless Bass'], [36, 'Slap Bass'], [38, 'Synth Bass'],
];

/** True when the track plays Apple's General MIDI synth, which needs a program change. */
function isGeneralMidi(track) {
  return /aumu_dls/.test(instrumentSlot(track)?.pluginId.value ?? '');
}

// Fallbacks when the GM synth is missing: instruments with bass patches, best first.
const BASS_INSTRUMENTS = ['uaudio_minimoog', 'uaudio_polymax', 'uaudio_opal', 'uaudio_anthem'];
const BASS_PRESET = /upright|acoustic|jazz|finger|round|warm|sub|deep/i;

/**
 * Put a bass sound on the track: Apple's General MIDI synth when it loads, else the first
 * other instrument this machine is licensed for with a bass preset in it. Answers
 * `{ plugin, preset, generalMidi }`, or null when no instrument would load.
 */
async function loadBassInstrument(luna, session, track) {
  await luna.plugins.load();
  await track.effects.load?.();
  const tryInsert = async (pluginId) => {
    try {
      await track.insert(pluginId, 'instrument');
      return true;
    } catch {
      // A failed load leaves its error on the slot, and the next load would report it again.
      await instrumentSlot(track)?.clear().catch(() => {});
      return false;
    }
  };

  const rows = await luna.plugins.query({ insertType: 'instrument', sessionUid: session.uid, search: GM_NAME }).catch(() => []);
  const gm = rows.find((r) => r.name === GM_NAME);
  if (gm && (await tryInsert(gm.pluginId))) return { plugin: 'Apple General MIDI', preset: null, generalMidi: true };

  const rank = (p) => {
    const i = BASS_INSTRUMENTS.indexOf(p.pluginId.value ?? p.id);
    return (p.authorized?.value === true ? 0 : 10) + (i === -1 ? BASS_INSTRUMENTS.length : i);
  };
  const candidates = luna.plugins.items
    .filter((p) => p.manifest?.value?.effect_type === 'instrument' && p.authorized?.value !== false && p.name?.value !== GM_NAME)
    .sort((a, b) => rank(a) - rank(b));
  for (const plugin of candidates) {
    if (!(await tryInsert(plugin.id))) continue;
    let preset = null;
    try {
      const sel = luna.presets.selection(plugin.id);
      await sel.ready();
      await sel.search.set('bass');
      await sel.settled();
      const items = sel.presets.items;
      const pick = items.find((p) => BASS_PRESET.test(p.name?.value ?? p.name)) ?? items[0];
      if (pick) {
        await instrumentSlot(track).loadPreset(pick.uid?.value ?? pick.uid);
        preset = pick.name?.value ?? pick.name;
      }
      sel.dispose();
    } catch {
      // No presets or no preset service: the instrument's default patch will do.
    }
    return { plugin: plugin.name?.value ?? plugin.id, preset, generalMidi: false };
  }
  return null;
}

const AddOnLogic = {
  NOTE_NAMES, QUALITIES, FORMS, FEELS, BEATS_PER_BAR, LOWEST, HIGHEST,
  makeRng, chordsOf, noteName, createBassist, createClock, createPerformer, bassTracks,
  GM_BASSES, instrumentSlot, hasInstrument, isGeneralMidi, loadBassInstrument,
};

globalThis.AddOnLogic = AddOnLogic;
