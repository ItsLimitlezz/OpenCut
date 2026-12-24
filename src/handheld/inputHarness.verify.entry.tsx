// A small page wired the way the handheld shell wires the input system, with
// one of each control and overlay pattern the editor uses. Bundled and driven
// by input.browser.verify.ts.
import { useCallback, useEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { ScalarControl } from '../components/inspector/ScalarControl';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { t } from '../i18n/locale';
import { initSkins } from '../skins';
import { AppToastHost } from '../ui/AppToastHost';
import { alertDialog, confirmDialog, promptDialog } from './dialogs/dialogs';
import { HandheldInputHost } from './dialogs/HandheldInputHost';
import { runPadAction, padContext } from './focus/runPadAction';
import { useFocusScope } from './focus/useFocusScope';
import { effectivePadMap, resolvePadAction } from './gamepad/padmap';
import { PadRemapPanel } from './gamepad/PadRemapPanel';
import { useGamepad } from './gamepad/useGamepad';

const log: string[] = [];
declare global { interface Window { harness: { log: string[]; renders: number } } }
window.harness = { log, renders: 0 };

const fixed: CSSProperties = { position: 'fixed', inset: 0, zIndex: 50, display: 'grid', placeItems: 'center', background: 'rgba(0,0,0,0.5)' };

/** Like the settings dialog: no role, listens for Escape, and warns before losing changes. */
function GuardedDialog({ onClose }: { onClose: () => void }) {
  const [warned, setWarned] = useState(false);
  const close = useRef(() => {});
  useEffect(() => { close.current = () => (warned ? onClose() : setWarned(true)); });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close.current(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return <div style={fixed} onMouseDown={() => close.current()}>
    <div onMouseDown={(event) => event.stopPropagation()}>
      <button id="guarded-ok" title={t("关闭")} onClick={onClose}>x</button><button id="guarded-field">field</button>{warned && <span id="warned">unsaved</span>}
    </div>
  </div>;
}

/** Like the agent change log: a backdrop click and nothing else. */
function ClickAwayDialog({ onClose }: { onClose: () => void }) {
  return <div style={fixed} onClick={onClose}>
    <div role="dialog" aria-modal="true" onClick={(event) => event.stopPropagation()}><button id="away-ok">ok</button></div>
  </div>;
}

function EscapeDialog({ onClose }: { onClose: () => void }) {
  useEscapeKey(onClose);
  return <div style={fixed} role="dialog"><button id="escape-ok">ok</button></div>;
}

/** Like the track menus: closes on a press outside. Its item puts a dialog in its place. */
function OutsideMenu({ onClose, onItem }: { onClose: () => void; onItem: () => void }) {
  const [name, setName] = useState('');
  useEffect(() => {
    const onDown = (event: PointerEvent) => { if (!(event.target as Element).closest?.('#outside-menu')) onClose(); };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [onClose]);
  return <div id="outside-menu" role="menu" style={{ position: 'fixed', left: 20, top: 20, zIndex: 60 }}>
    <button role="menuitem" tabIndex={-1} id="menu-item" onClick={onItem}>item</button>
    <input id="menu-name" value={name} onChange={(event) => setName(event.target.value)} />
  </div>;
}

/** Like the media menus: closes on a press, a scroll or focus outside, and holds a drop-down. */
function BlurMenu({ choice, onChoice, onClose }: { choice: string; onChoice: (value: string) => void; onClose: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onDown = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) onClose(); };
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('scroll', onClose, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('scroll', onClose, true);
    };
  }, [onClose]);
  return <div ref={root} role="menu" className="cc-media-popover" style={{ position: 'fixed', left: 20, top: 200, zIndex: 60 }}
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) onClose(); }}>
    <select id="folder" aria-label="Move to" value={choice} style={{ width: 90, height: 44 }}
      onChange={(event) => { log.push(`folder:${event.target.value}`); onChoice(event.target.value); }}>
      {Array.from({ length: 40 }, (_, i) => <option key={i} value={String(i)}>{`Folder ${i}`}</option>)}
    </select>
  </div>;
}

type Overlay = 'guarded' | 'away' | 'escape' | 'outside' | 'blur';

function Main({ root, openSheet }: { root: RefObject<HTMLDivElement | null>; openSheet: () => void }) {
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [choice, setChoice] = useState('b');
  const [folder, setFolder] = useState('30');
  const [level, setLevel] = useState(50);
  const [scalar, setScalar] = useState(5);
  const [color, setColor] = useState('#112233');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const close = useCallback(() => setOverlay(null), []);
  const button = (name: string, onClick: () => void) =>
    <button key={name} id={name} style={{ width: 90, height: 44 }} onClick={() => { log.push(name); onClick(); }}>{name}</button>;
  return (
    // The timeline surface binds Enter to "split": A must not trigger it.
    <div ref={root} data-cc-shortcut-surface="timeline">
      <div id="row1" style={{ display: 'flex', gap: 10 }}>
        {button('first', () => {})}
        {button('second', () => {})}
        {button('sheet', openSheet)}
        {(['guarded', 'away', 'escape', 'outside', 'blur'] as const).map((name) => button(name, () => setOverlay(name)))}
        {button('late', () => { setTimeout(() => setOverlay('escape'), 100); })}
      </div>
      <div id="row2" style={{ display: 'flex', gap: 10, marginTop: 20 }}>
        {button('confirm', () => { void confirmDialog('delete?').then((ok) => log.push(`confirm:${ok}`)); })}
        {button('prompt', () => { void promptDialog('name?', 'old').then((name) => log.push(`prompt:${name}`)); })}
        {button('alert', () => { void alertDialog('oops').then(() => log.push('alert:done')); })}
        <select id="select" aria-label="Quality" value={choice} style={{ width: 90, height: 44 }}
          onChange={(event) => { log.push(`select:${event.target.value}`); setChoice(event.target.value); }}>
          <option value="a">Low</option><option value="b">Medium</option><option value="c" disabled>High</option><option value="d">Max</option>
        </select>
        <input id="range" type="range" min={0} max={100} step={1} value={level} style={{ width: 90, height: 44 }}
          onKeyDown={() => log.push('gesture:begin')} onKeyUp={() => log.push('gesture:end')}
          onChange={(event) => setLevel(Number(event.target.value))} />
        <input id="color" type="color" aria-label="Tint" value={color} style={{ width: 90, height: 44 }}
          onChange={(event) => { log.push(`color:${event.target.value}`); setColor(event.target.value); }} />
        <span id="scalar"><ScalarControl ariaLabel="Scale" formatValue={String(scalar)} min={0} max={100} step={1} title="" value={scalar}
          onChange={(value) => { log.push(`scalar:${value}`); setScalar(value); }} onGestureStart={() => {}} onGestureEnd={() => {}} /></span>
        <button id="ctx" style={{ width: 90, height: 44 }}
          onContextMenu={(event) => { event.preventDefault(); log.push(`ctx:${event.clientX > 0}`); }}>ctx</button>
      </div>
      <div id="list" style={{ height: 130, width: 300, overflowY: 'auto', marginTop: 20 }}>
        {Array.from({ length: 12 }, (_, i) => <button key={i} id={`item${i}`} style={{ display: 'block', width: 200, height: 44 }}>{i}</button>)}
      </div>
      <div style={{ position: 'absolute', left: 620, top: 140, width: 300 }}>
        <div id="form" style={{ height: 130, overflowY: 'auto' }}>
          {[0, 1, 2].map((i) => <button key={i} id={`field${i}`} style={{ display: 'block', width: 200, height: 44, marginBottom: 70 }}>{i}</button>)}
        </div>
        <button id="footer" style={{ width: 200, height: 44 }}>footer</button>
      </div>
      <div style={{ position: 'absolute', left: 840, top: 140, width: 120, height: 130, overflowY: 'auto' }}>
        <button id="half" style={{ width: 90, height: 44, marginTop: 110 }}>half</button>
      </div>
      <button id="far" style={{ position: 'absolute', left: 1000, top: 290, width: 90, height: 24 }}>far</button>
      <button id="busy" disabled={busy} style={{ position: 'absolute', left: 1000, top: 140, width: 90, height: 44 }} onClick={() => setBusy(true)}>busy</button>
      <button id="beside" style={{ position: 'absolute', left: 1100, top: 140, width: 90, height: 44 }}>beside</button>
      <span style={{ position: 'absolute', left: 1120, top: 220 }}>
        <span id="word0" className="cc-tx-word" onClick={() => log.push('word0')}>So</span> <span id="word1" className="cc-tx-word" onClick={() => log.push('word1')}>this</span>
      </span>
      <label style={{ position: 'absolute', left: 1000, top: 420 }}>Until
        <input id="date" type="date" onChange={(event) => log.push(`date:${event.target.value}`)} />
      </label>
      <button id="below" style={{ width: 200, height: 44, marginTop: 10 }}>below</button>
      <button id="under" style={{ position: 'absolute', right: 0, bottom: 0, width: 300, height: 60 }} onClick={() => log.push('under')}>under</button>
      <textarea id="note" value={note} style={{ position: 'absolute', left: 20, bottom: 20, width: 400, height: 60 }}
        onChange={(event) => setNote(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); log.push(`send:${note}`); setNote(''); } }} />
      {overlay === 'guarded' && <GuardedDialog onClose={close} />}
      {overlay === 'away' && <ClickAwayDialog onClose={close} />}
      {overlay === 'escape' && <EscapeDialog onClose={close} />}
      {overlay === 'outside' && <OutsideMenu onClose={close} onItem={() => setOverlay('escape')} />}
      {overlay === 'blur' && <BlurMenu choice={folder} onChoice={setFolder} onClose={close} />}
    </div>
  );
}

function Shell() {
  window.harness.renders += 1;
  const [sheet, setSheet] = useState(false);
  const main = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useFocusScope(main, { active: !sheet, restoreKey: 'main' });
  useFocusScope(panel, { active: sheet, restoreKey: 'sheet' });
  useGamepad((event, elapsedMs) => {
    if (event.kind === 'disconnect') return void log.push('disconnect');
    const action = resolvePadAction(event, padContext(sheet ? 'sheet' : 'main'), effectivePadMap());
    if (!action || runPadAction(action, event, elapsedMs)) return;
    if (action === 'back') setSheet(false);
    log.push(`shell:${action}`);
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => log.push(`window:${event.key}`);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return <>
    <Main root={main} openSheet={() => setSheet(true)} />
    {sheet && <div ref={panel} role="dialog" style={{ ...fixed, inset: '60px 0 0', gridTemplateRows: 'auto minmax(0, 1fr)', background: '#222' }}>
      <div role="alertdialog"><button id="card-ok">card</button></div>
      <div id="sheet-body" style={{ height: '100%', overflowY: 'auto' }}><PadRemapPanel /></div>
    </div>}
    <AppToastHost />
    <HandheldInputHost />
  </>;
}

initSkins();
createRoot(document.getElementById('root')!).render(<Shell />);
