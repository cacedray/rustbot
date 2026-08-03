import { useCallback, useEffect, useRef, useState } from 'react';
import AppHeader from '../components/AppHeader';
import AppFooter from '../components/AppFooter';
import { useBots } from '../context/BotsContext';
import { useAuth } from '../context/AuthContext';
import { initWebSocket } from '../backendConnection/websocket';
import {
  subscribeCamera,
  unsubscribeCamera,
  sendCameraInput,
  fetchCameraFrame,
  getCameraStatus,
  type CameraStatus,
} from '../services/cameraService';

// PROOF OF CONCEPT, on its own route on purpose (2026-08-03).
//
// The question this page exists to answer is "are Rust+ cameras worth a product
// surface", and the honest answer needs numbers: what resolution the SERVER renders
// at, whether the thing we subscribed to can actually be flown, and how many frames
// a second come back. All three are on screen here. Nothing about the dashboard is
// rearranged until that answer is yes.
//
// Rust+ cameras are not video: the server sends a raycast buffer and the node-bot
// reconstructs a PNG. Picture quality belongs to the game server's camerarenderer.*
// convars (320x180 / 3000 samples / 20Hz on staging build 24539218), so there is
// deliberately no quality control on this page — there is nothing here to turn up.

// Poll cadence for frames. Matches the node-bot's input rate limit; the server only
// renders at 20Hz anyway, so asking faster mostly re-fetches the same picture.
const FRAME_POLL_MS = 100;
const STATUS_POLL_MS = 2000;

// Held keys -> Rust+ button names (rustplus/cameraInput.js BUTTONS).
const KEY_BUTTONS: Record<string, string> = {
  w: 'FORWARD',
  s: 'BACKWARD',
  a: 'LEFT',
  d: 'RIGHT',
  ' ': 'JUMP',
  shift: 'SPRINT',
  control: 'DUCK',
  e: 'USE',
  r: 'RELOAD',
};

const panel: React.CSSProperties = {
  background: 'var(--bg-panel)',
  border: '1px solid var(--border)',
  borderRadius: 6,
  padding: 14,
};

const CamTest = () => {
  const { bots, applyBotList, systemStatus } = useBots();
  const { token } = useAuth();

  const [botId, setBotId] = useState('');
  const [cameraId, setCameraId] = useState('');
  const [status, setStatus] = useState<CameraStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [fps, setFps] = useState(0);
  const [busy, setBusy] = useState(false);

  // Refs, not state: these are read inside intervals and must never restart them.
  const heldKeys = useRef<Set<string>>(new Set());
  const pendingDelta = useRef({ x: 0, y: 0 });
  const frameUrlRef = useRef<string | null>(null);
  const dragging = useRef(false);
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  const fpsWindow = useRef<number[]>([]);

  useEffect(() => {
    initWebSocket(applyBotList, token);
  }, []);

  const runningBots = bots.filter((bot) => bot.running);
  const subscribed = !!status?.subscribed;

  // Blob URLs are owned by us (see cameraService.fetchCameraFrame): every replace
  // must revoke the one it replaces or a 10fps poll leaks a PNG every 100ms.
  const swapFrame = useCallback((next: string | null) => {
    if (frameUrlRef.current) URL.revokeObjectURL(frameUrlRef.current);
    frameUrlRef.current = next;
    setFrameUrl(next);
  }, []);

  const stop = useCallback(async () => {
    if (botId) await unsubscribeCamera(botId, token);
    swapFrame(null);
    setStatus(null);
    setFps(0);
    fpsWindow.current = [];
    heldKeys.current.clear();
    pendingDelta.current = { x: 0, y: 0 };
  }, [botId, token, swapFrame]);

  // Leaving the page must drop the subscription: while one is live the game server
  // streams rays at 20Hz and the library re-subscribes every 10s. The node-bot's
  // idle sweep would catch it eventually, but not before ~20s of wasted traffic.
  useEffect(() => {
    return () => {
      if (frameUrlRef.current) URL.revokeObjectURL(frameUrlRef.current);
      if (botId) void unsubscribeCamera(botId, token);
    };
  }, [botId, token]);

  const start = async () => {
    setError(null);
    setBusy(true);
    const result = await subscribeCamera(botId, cameraId, token);
    setBusy(false);
    if (!result.ok) {
      setError(result.error ?? 'could not subscribe');
      setStatus(null);
      return;
    }
    setStatus(result);
  };

  // Frame poll. Also measures the real delivered frame rate, which is the number
  // that actually answers "is this good enough to look at".
  useEffect(() => {
    if (!subscribed || !botId) return;
    let active = true;
    const timer = setInterval(async () => {
      const url = await fetchCameraFrame(botId, token);
      if (!active) {
        if (url) URL.revokeObjectURL(url);
        return;
      }
      if (!url) return;
      swapFrame(url);
      const now = Date.now();
      fpsWindow.current = [...fpsWindow.current, now].filter((at) => now - at < 1000);
      setFps(fpsWindow.current.length);
    }, FRAME_POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [subscribed, botId, token, swapFrame]);

  useEffect(() => {
    if (!subscribed || !botId) return;
    let active = true;
    const timer = setInterval(async () => {
      const next = await getCameraStatus(botId, token);
      if (!active || !next) return;
      // The node-bot drops an idle session on its own, and drops it outright if the
      // server says the subscription is gone. Reflect that rather than leaving the
      // page claiming to be live.
      setStatus(next);
      if (!next.subscribed) {
        swapFrame(null);
        setError('the camera session ended, subscribe again');
      }
    }, STATUS_POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [subscribed, botId, token, swapFrame]);

  // Input pump: one send per tick carrying whatever is held plus the mouse delta
  // accumulated since the last one. Coalescing here is what keeps a drag from
  // spending a Rust+ token per mousemove event.
  useEffect(() => {
    if (!subscribed || !botId) return;
    const timer = setInterval(() => {
      const buttons = [...heldKeys.current];
      const { x, y } = pendingDelta.current;
      if (buttons.length === 0 && x === 0 && y === 0) return;
      pendingDelta.current = { x: 0, y: 0 };
      void sendCameraInput(botId, buttons, x, y, token);
    }, FRAME_POLL_MS);
    return () => clearInterval(timer);
  }, [subscribed, botId, token]);

  useEffect(() => {
    if (!subscribed) return;
    const norm = (event: KeyboardEvent) => event.key.toLowerCase();
    const down = (event: KeyboardEvent) => {
      const button = KEY_BUTTONS[norm(event)];
      if (!button) return;
      // Space scrolls the page and WASD can start a caret drag otherwise.
      event.preventDefault();
      heldKeys.current.add(button);
    };
    const up = (event: KeyboardEvent) => {
      const button = KEY_BUTTONS[norm(event)];
      if (button) heldKeys.current.delete(button);
    };
    // Releasing a key while the tab is unfocused never fires keyup, which would
    // leave the camera flying forward forever.
    const blur = () => heldKeys.current.clear();
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  }, [subscribed]);

  const onPointerDown = (event: React.PointerEvent) => {
    dragging.current = true;
    lastPointer.current = { x: event.clientX, y: event.clientY };
    (event.target as Element).setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: React.PointerEvent) => {
    if (!dragging.current || !lastPointer.current) return;
    pendingDelta.current = {
      x: pendingDelta.current.x + (event.clientX - lastPointer.current.x),
      y: pendingDelta.current.y + (event.clientY - lastPointer.current.y),
    };
    lastPointer.current = { x: event.clientX, y: event.clientY };
  };
  const endDrag = () => {
    dragging.current = false;
    lastPointer.current = null;
  };

  const controls = status?.controls;

  return (
    <div className='content'>
      <AppHeader
        identName='Camera test'
        identSub={<span>Rust+ camera proof of concept</span>}
        actions={
          <button className='ghost-btn' type='button' onClick={() => void stop()} disabled={!subscribed}>
            Stop camera
          </button>
        }
      />
      <main className='page-main'>
        <div style={{ ...panel, marginBottom: 14 }}>
          <p style={{ margin: '0 0 10px', color: 'var(--text-secondary)', fontSize: 13, lineHeight: 1.5 }}>
            Subscribe a running bot to a camera on its server. The identifier is the name set on the
            Computer Station (for a drone or a CCTV camera you placed), or a monument camera id. A
            wrong identifier answers <code>not_found</code>, so probing is safe.
          </p>
          <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: 12, lineHeight: 1.5 }}>
            What comes back is not video. The server sends raycast samples and the bot reconstructs the
            picture, so the resolution below is the game server's own setting and nothing here can raise
            it. Each input costs a Rust+ token, so sends are rate limited and the session drops itself
            after {Math.round((status?.idleTimeoutMs ?? 20000) / 1000)}s idle.
          </p>
        </div>

        <div style={{ ...panel, display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 14 }}>
          <select
            value={botId}
            onChange={(event) => setBotId(event.target.value)}
            disabled={subscribed}
            style={{ background: 'var(--bg-inset)', color: 'var(--text-primary)', border: '1px solid var(--border-strong)', borderRadius: 4, padding: '7px 9px' }}
          >
            <option value=''>Pick a running bot</option>
            {runningBots.map((bot) => (
              <option key={bot.botId} value={bot.botId}>{bot.serverName}</option>
            ))}
          </select>
          <input
            value={cameraId}
            onChange={(event) => setCameraId(event.target.value)}
            placeholder='Camera identifier'
            disabled={subscribed}
            style={{ background: 'var(--bg-inset)', color: 'var(--text-primary)', border: '1px solid var(--border-strong)', borderRadius: 4, padding: '7px 9px', minWidth: 220 }}
          />
          <button
            className='ghost-btn'
            type='button'
            onClick={() => void start()}
            disabled={!botId || !cameraId.trim() || subscribed || busy || !systemStatus}
          >
            {busy ? 'Subscribing...' : 'Subscribe'}
          </button>
          {runningBots.length === 0 && (
            <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>No bots are running.</span>
          )}
        </div>

        {error && (
          <div style={{ ...panel, borderColor: 'var(--border-danger)', color: 'var(--text-danger)', marginBottom: 14 }}>
            {error}
          </div>
        )}

        {subscribed && (
          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'flex-start' }}>
            <div style={{ ...panel, padding: 10 }}>
              <div
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                style={{
                  width: 640,
                  maxWidth: '100%',
                  aspectRatio: `${status?.width ?? 320} / ${status?.height ?? 180}`,
                  background: '#000',
                  borderRadius: 4,
                  cursor: controls?.canLook ? 'grab' : 'default',
                  touchAction: 'none',
                  display: 'grid',
                  placeItems: 'center',
                  overflow: 'hidden',
                  position: 'relative',
                }}
              >
                {frameUrl ? (
                  <img
                    src={frameUrl}
                    alt='Rust+ camera'
                    draggable={false}
                    // The source is 320x180 of reconstructed rays. Smoothing it just
                    // blurs the samples, so scale it hard-edged.
                    style={{ width: '100%', height: '100%', objectFit: 'contain', imageRendering: 'pixelated' }}
                  />
                ) : (
                  <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>waiting for the first frame...</span>
                )}
                {status?.stalled && (
                  // The picture may still be on screen and simply frozen, so this
                  // has to say so rather than leaving a stale frame looking live.
                  <span
                    style={{
                      position: 'absolute', margin: 12, padding: '4px 8px', borderRadius: 4,
                      background: 'rgba(0,0,0,0.75)', color: 'var(--warn)', fontSize: 12,
                    }}
                  >
                    no frames from the server
                  </span>
                )}
              </div>
              <div style={{ marginTop: 8, color: 'var(--text-muted)', fontSize: 12 }}>
                {controls?.canLook ? 'Drag to look. ' : ''}
                {controls?.canMove ? 'WASD to move, space to rise, ctrl to drop, shift to sprint.' : 'This camera is fixed, so movement is ignored.'}
              </div>
            </div>

            <div style={{ ...panel, minWidth: 240 }}>
              <h3 style={{ margin: '0 0 10px', fontSize: 13, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                What the server reports
              </h3>
              <dl style={{ margin: 0, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '6px 14px', fontSize: 13 }}>
                <dt style={{ color: 'var(--text-muted)' }}>Camera</dt>
                <dd style={{ margin: 0 }}>{status?.cameraId}</dd>
                <dt style={{ color: 'var(--text-muted)' }}>Render size</dt>
                <dd style={{ margin: 0 }}>{status?.width ?? '?'} x {status?.height ?? '?'}</dd>
                <dt style={{ color: 'var(--text-muted)' }}>Far plane</dt>
                <dd style={{ margin: 0 }}>{status?.farPlane ?? '?'}m</dd>
                <dt style={{ color: 'var(--text-muted)' }}>Kind</dt>
                <dd style={{ margin: 0 }}>{controls?.kind ?? '?'}</dd>
                <dt style={{ color: 'var(--text-muted)' }}>Can move</dt>
                <dd style={{ margin: 0 }}>{controls?.canMove ? 'yes' : 'no'}</dd>
                <dt style={{ color: 'var(--text-muted)' }}>Can look</dt>
                <dd style={{ margin: 0 }}>{controls?.canLook ? 'yes' : 'no'}</dd>
                <dt style={{ color: 'var(--text-muted)' }}>Frames</dt>
                <dd style={{ margin: 0 }}>{status?.framesRendered ?? 0}</dd>
                <dt style={{ color: 'var(--text-muted)' }}>Delivered</dt>
                <dd style={{ margin: 0 }}>{fps} fps</dd>
              </dl>
            </div>
          </div>
        )}
      </main>
      <AppFooter />
    </div>
  );
};

export default CamTest;
