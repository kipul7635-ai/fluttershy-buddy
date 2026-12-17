// Live screen sharing (WebRTC sender side).
//
// Flow, per watch session (every message carries the same random `sid`, so
// leftovers from an older attempt are ignored — this is also what will let
// one console juggle several friends later):
//
//   owner console            relay             this file (friend's PC)
//   watch-start {sid} ─────────────────────▶  capture screen, create offer
//   ◀──────────────────────────── rtc offer ──
//   rtc answer ────────────────────────────▶
//   ◀──────────── rtc ice / ──────▶ rtc ice (both directions, trickled)
//   ◀──────────────── watch-status {live:true} once actually connected
//
// The friend always makes the offer, so there's never an offer collision.
(() => {
  const bridge = window.buddyBridge;
  const badge = document.getElementById('share-badge');

  // Presets the owner can pick from the console. Screen is captured at up
  // to 30fps and then downscaled/throttled per preset by the sender.
  const QUALITY = {
    low:    { maxHeight: 480,  fps: 8,  bitrate: 400_000 },
    medium: { maxHeight: 720,  fps: 15, bitrate: 1_500_000 },
    high:   { maxHeight: 1080, fps: 30, bitrate: 4_000_000 },
  };

  let pc = null;
  let stream = null;
  let sid = null;
  let quality = 'medium';
  let pendingIce = [];
  let remoteSet = false;
  let paused = false;

  function updateBadge() {
    if (paused) {
      badge.textContent = '⏸ screen sharing paused (F9)';
      badge.className = 'paused';
    } else if (stream) {
      badge.textContent = '● live: your screen is being watched';
      badge.className = 'live';
    } else {
      badge.textContent = '';
      badge.className = '';
    }
  }

  function stop(reason, report = true) {
    const oldSid = sid;
    sid = null;
    if (pc) {
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      try { pc.close(); } catch (e) {}
      pc = null;
    }
    if (stream) {
      stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
      stream = null;
    }
    pendingIce = [];
    remoteSet = false;
    updateBadge();
    if (report) bridge.reportLive({ sid: oldSid, live: false, reason });
  }

  async function applyQuality() {
    if (!pc || !stream) return;
    const sender = pc.getSenders()[0];
    const track = stream.getVideoTracks()[0];
    if (!sender || !track) return;
    const q = QUALITY[quality];
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      const sourceHeight = track.getSettings().height || q.maxHeight;
      params.encodings[0].maxBitrate = q.bitrate;
      params.encodings[0].maxFramerate = q.fps;
      params.encodings[0].scaleResolutionDownBy = Math.max(1, sourceHeight / q.maxHeight);
      await sender.setParameters(params);
    } catch (e) {
      console.warn('[stream] could not apply quality yet:', e.message);
    }
  }

  async function start(msg) {
    stop('restart', false);
    const mySid = msg.sid;
    if (!mySid) return;
    sid = mySid;
    quality = QUALITY[msg.quality] ? msg.quality : 'medium';

    let captured;
    try {
      // main.js answers this automatically with the primary display.
      captured = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { max: 30 } },
        audio: false,
      });
    } catch (e) {
      console.warn('[stream] screen capture failed:', e.message);
      if (sid === mySid) stop('capture-failed');
      return;
    }
    if (sid !== mySid) { captured.getTracks().forEach((t) => t.stop()); return; } // superseded while waiting

    stream = captured;
    const track = stream.getVideoTracks()[0];
    track.contentHint = 'motion';
    track.onended = () => { if (sid === mySid) stop('capture-ended'); };

    pc = new RTCPeerConnection({ iceServers: msg.iceServers || [] });
    pc.onicecandidate = (e) => {
      if (e.candidate) {
        bridge.sendSignal({ type: 'rtc', sid: mySid, kind: 'ice', candidate: e.candidate.toJSON() });
      }
    };
    pc.onconnectionstatechange = () => {
      if (!pc || sid !== mySid) return;
      const state = pc.connectionState;
      if (state === 'connected') {
        bridge.reportLive({ sid: mySid, live: true });
      } else if (state === 'failed' || state === 'closed') {
        stop('connection-' + state);
      } else if (state === 'disconnected') {
        // Often recovers by itself (Wi-Fi blip); only give up if it doesn't.
        setTimeout(() => {
          if (pc && sid === mySid && pc.connectionState === 'disconnected') stop('connection-lost');
        }, 5000);
      }
    };

    pc.addTrack(track, stream);
    updateBadge();
    await applyQuality();

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    bridge.sendSignal({ type: 'rtc', sid: mySid, kind: 'offer', sdp: pc.localDescription.sdp });
  }

  async function onRtc(msg) {
    if (!pc || msg.sid !== sid) return;
    if (msg.kind === 'answer') {
      await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
      remoteSet = true;
      for (const c of pendingIce) await pc.addIceCandidate(c).catch(() => {});
      pendingIce = [];
      await applyQuality(); // encodings are fully known after negotiation
    } else if (msg.kind === 'ice' && msg.candidate) {
      if (remoteSet) await pc.addIceCandidate(msg.candidate).catch(() => {});
      else pendingIce.push(msg.candidate);
    }
  }

  bridge.onSignal(async (msg) => {
    try {
      switch (msg.type) {
        case 'watch-start':
          await start(msg);
          break;
        case 'watch-stop':
          if (!msg.sid || msg.sid === sid) stop('stopped');
          break;
        case 'watch-quality':
          if (msg.sid === sid && QUALITY[msg.quality]) {
            quality = msg.quality;
            await applyQuality();
          }
          break;
        case 'rtc':
          await onRtc(msg);
          break;
        case 'share-paused':
          paused = !!msg.paused;
          updateBadge();
          break;
      }
    } catch (e) {
      console.error('[stream] error handling', msg && msg.type, e);
      stop('error');
    }
  });
})();
