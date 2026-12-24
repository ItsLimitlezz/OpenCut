import { HandheldInputHost } from './dialogs/HandheldInputHost';
import { useGamepad } from './gamepad/useGamepad';
import { routePadEvent } from './padRouter';
import './handheld.css';
import './handheld-embed.css';

/** Input for every handheld screen, project list included. App renders it once, after the screen itself. */
export function HandheldRoot() {
  useGamepad(routePadEvent);
  return <HandheldInputHost />;
}
