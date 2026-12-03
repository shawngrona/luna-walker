// Runs against Luna.MockEngine: no LUNA needed. `npm test`.
import { describe, expect, it } from 'vitest';
import { Luna } from '@uaudio/luna-builder-sdk';

globalThis.Luna = Luna; // logic.js is a classic script that reads the Luna global
await import('../logic.js');
const W = globalThis.AddOnLogic;
const TPB = Luna.TICKS_PER_BEAT;
const pc = (n) => ((n % 12) + 12) % 12;

async function connected() {
  const engine = new Luna.MockEngine();
  engine.addSession('abc', { name: 'Demo', tracks: ['Vocal'] });
  engine.addTrack('abc', 'bass', { name: 'Upright Bass', trackType: 'instrument' });
  engine.addTrack('abc', 'keys', { name: 'Keys', trackType: 'instrument' });
  await engine.settled();
  const luna = await Luna.connect({ port_: engine.port() });
  const session = await luna.session();
  return { engine, luna, session };
}

/** A timeline at a constant tempo, for clock and performer tests that need no engine. */
const steadyTimeline = (bpm) => ({
  seconds: (tick) => (tick / TPB) * (60 / bpm),
  tickAtSeconds: (s) => (s / 60) * bpm * TPB,
  tempoAt: () => bpm,
});

describe('bassist', () => {
  const walk = (seed, opts = {}) =>
    W.createBassist({ rng: W.makeRng(seed), feel: 'walk', ...opts });

  it('walks quarter notes through a whole chorus', () => {
    const notes = walk(1).chorus(0).filter((n) => !n.ghost);
    expect(notes).toHaveLength(48);
    expect(notes.map((n) => n.beat)).toEqual([...Array(48).keys()]);
  });

  it('stays on a four-string bass', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const b = walk(seed, { busy: 1 });
      for (let c = 0; c < 4; c++) {
        for (const n of b.chorus(c)) {
          expect(n.note).toBeGreaterThanOrEqual(W.LOWEST - 1); // a ghost can lean a semitone below
          expect(n.note).toBeLessThanOrEqual(W.HIGHEST + 1);
        }
      }
    }
  });

  it('lands each chord change on a chord tone, mostly the root', () => {
    let roots = 0;
    let total = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const notes = walk(seed).chorus(0).filter((n) => !n.ghost);
      for (const ch of W.chordsOf('jazz', 5)) {
        const n = notes.find((x) => x.beat === ch.beat);
        const tones = W.QUALITIES[ch.quality].tones.map((t) => pc(ch.root + t));
        expect(tones).toContain(pc(n.note));
        total++;
        if (pc(n.note) === ch.root) roots++;
      }
    }
    expect(roots / total).toBeGreaterThan(0.6);
  });

  it('approaches the next chord from a step away or its fifth', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const notes = walk(seed).chorus(0).filter((n) => !n.ghost);
      const chords = W.chordsOf('jazz', 5);
      chords.forEach((ch, i) => {
        const next = chords[i + 1];
        if (!next) return;
        const approach = notes.find((x) => x.beat === next.beat - 1).note;
        const landing = notes.find((x) => x.beat === next.beat).note;
        const d = Math.abs(landing - approach) % 12; // the odd landing drops an octave
        const viaFifth = pc(approach) === pc(next.root + 7);
        // The landing may be a 3rd or 5th instead of the root, so allow a few semitones.
        expect(Math.min(d, 12 - d) <= 5 || viaFifth).toBe(true);
      });
    }
  });

  it('rarely repeats a note on the next beat', () => {
    let repeats = 0;
    let total = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const notes = walk(seed).chorus(0).filter((n) => !n.ghost);
      for (let i = 1; i < notes.length; i++, total++) if (notes[i].note === notes[i - 1].note) repeats++;
    }
    expect(repeats / total).toBeLessThan(0.05);
  });

  it('plays a different line every time', () => {
    const a = walk(1).chorus(0).map((n) => n.note);
    const b = walk(2).chorus(0).map((n) => n.note);
    const same = a.filter((n, i) => n === b[i]).length;
    expect(same / a.length).toBeLessThan(0.5);
  });

  it('replays exactly from the same seed', () => {
    expect(walk(7).chorus(0)).toEqual(walk(7).chorus(0));
  });

  it('starts in two and then walks with the auto feel', () => {
    const b = W.createBassist({ rng: W.makeRng(3), feel: 'auto', busy: 0 });
    const first = b.chorus(0);
    expect(first.length).toBeLessThan(30);
    expect(first.every((n) => n.beat % 1 === 0)).toBe(true);
    expect(b.chorus(1).filter((n) => !n.ghost)).toHaveLength(48);
  });

  it('adds ghosted skip notes when busy', () => {
    const quiet = walk(4, { busy: 0 }).chorus(1).filter((n) => n.ghost);
    const busy = walk(4, { busy: 1 }).chorus(1).filter((n) => n.ghost);
    expect(quiet).toHaveLength(0);
    expect(busy.length).toBeGreaterThan(2);
    expect(busy.every((n) => n.velocity < 70)).toBe(true);
  });

  it('follows the key and form', () => {
    const notes = walk(5, { key: 0, form: 'minor' }).chorus(0);
    expect(pc(notes[0].note)).toBe(0); // C minor blues starts on C (root weight dominates)
    expect(W.chordsOf('minor', 0)[0].name).toBe('Cm7');
    expect(W.chordsOf('jazz', 10).map((c) => c.name).slice(0, 2)).toEqual(['Bb7', 'Eb7']);
  });
});

describe('clock', () => {
  it('runs on from each push at the session tempo', () => {
    const clock = W.createClock(steadyTimeline(120));
    clock.push(0, 1000);
    expect(clock.tick(1500)).toBeCloseTo(TPB, -3); // half a second at 120 BPM is one beat
  });

  it('eases in small corrections and snaps to a seek', () => {
    const clock = W.createClock(steadyTimeline(120));
    clock.push(0, 0);
    clock.push(TPB * 1.04, 500); // 20 ms ahead of the estimate
    const eased = clock.tick(500);
    expect(eased).toBeGreaterThan(TPB);
    expect(eased).toBeLessThan(TPB * 1.04);
    clock.push(TPB * 32, 600); // a jump
    expect(clock.tick(600)).toBeCloseTo(TPB * 32, -3);
  });

  it('holds still while stopped', () => {
    const clock = W.createClock(steadyTimeline(120));
    clock.push(TPB * 4, 0, false);
    expect(clock.tick(5000)).toBeCloseTo(TPB * 4, -3);
  });
});

describe('performer', () => {
  function rig(opts = {}) {
    const sent = [];
    const bassist = W.createBassist({ rng: W.makeRng(11), feel: 'walk', busy: 0, ...opts });
    const performer = W.createPerformer({
      bassist,
      timeline: steadyTimeline(120),
      send: (note, velocity, on) => sent.push({ note, velocity, on }),
    });
    // Advance the playhead in 5 ms steps, as main.js does.
    const run = (fromBeat, toBeat) => {
      for (let b = fromBeat; b <= toBeat; b += 0.01) performer.update(b * TPB);
    };
    return { sent, performer, run, bassist };
  }

  it('plays one note per beat, each released before the next', () => {
    const { sent, run } = rig();
    run(0, 7.95);
    const ons = sent.filter((s) => s.on);
    expect(ons).toHaveLength(8);
    let sounding = null;
    for (const s of sent) {
      if (s.on) { expect(sounding).toBeNull(); sounding = s.note; } else { expect(s.note).toBe(sounding); sounding = null; }
    }
  });

  it('starts on the root of the first chord', () => {
    const { sent, run } = rig({ key: 5 });
    run(0, 0.5);
    expect(pc(sent[0].note)).toBe(5);
  });

  it('keeps going into the next chorus', () => {
    const { sent, run } = rig();
    run(0, 60);
    expect(sent.filter((s) => s.on).length).toBeGreaterThanOrEqual(60);
  });

  it('releases the note and starts over after a seek', () => {
    const { sent, performer, run } = rig();
    run(0, 10.5);
    const before = sent.length;
    performer.update(0); // loop back to bar 1
    expect(sent[before]).toMatchObject({ on: false });
    performer.update(0.02 * TPB);
    expect(sent.slice(before).some((s) => s.on)).toBe(true);
  });

  it('releases the note when the transport stops', () => {
    const { sent, performer, run } = rig();
    run(0, 2.5);
    performer.stop();
    expect(sent.at(-1).on).toBe(false);
    expect(performer.held).toBeNull();
  });

  it('switches key at the next bar', () => {
    const { sent, performer, bassist, run } = rig({ key: 5 });
    run(0, 1.5);
    bassist.set({ key: 0 });
    performer.replan(1.5 * TPB);
    run(1.51, 4.2);
    const ons = sent.filter((s) => s.on);
    // Bar 2 of a C blues is F7 (an F blues would be on Bb7 here).
    const f7 = [5, 9, 0, 3];
    expect(f7).toContain(pc(ons[4].note));
  });

  it('fires early by the lead time', () => {
    const { sent, performer } = rig();
    performer.setLead(50);
    performer.update(0);
    const n = sent.filter((s) => s.on).length;
    performer.update(0.9 * TPB); // 50 ms before beat 2 at 120 BPM is beat 1.9
    expect(sent.filter((s) => s.on).length).toBe(n + 1);
  });
});

describe('in a session', () => {
  it('offers instrument tracks, a bass first', async () => {
    const { session } = await connected();
    expect(W.bassTracks(session).map((t) => t.name.value)).toEqual(['Upright Bass', 'Keys']);
  });

  it('plays live MIDI on the bass track as the playhead moves', async () => {
    const { engine, luna, session } = await connected();
    const track = W.bassTracks(session)[0];
    const midi = new Luna.SendMidi(luna);
    const timeline = session.musical.timeline;
    const performer = W.createPerformer({
      bassist: W.createBassist({ rng: W.makeRng(5), feel: 'walk', key: 5 }),
      timeline,
      bar1Tick: timeline.tickAtBar(1),
      send: (note, velocity, on) => midi.sendMidiNote(session.uid, track.id, note, velocity, on),
    });
    const start = timeline.tickAtBar(1);
    for (let b = 0; b <= 4.5; b += 0.01) performer.update(start + b * TPB);
    await new Promise((r) => setTimeout(r, 20)); // the sends are fire-and-forget
    await engine.settled();
    const ons = engine.midiSent.filter((m) => m.trackUid === track.id && (m.bytes[0] & 0xf0) === 0x90 && m.bytes[2] > 0);
    expect(ons.length).toBeGreaterThanOrEqual(5);
    expect(pc(ons[0].bytes[1])).toBe(5);
  });

  async function withInstrumentSlot() {
    const ctx = await connected();
    // LUNA gives an instrument track an `instrument` slot; the mock does not, so add one.
    const slot = '/sessions/abc/tracks/bass/effects/instrument';
    ctx.engine.addNode(slot, {
      properties: { uid: 'bass_instrument', insert_type: 'instrument', plugin_id: null, plugin_name: null, external_sdk_instance_id: null, enabled: true, preset_name: null, preset_uid: null, plugin_error: null, plugin_license_error: null },
      readOnly: ['uid', 'insert_type', 'plugin_id', 'plugin_name'],
    });
    ctx.engine.addNode(`${slot}/controls`);
    ctx.engine.addPlugin('uaudio_polymax', { name: 'PolyMAX Synth', effectType: 'instrument', categories: ['Instrument'] });
    ctx.engine.addPlugin('uaudio_1176', { name: '1176', effectType: 'effect', categories: ['Compressor'] });
    ctx.engine.addPreset('uaudio_polymax', 'Bright Lead');
    ctx.engine.addPreset('uaudio_polymax', 'Dusty Sub Bass');
    await ctx.engine.settled();
    const track = W.bassTracks(ctx.session)[0];
    await track.effects.load();
    return { ...ctx, track };
  }

  it("prefers the Mac's General MIDI bass", async () => {
    const { engine, luna, session, track } = await withInstrumentSlot();
    engine.addPlugin('com.appl.au.aumu_dls', { name: 'DLSMusicDevice', effectType: 'instrument', categories: ['Instrument'] });
    await engine.settled();
    expect(W.hasInstrument(track)).toBe(false);
    const result = await W.loadBassInstrument(luna, session, track);
    await engine.settled();
    expect(result).toEqual({ plugin: 'Apple General MIDI', preset: null, generalMidi: true });
    expect(W.hasInstrument(track)).toBe(true);
    expect(W.isGeneralMidi(track)).toBe(true);
  });

  it('falls back to another instrument with a bass preset', async () => {
    const { engine, luna, session, track } = await withInstrumentSlot();
    const result = await W.loadBassInstrument(luna, session, track);
    await engine.settled();
    expect(result).toEqual({ plugin: 'PolyMAX Synth', preset: 'Dusty Sub Bass', generalMidi: false });
    expect(W.isGeneralMidi(track)).toBe(false);
  });
});
