import { HandheldInputHost, useGamepad } from './deps';
import { routePadEvent } from './padRouter';
import './handheld.css';
import './handheld-embed.css';

/** Input for every handheld screen, project list included. App renders it once, after the screen itself. */
export function HandheldRoot() {
  useGamepad(routePadEvent);
  return <HandheldInputHost />;
}
