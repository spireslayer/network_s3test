// VA-11 Hall-A SOTA Native Audio Engine (Direct HF Bucket sfx.bin + streaming AAC-LC M4A)
import { hfFetch } from "../lib/hf-transport.js";

const INSTANCE_ID_BASE = 100000;
const MAX_MUSIC_POOL = 3;
const SFX_PCM_BUDGET = 6 * 1024 * 1024;

export function createAudioEngine(audioManifest, stats, hfBase) {
  const sounds = audioManifest.sounds;
  const soundDefaultGain = sounds.map(s => s.vol ?? 1.0);
  const hfUrl = rel => new URL(rel, hfBase).href;

  let ctx = null;
  let masterGainNode = null;
  let masterGain = 1.0;

  let sfxBytes = null;
  let sfxPromise = null;
  const sfxCache = new Map();
  const sfxDecoding = new Map();
  let sfxPcmBytes = 0;

  const musicPool = [];
  const activeInstances = new Map();
  let nextInstanceId = INSTANCE_ID_BASE;

  const metrics = {
    sfxPlays: 0,
    musicPlays: 0,
    sfxPcmBytes: 0,
    activeMusic: 0,
    activeSfx: 0,
  };

  function ensureContext() {
    if (ctx) return ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    masterGainNode = ctx.createGain();
    masterGainNode.gain.value = masterGain;
    masterGainNode.connect(ctx.destination);

    for (let i = 0; i < MAX_MUSIC_POOL; i++) {
      const el = document.createElement("audio");
      el.crossOrigin = "anonymous";
      el.preload = "metadata";
      el.playsInline = true;
      const gain = ctx.createGain();
      gain.gain.value = 1.0;
      let srcNode = null;
      try {
        srcNode = ctx.createMediaElementSource(el);
        srcNode.connect(gain);
        gain.connect(masterGainNode);
      } catch {
        srcNode = null;
      }
      musicPool.push({ el, gain, srcNode, owner: null, unlocked: false });
    }
    return ctx;
  }

  function warmSfxPack() {
    if (sfxBytes || sfxPromise) return sfxPromise;
    sfxPromise = (async () => {
      const url = hfUrl("sfx.bin");
      const cache = typeof caches !== "undefined" ? await caches.open("va11-sota-r4-hf").catch(() => null) : null;
      let resp = cache ? await cache.match(url).catch(() => null) : null;
      if (!resp) {
        resp = await hfFetch(url);
        if (!resp.ok) throw new Error(`sfx.bin: HTTP ${resp.status}`);
        if (cache) cache.put(url, resp.clone()).catch(() => {});
      }
      sfxBytes = new Uint8Array(await resp.arrayBuffer());
      return sfxBytes;
    })().catch(err => {
      console.warn("[SOTA Audio] sfx.bin load failed:", err);
      sfxPromise = null;
      return null;
    });
    return sfxPromise;
  }

  const warmedMusic = new Set();
  function warmMusicHeaders(soundIds) {
    for (const sid of soundIds) {
      if (warmedMusic.has(sid)) continue;
      const s = sounds[sid];
      if (!s || s.kind !== "music") continue;
      warmedMusic.add(sid);
      hfFetch(hfUrl(s.file), { headers: { Range: "bytes=0-65535" } }).then(r => r.body?.cancel?.()).catch(() => {});
    }
  }

  function rememberSfxBuffer(soundIndex, buffer) {
    const pcmBytes = buffer.length * buffer.numberOfChannels * 4;
    const prev = sfxCache.get(soundIndex);
    if (prev) { sfxCache.delete(soundIndex); sfxPcmBytes -= prev.pcmBytes; }
    sfxCache.set(soundIndex, { buffer, pcmBytes });
    sfxPcmBytes += pcmBytes;
    while (sfxPcmBytes > SFX_PCM_BUDGET && sfxCache.size > 4) {
      const oldest = sfxCache.keys().next().value;
      sfxPcmBytes -= sfxCache.get(oldest).pcmBytes;
      sfxCache.delete(oldest);
    }
    metrics.sfxPcmBytes = sfxPcmBytes;
  }

  async function decodeSfx(soundIndex) {
    const cached = sfxCache.get(soundIndex);
    if (cached) {
      sfxCache.delete(soundIndex); sfxCache.set(soundIndex, cached);
      return cached.buffer;
    }
    if (sfxDecoding.has(soundIndex)) return sfxDecoding.get(soundIndex);
    const s = sounds[soundIndex];
    if (!s || s.kind !== "sfx") return null;

    const p = (async () => {
      const ac = ensureContext();
      if (!ac) return null;
      const bytes = sfxBytes || (await warmSfxPack());
      if (!bytes) return null;
      const copy = bytes.slice(s.offset, s.offset + s.size).buffer;
      const buffer = await ac.decodeAudioData(copy);
      rememberSfxBuffer(soundIndex, buffer);
      return buffer;
    })().catch(err => {
      console.warn(`[SOTA Audio] SFX decode ${soundIndex} failed:`, err);
      return null;
    }).finally(() => sfxDecoding.delete(soundIndex));
    sfxDecoding.set(soundIndex, p);
    return p;
  }

  function applyGain(gainNode, el, hasWebAudioNode, target, timeMs) {
    const clamped = Math.max(0, Math.min(2, target));
    if (hasWebAudioNode && gainNode && ctx) {
      const now = ctx.currentTime;
      gainNode.gain.cancelScheduledValues(now);
      if (timeMs > 0) {
        gainNode.gain.setValueAtTime(gainNode.gain.value, now);
        gainNode.gain.linearRampToValueAtTime(clamped, now + timeMs / 1000);
      } else {
        gainNode.gain.setValueAtTime(clamped, now);
      }
    } else if (el) {
      try { el.volume = Math.min(1, clamped * masterGain); } catch {}
    }
  }

  function releaseMusicSlot(inst) {
    if (!inst.poolSlot) return;
    const slot = inst.poolSlot;
    inst.poolSlot = null;
    if (slot.owner === inst) {
      slot.owner = null;
      slot.el.onended = null;
      slot.el.onerror = null;
      slot.el.pause();
      slot.el.removeAttribute("src");
      try { slot.el.load(); } catch {}
    }
  }

  function releaseInstance(inst) {
    if (inst.stopped) return;
    inst.stopped = true;
    inst.playing = false;
    inst.paused = false;
    activeInstances.delete(inst.id);
    if (inst.kind === "music") {
      releaseMusicSlot(inst);
      metrics.activeMusic = Math.max(0, metrics.activeMusic - 1);
    } else {
      if (inst.sourceNode) {
        inst.sourceNode.onended = null;
        try { inst.sourceNode.stop(); } catch {}
        try { inst.sourceNode.disconnect(); } catch {}
        inst.sourceNode = null;
      }
      if (inst.gainNode) {
        try { inst.gainNode.disconnect(); } catch {}
        inst.gainNode = null;
      }
      metrics.activeSfx = Math.max(0, metrics.activeSfx - 1);
    }
  }

  function acquireMusicSlot(priority) {
    for (const slot of musicPool) if (!slot.owner) return slot;
    let victim = musicPool[0];
    for (const slot of musicPool) {
      if (slot.owner && (!victim.owner || slot.owner.priority < victim.owner.priority || slot.owner.gain < victim.owner.gain)) {
        victim = slot;
      }
    }
    if (victim.owner) releaseInstance(victim.owner);
    return victim;
  }

  function startSfxSource(inst, buffer, offsetSec = 0) {
    if (inst.stopped || inst.paused || !ctx) return;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = inst.loop;
    src.playbackRate.value = inst.pitch;
    const gain = ctx.createGain();
    gain.gain.value = inst.gain;
    src.connect(gain);
    gain.connect(masterGainNode);
    inst.sourceNode = src;
    inst.gainNode = gain;
    inst.buffer = buffer;
    inst.startedAt = ctx.currentTime - offsetSec;
    src.onended = () => { if (inst.sourceNode === src && !inst.paused) releaseInstance(inst); };
    try { src.start(0, offsetSec % Math.max(0.001, buffer.duration)); }
    catch { releaseInstance(inst); }
  }

  function targetInstances(idOrIndex) {
    if (idOrIndex >= INSTANCE_ID_BASE) {
      const inst = activeInstances.get(idOrIndex);
      return inst ? [inst] : [];
    }
    const list = [];
    for (const inst of activeInstances.values()) {
      if (inst.soundIndex === idOrIndex) list.push(inst);
    }
    return list;
  }

  function unlock() {
    const ac = ensureContext();
    if (!ac) return;
    if (ac.state === "suspended") ac.resume().catch(() => {});
    for (const inst of activeInstances.values()) {
      if (inst.kind === "music" && inst.pendingPlay && !inst.paused && !inst.stopped && inst.poolSlot) {
        inst.pendingPlay = false;
        inst.poolSlot.el.play().catch(() => { inst.pendingPlay = true; });
      }
    }
  }

  return {
    metrics,
    unlock,
    warmSfxPack,
    warmMusicHeaders,
    init() {},
    play(soundIndex, priority, loop) {
      const s = sounds[soundIndex];
      if (!s) return -1;
      const ac = ensureContext();
      const id = nextInstanceId++;
      const gainVal = soundDefaultGain[soundIndex] ?? 1.0;

      if (s.kind === "music") {
        metrics.musicPlays++;
        const slot = acquireMusicSlot(priority);
        const inst = {
          id, soundIndex, kind: "music", priority, loop: Boolean(loop),
          gain: gainVal, pitch: 1.0, playing: true, paused: false, stopped: false,
          pendingPlay: false, poolSlot: slot,
        };
        slot.owner = inst;
        activeInstances.set(id, inst);
        metrics.activeMusic++;

        const el = slot.el;
        el.loop = inst.loop;
        el.playbackRate = 1.0;
        applyGain(slot.gain, el, Boolean(slot.srcNode), gainVal, 0);
        el.onended = () => { if (slot.owner === inst && !inst.loop) releaseInstance(inst); };
        el.onerror = () => { if (slot.owner === inst) releaseInstance(inst); };
        el.src = hfUrl(s.file);
        const playPromise = el.play();
        if (playPromise?.catch) {
          playPromise.catch(() => {
            if (slot.owner === inst && !inst.stopped && !inst.paused) inst.pendingPlay = true;
          });
        }
        return id;
      } else {
        metrics.sfxPlays++;
        const inst = {
          id, soundIndex, kind: "sfx", priority, loop: Boolean(loop),
          gain: gainVal, pitch: 1.0, playing: true, paused: false, stopped: false,
          pauseOffset: 0, startedAt: 0, sourceNode: null, gainNode: null, buffer: null,
        };
        activeInstances.set(id, inst);
        metrics.activeSfx++;
        const cached = sfxCache.get(soundIndex);
        if (cached && ac) {
          startSfxSource(inst, cached.buffer, 0);
        } else {
          decodeSfx(soundIndex).then(buf => {
            if (!buf || inst.stopped) { if (!inst.stopped) releaseInstance(inst); return; }
            if (!inst.paused) startSfxSource(inst, buf, inst.pauseOffset);
            else inst.buffer = buf;
          });
        }
        return id;
      }
    },
    stop(idOrIndex) { for (const inst of targetInstances(idOrIndex)) releaseInstance(inst); },
    stopAll() { for (const inst of [...activeInstances.values()]) releaseInstance(inst); },
    isPlaying(idOrIndex) {
      for (const inst of targetInstances(idOrIndex)) if (inst.playing && !inst.paused && !inst.stopped) return true;
      return false;
    },
    isPaused(idOrIndex) {
      for (const inst of targetInstances(idOrIndex)) if (inst.paused && !inst.stopped) return true;
      return false;
    },
    pause(idOrIndex) {
      for (const inst of targetInstances(idOrIndex)) {
        if (inst.stopped || inst.paused) continue;
        inst.paused = true; inst.playing = false;
        if (inst.kind === "music" && inst.poolSlot) {
          inst.poolSlot.el.pause();
        } else if (inst.sourceNode && ctx) {
          inst.pauseOffset = Math.max(0, ctx.currentTime - inst.startedAt);
          inst.sourceNode.onended = null;
          try { inst.sourceNode.stop(); } catch {}
          inst.sourceNode = null;
        }
      }
    },
    resume(idOrIndex) {
      for (const inst of targetInstances(idOrIndex)) {
        if (inst.stopped || !inst.paused) continue;
        inst.paused = false; inst.playing = true;
        if (inst.kind === "music" && inst.poolSlot) {
          inst.poolSlot.el.play().catch(() => { inst.pendingPlay = true; });
        } else if (inst.buffer) {
          startSfxSource(inst, inst.buffer, inst.pauseOffset);
        }
      }
    },
    pauseAll() { for (const inst of activeInstances.values()) this.pause(inst.id); },
    resumeAll() { for (const inst of activeInstances.values()) this.resume(inst.id); },
    setGain(idOrIndex, gain, timeMs) {
      if (idOrIndex >= 0 && idOrIndex < soundDefaultGain.length) soundDefaultGain[idOrIndex] = gain;
      for (const inst of targetInstances(idOrIndex)) {
        inst.gain = gain;
        if (inst.kind === "music" && inst.poolSlot) applyGain(inst.poolSlot.gain, inst.poolSlot.el, Boolean(inst.poolSlot.srcNode), gain, timeMs);
        else if (inst.gainNode) applyGain(inst.gainNode, null, true, gain, timeMs);
      }
    },
    getGain(idOrIndex) {
      if (idOrIndex >= INSTANCE_ID_BASE) return activeInstances.get(idOrIndex)?.gain ?? 1.0;
      return soundDefaultGain[idOrIndex] ?? 1.0;
    },
    setPitch(idOrIndex, pitch) {
      const p = Math.max(0.25, Math.min(4.0, pitch));
      for (const inst of targetInstances(idOrIndex)) {
        inst.pitch = p;
        if (inst.kind === "music" && inst.poolSlot) { try { inst.poolSlot.el.playbackRate = p; } catch {} }
        else if (inst.sourceNode) inst.sourceNode.playbackRate.value = p;
      }
    },
    getPitch(idOrIndex) { return targetInstances(idOrIndex)[0]?.pitch ?? 1.0; },
    getPosition(idOrIndex) {
      const inst = targetInstances(idOrIndex)[0];
      if (!inst) return 0;
      if (inst.kind === "music" && inst.poolSlot) return inst.poolSlot.el.currentTime || 0;
      if (inst.paused) return inst.pauseOffset;
      return ctx ? Math.max(0, ctx.currentTime - inst.startedAt) : 0;
    },
    setPosition(idOrIndex, pos) {
      for (const inst of targetInstances(idOrIndex)) {
        if (inst.kind === "music" && inst.poolSlot) { try { inst.poolSlot.el.currentTime = Math.max(0, pos); } catch {} }
      }
    },
    getLength(idOrIndex) {
      const inst = targetInstances(idOrIndex)[0];
      if (inst?.kind === "music" && inst.poolSlot) {
        const d = inst.poolSlot.el.duration;
        return Number.isFinite(d) ? d : 0;
      }
      if (inst?.buffer) return inst.buffer.duration;
      const cached = sfxCache.get(idOrIndex);
      return cached ? cached.buffer.duration : 0;
    },
    setMasterGain(gain) {
      masterGain = Math.max(0, Math.min(2, gain));
      if (masterGainNode && ctx) masterGainNode.gain.setValueAtTime(masterGain, ctx.currentTime);
    },
  };
}
