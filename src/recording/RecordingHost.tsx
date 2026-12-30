import type { ReactNode } from 'react';
import { RecordBar } from './RecordBar';
import { RecordDialog } from './RecordDialog';
import { useRecorder } from './recorder';
import { useRecording, type RecordingTarget } from './useRecording';
import { WaitingTakes } from './WaitingTakes';
import './recording.css';

/** Everything on screen that belongs to recording, except the button that starts it. */
export function RecordingHost({ target, layer: Layer }: {
  target: RecordingTarget;
  /** Wraps the window with the choices, for a layout that leads the focus of a controller. */
  layer?: (props: { children: ReactNode }) => ReactNode;
}) {
  const { isChoosing } = useRecorder();
  const { waiting, addAgain, drop, save } = useRecording(target);
  const dialog = isChoosing && <RecordDialog />;
  return <>
    {dialog && Layer ? <Layer>{dialog}</Layer> : dialog}
    <RecordBar />
    <WaitingTakes waiting={waiting} onAdd={addAgain} onSave={save} onDrop={drop} />
  </>;
}
