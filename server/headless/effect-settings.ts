// The editor also stores settings that an effect does not have and values outside its range, and
// then renders without them. A client would be told that they are set, so this API refuses them.
import { type TimelineItem, ZOOM_SHAPE_ORDER } from '../../src/editor/types.ts';
import type { JsonObject } from './contract.ts';

interface Setting {
  readonly key: string;
  readonly takes: string;
  accepts(value: unknown): boolean;
}

const isWithin = (value: unknown, min: number, max: number) => typeof value === 'number' && value >= min && value <= max;

const number = (key: string, min: number, max: number): Setting => (
  { key, takes: `a number from ${min} to ${max}`, accepts: (value) => isWithin(value, min, max) }
);

const list = (key: string, [least, most]: readonly [number, number], max: number): Setting => ({
  key,
  takes: `a list of ${least === most ? least : `${least} to ${most}`} numbers from 0 to ${max}`,
  accepts: (value) => Array.isArray(value) && value.length >= least && value.length <= most && value.every((entry) => isWithin(entry, 0, max)),
});

const ZOOM_SETTINGS: readonly Setting[] = [
  number('magnification', 1, 16),
  number('focalPointX', 0, 1),
  number('focalPointY', 0, 1),
  { key: 'shape', takes: `one of ${ZOOM_SHAPE_ORDER.join(', ')}`, accepts: (value) => (ZOOM_SHAPE_ORDER as readonly unknown[]).includes(value) },
  list('envelope', [2, 120], 1.5),
];

const isZoom = (assetId: string) => assetId === 'builtin:zoom' || ZOOM_SHAPE_ORDER.some((shape) => assetId === `library:zoom:${shape}`);

type KnownEffects = typeof import('../../src/gl/fx/effects.ts').ALL_FX;

/** The effect or zoom that an entry is about, chosen in the same way as the tool does, and the clips after that entry. */
function subjectOf(entry: JsonObject, clips: readonly TimelineItem[], isAdd: boolean, isEditItem: boolean, known: KnownEffects) {
  const id = String((isEditItem ? entry.id : undefined) ?? entry.effectId ?? '');
  const assetId = String(entry.assetId ?? '');
  const isKnown = Object.hasOwn(known, assetId);
  const targetId = String(entry.targetItemId ?? '');
  const target = clips.find((clip) => targetId && clip.id.startsWith(targetId) && (isEditItem || clip.kind === 'video' || clip.kind === 'image'));
  const after = (clip: TimelineItem | undefined, patch: Partial<TimelineItem>) => clips.map((item) => (item === clip ? { ...item, ...patch } : item));

  const isNamed = isKnown || target?.effects?.some((effect) => effect.assetId === assetId);
  if (isEditItem && (isZoom(assetId) || (!isAdd && !id && !isNamed && target?.zoom))) {
    return { name: 'A zoom', settings: ZOOM_SETTINGS, clips: after(target, { zoom: {} }) };
  }
  const clip = target ?? (isEditItem && !isAdd && id ? clips.find(({ effects }) => effects?.some((effect) => effect.id.startsWith(id))) : undefined);
  const effects = clip?.effects ?? [];
  const usable = effects.filter((effect) => isEditItem || Object.hasOwn(known, effect.assetId));
  const found = usable.find((effect) => !id && effect.assetId === assetId) ?? usable.find((effect) => effect.id.startsWith(id));
  const name = isKnown ? assetId : found?.assetId ?? '';
  if (!Object.hasOwn(known, name)) return null;
  return {
    name,
    settings: known[name]!.props.map((prop) => (prop.kind === 'color' ? list(prop.key, [3, 3], 1) : number(prop.key, prop.min, prop.max))),
    clips: after(clip, { effects: isAdd ? [...effects, { id: '', assetId: name, overrides: {} }] : effects.map((effect) => (effect === found ? { ...effect, assetId: name } : effect)) }),
  };
}

/** What is wrong with the propertyOverrides of a step, if anything. */
export async function effectSettingsProblem(tool: string, args: JsonObject, items: readonly TimelineItem[]): Promise<string | null> {
  const isEditItem = tool === 'edit_item';
  if (!isEditItem && !(tool === 'manage_effects' && ['add', 'update'].includes(String(args.action)))) return null;
  const { ALL_FX } = await import('../../src/gl/fx/effects.ts'); // With all shaders.
  const entries = isEditItem
    ? ['adds', 'updates'].flatMap((key) => ((args[key] ?? []) as JsonObject[]).map((entry, index) => [`${key}[${index}]: `, entry, key === 'adds'] as const))
    : [['', args, args.action === 'add'] as const];
  let clips = items;
  for (const [where, entry, isAdd] of entries) {
    const subject = subjectOf(entry, clips, isAdd, isEditItem, ALL_FX);
    if (!subject) continue;
    clips = subject.clips;
    for (const [key, value] of Object.entries(entry.propertyOverrides ?? {})) {
      const setting = subject.settings.find((candidate) => candidate.key === key);
      if (setting?.accepts(value)) continue;
      return setting
        ? `${where}"${key}" of ${subject.name} must be ${setting.takes}.`
        : `${where}${subject.name} has no setting "${key}". It has: ${subject.settings.map((known) => `${known.key} (${known.takes})`).join(', ')}.`;
    }
  }
  return null;
}
