// apply_script diff engine: compare the edited timeline.md with the live
// canonical state and map it back to deterministic editor commands. Row
// identity uses [sN]/[cN] ids plus each ### source mapping; kept text is
// content-matched against the corresponding segment (tolerant
// to case/punctuation/whitespace, NOT to changed words); frames are never
// authored in the file — the track is repacked from body order (apply
// re-derives all frames). Any error aborts before any command is dispatched
// (plan first, dispatch after = atomic).
import type { TimelineItem, TimelineState, TrackId } from '../editor/types';
import type { EditorCommands } from '../editor/store';
import { linkedItemIds } from '../editor/linkGroups';
import { lockedTrackError } from '../agent/tools/clip-placement';
import { itemById, serializeTimeline, type Row, type SegRow, type SilenceRow } from './serialize';
import { alignSentence } from './align';
import { parseScript, type ParsedRow, type ParsedSegRow, type ParsedSilenceRow, type ParsedTrack } from './parse';
import { hasOperationalTranscript } from '../transcript/types';

type Cmds = Pick<EditorCommands, 'deleteWords' | 'toggleWord' | 'removeItem' | 'moveItem' | 'setGapCap' | 'reorderTrackItems'>;

export interface ApplyScriptOptions { trackId?: TrackId }

export interface ApplyResult {
  ok: true;
  /** rows/clips that disappeared vs the canonical state (`Removed:` audit) */
  removed: string[];
  changes: string[];
}

// plan of one transcript item's word edits
interface WordPlan { item: TimelineItem; toDelete: number[]; toRestore: number[]; removeWhole: boolean }

function planSegRows(item: TimelineItem, canonRows: SegRow[], parsedRows: ParsedSegRow[]): WordPlan {
  if (!hasOperationalTranscript(item)) throw new Error(`The transcript of "${item.name}" is out of date. Transcribe it again before you apply script edits`);
  const words = item.transcript!;
  const currentDeleted = new Set(item.deletedWordIdx ?? []);
  const bySn = new Map<number, ParsedSegRow>();
  for (const r of parsedRows) {
    if (r.occurrence !== undefined) throw new Error(`timeline.md line ${r.line}: [s${r.sn}@${r.occurrence}] repeated segments are not supported yet`);
    if (bySn.has(r.sn)) throw new Error(`timeline.md line ${r.line}: [s${r.sn}] appears twice (repeating a segment is not supported yet)`);
    bySn.set(r.sn, r);
  }
  const knownSns = new Set(canonRows.map((r) => r.sn));
  for (const r of parsedRows) {
    if (!knownSns.has(r.sn)) throw new Error(`timeline.md line ${r.line}: [s${r.sn}] is not on the current timeline (adding or repeating segments is not supported yet)`);
  }
  // v1: segment order within the item must be unchanged
  const parsedOrder = parsedRows.map((r) => r.sn);
  const canonOrder = canonRows.map((r) => r.sn).filter((sn) => bySn.has(sn));
  if (parsedOrder.join(',') !== canonOrder.join(',')) {
    throw new Error(`"${item.name}": segments cannot be reordered yet. Keep the [sN] order inside a source; you can only move the source as a whole`);
  }

  const desiredDeleted = new Set<number>();
  for (const canon of canonRows) {
    const parsed = bySn.get(canon.sn);
    if (!parsed || parsed.struck) {
      for (const gi of canon.wordGis) desiredDeleted.add(gi);
      continue;
    }
    const kept = alignSentence(canon.wordGis.map((gi) => ({ text: words[gi]!.text, deleted: currentDeleted.has(gi) })), parsed.runs);
    if (!Array.isArray(kept)) {
      throw new Error(`timeline.md line ${parsed.line}: "${kept.text.slice(0, 20)}" does not match the spoken words. You can only delete words by striking them (~~word~~) or restore them, not rewrite them`);
    }
    canon.wordGis.forEach((gi, k) => {
      if (!kept[k]) desiredDeleted.add(gi);
    });
  }
  // segments already fully deleted (not serialized) stay deleted
  for (const gi of currentDeleted) {
    const inCanon = canonRows.some((r) => r.wordGis.includes(gi));
    if (!inCanon) desiredDeleted.add(gi);
  }
  const removeWhole = desiredDeleted.size >= words.length;
  const toDelete = [...desiredDeleted].filter((gi) => !currentDeleted.has(gi));
  const toRestore = [...currentDeleted].filter((gi) => !desiredDeleted.has(gi));
  return { item, toDelete, toRestore, removeWhole };
}

const textOf = (track: ParsedTrack): string => JSON.stringify(track, (key, value: unknown) => (key === 'line' ? undefined : value));

/** diff an edited timeline.md against the live state and commit via commands.
 * Plans everything first; only dispatches when the whole script is valid. */
export function applyScript(getState: () => TimelineState, commands: Cmds, md: string, options: ApplyScriptOptions = {}): ApplyResult {
  const base = getState();
  const parsed = parseScript(md);
  if (options.trackId && parsed.trackId && options.trackId !== parsed.trackId) {
    throw new Error('timeline.md was read for a different track than the one passed to apply_script. Pass the same track');
  }
  const trackId = options.trackId ?? parsed.trackId ?? undefined;
  const { md: current, model, stamp } = serializeTimeline(base, { trackId, showSilence: parsed.showSilence });
  if (!parsed.stamp) throw new Error('The script-stamp comment is missing. Keep the comment lines at the top of the read_script output');
  if (parsed.stamp !== stamp) throw new Error('The timeline has changed since read_script (stale). Run read_script again, then redo the edit');

  const items = itemById(base);
  const removed: string[] = [];
  const changes: string[] = [];
  const wordPlans: WordPlan[] = [];
  const silencePlans: { row: SilenceRow; maxMs: number | null }[] = [];
  const removeIds: string[] = [];
  // per track: ordered tokens for the repack pass
  type Token = { kind: 'gap'; frames: number } | { kind: 'item'; id: string };
  const repack: { trackId: TrackId; tokens: Token[] }[] = [];

  const unchanged = new Set(parseScript(current).tracks.map(textOf));
  for (const canonTrack of model) {
    const parsedTrack = parsed.tracks.find((t) => t.track === canonTrack.track);
    if (!parsedTrack) throw new Error(`The section ## ${canonTrack.track} is missing. To empty a track, delete its rows but keep the section`);
    if (unchanged.has(textOf(parsedTrack))) continue; // However its clips lie: those of an old project may overlap.

    // canonical lookups for this track
    const canonSegByItem = new Map<string, SegRow[]>();
    const transcriptItemBySource = new Map<string, string>();
    const clipByKey = new Map<string, Row & { kind: 'clip' }>();
    const silenceBySource = new Map<string, SilenceRow[]>();
    for (const region of canonTrack.regions) {
      for (const row of region.rows) {
        if (row.kind === 'seg') {
          const list = canonSegByItem.get(row.itemId) ?? [];
          list.push(row);
          canonSegByItem.set(row.itemId, list);
          transcriptItemBySource.set(region.source, row.itemId);
        } else if (row.kind === 'clip') {
          clipByKey.set(`${region.source}#c${row.cn}`, row);
        } else if (row.kind === 'silence') {
          const list = silenceBySource.get(region.source) ?? [];
          list.push(row);
          silenceBySource.set(region.source, list);
        }
      }
    }

    if (parsed.showSilence) {
      // A gap before the first clip has a section of its own with the name of that clip.
      const rowsBySource = new Map<string, ParsedRow[]>();
      for (const { source, rows } of parsedTrack.regions) rowsBySource.set(source, [...rowsBySource.get(source) ?? [], ...rows]);
      for (const [source, rows] of rowsBySource) {
        if (!rows.some(({ kind }) => kind === 'seg' || kind === 'silence')) continue; // Its words are deleted, and their pauses with them.
        const canonical = silenceBySource.get(source) ?? [];
        const edited = rows.filter((row): row is ParsedSilenceRow => row.kind === 'silence');
        if (edited.length !== canonical.length) {
          throw new Error(`"${source}": the number of silence markers changed. Keep every marker; remove a pause with ~~...~~ or shorten it with →`);
        }
        edited.forEach((row, index) => {
          const canon = canonical[index]!;
          if (Math.abs(row.originalMs - canon.originalMs) > 1) {
            throw new Error(`timeline.md line ${row.line}: the original silence length does not match the source. Do not change it`);
          }
          const desired = row.struck ? 0 : row.targetMs;
          if (desired === undefined) {
            if (canon.appliedMs !== canon.originalMs) silencePlans.push({ row: canon, maxMs: null });
          } else if (Math.abs(desired - canon.appliedMs) > 1) {
            silencePlans.push({ row: canon, maxMs: Math.min(canon.originalMs, Math.max(0, desired)) });
          }
        });
      }
    }

    // walk parsed rows: collect word edits + structural tokens
    const tokens: Token[] = [];
    const seenItems = new Set<string>();
    const parsedSegByItem = new Map<string, ParsedSegRow[]>();
    // A gap before the first clip has a section of the same name, so the last one is that of the clip.
    const wordless = new Map(canonTrack.regions.flatMap(({ source, wordlessItemId }) => {
      const section = wordlessItemId && parsedTrack.regions.findLast((region) => region.source === source && region.rows.every(({ kind }) => kind === 'gap'));
      return section ? [[section, wordlessItemId] as const] : [];
    }));
    for (const region of parsedTrack.regions) {
      const wordlessItemId = wordless.get(region);
      if (wordlessItemId) tokens.push({ kind: 'item', id: wordlessItemId });
      for (const row of region.rows) {
        if (row.kind === 'gap') {
          if (!row.struck) tokens.push({ kind: 'gap', frames: row.frames });
          else removed.push(`[gap ${row.frames}f]`);
        } else if (row.kind === 'clip') {
          const canon = clipByKey.get(`${region.source}#c${row.cn}`);
          if (!canon) throw new Error(`timeline.md line ${row.line}: [c${row.cn}] is not under "${region.source}". To add a clip, use edit_item`);
          if (row.struck) {
            removeIds.push(canon.itemId);
            removed.push(`${region.source} [c${row.cn}]`);
          } else if (!seenItems.has(canon.itemId)) {
            seenItems.add(canon.itemId);
            tokens.push({ kind: 'item', id: canon.itemId });
          }
        } else if (row.kind === 'seg') {
          const itemId = transcriptItemBySource.get(region.source);
          if (!itemId) throw new Error(`timeline.md line ${row.line}: "${region.source}" is not a speech clip on this track`);
          const list = parsedSegByItem.get(itemId) ?? [];
          list.push(row);
          parsedSegByItem.set(itemId, list);
          if (!row.struck && !seenItems.has(itemId)) {
            seenItems.add(itemId);
            tokens.push({ kind: 'item', id: itemId });
          }
        }
      }
    }
    // plan word edits per transcript item (absent items → whole-item delete)
    for (const [itemId, canonRows] of canonSegByItem) {
      const plan = planSegRows(items.get(itemId)!, canonRows, parsedSegByItem.get(itemId) ?? []);
      if (plan.removeWhole) {
        removeIds.push(itemId);
        removed.push(`${plan.item.name} (whole speech clip)`);
      } else {
        if (plan.toDelete.length) changes.push(`${plan.item.name}: deleted ${plan.toDelete.length} word(s)`);
        if (plan.toRestore.length) changes.push(`${plan.item.name}: restored ${plan.toRestore.length} word(s)`);
        wordPlans.push(plan);
      }
    }
    // non-transcript clips missing entirely (row deleted, not struck) → removed
    for (const [key, row] of clipByKey) {
      const represented = parsedTrack.regions.some((rg) => rg.rows.some((r) => r.kind === 'clip' && `${rg.source}#c${r.cn}` === key));
      if (!represented && !removeIds.includes(row.itemId)) {
        removeIds.push(row.itemId);
        removed.push(key.replace('#', ' '));
      }
    }
    repack.push({ trackId: canonTrack.trackId, tokens: tokens.filter((t) => t.kind === 'gap' || !removeIds.includes(t.id)) });
  }

  // Commands on a locked track do nothing or, for words, edit it all the same.
  const refuseIfLocked = (itemId: string) => {
    const locked = lockedTrackError(base, items.get(itemId)!.track);
    if (locked) throw new Error(locked);
  };
  for (const { item, toDelete, toRestore } of wordPlans) if (toDelete.length || toRestore.length) refuseIfLocked(item.id);
  for (const { row } of silencePlans) refuseIfLocked(row.itemId);
  linkedItemIds(base, removeIds).forEach(refuseIfLocked);
  for (const { tokens } of repack) {
    let start = 0;
    for (const token of tokens) {
      if (token.kind === 'gap') { start += token.frames; continue; }
      const { startFrame, durationInFrames } = items.get(token.id)!;
      if (startFrame !== start) refuseIfLocked(token.id);
      start += durationInFrames; // The clips of a locked track keep their length.
    }
  }

  // ── everything validated: dispatch ──
  for (const plan of wordPlans) {
    if (plan.toDelete.length) commands.deleteWords(plan.item.id, plan.toDelete);
    for (const gi of plan.toRestore) commands.toggleWord(plan.item.id, gi);
  }
  for (const plan of silencePlans) {
    commands.setGapCap(plan.row.itemId, plan.row.afterWordIndex, plan.maxMs);
    changes.push(`${items.get(plan.row.itemId)?.name ?? plan.row.itemId}: changed a pause`);
  }
  for (const id of removeIds) commands.removeItem(id);
  // repack: body order = playback order; frames re-derived from live durations.
  // One atomic reorderTrackItems per track (with explicit starts) so adjacent
  // swaps never hit the same-track overlap guard's intermediate state.
  const wanted = new Map<string, number>();
  for (const { trackId: track, tokens } of repack) {
    const orderedIds: string[] = [];
    const starts: Record<string, number> = {};
    let cursor = 0;
    for (const tok of tokens) {
      if (tok.kind === 'gap') {
        cursor += tok.frames;
        continue;
      }
      const live = getState().items.find((it) => it.id === tok.id);
      if (!live) continue;
      orderedIds.push(tok.id);
      if (live.startFrame !== cursor) {
        wanted.set(tok.id, cursor);
        starts[tok.id] = cursor;
        changes.push(`${live.name}: moved to frame ${cursor}`);
      }
      cursor += live.durationInFrames;
    }
    if (orderedIds.length >= 2 && Object.keys(starts).length) {
      commands.reorderTrackItems(track, orderedIds, starts);
    } else if (orderedIds.length === 1 && starts[orderedIds[0]!] !== undefined) {
      // Single surviving item: the track is empty otherwise (removals above),
      // so a plain move cannot overlap anything.
      commands.moveItem(orderedIds[0]!, { startFrame: starts[orderedIds[0]!]! });
    }
  }
  for (const { id, name, startFrame } of getState().items) {
    if (startFrame === (wanted.get(id) ?? startFrame)) continue;
    throw new Error(`"${name}" cannot start at frame ${wanted.get(id)}. It would run into a clip that the script does not show, or a clip that is linked with it cannot move along. If it is linked, change the track of the other clip in the same way, or read and apply the script of one track (track)`);
  }
  return { ok: true, removed, changes };
}
