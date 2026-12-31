import type { RunView } from '../../presentation/view/index.js';
import type { UiSkin } from '../skin/types.js';
import type { TerminalScreen } from '../term/terminal-screen.js';
import { t } from './format.js';

function windowTitle(v: RunView, skin: UiSkin): string {
  const prefix = v.status === 'waiting'
    ? t(skin, 'title.waiting')
    : v.status === 'completed'
      ? t(skin, 'title.done')
      : v.status === 'running'
        ? t(skin, 'title.running')
        : '';
  return `${prefix}ClawMinions${v.goal ? ' · ' + v.goal.slice(0, 32) : ''}`;
}

/** Both layouts publish the same status; ring only on entry into waiting. */
export function syncTerminalSignals(
  screen: TerminalScreen, v: RunView, skin: UiSkin, previous: RunView['status'],
): void {
  if (v.status !== previous && v.status === 'waiting' && skin.behavior.bellOnQuestion) screen.bell();
  if (skin.behavior.osc7501Status) {
    if (v.status === 'running') screen.setProgramStatus('working', v.goal);
    else if (v.status === 'waiting') screen.setProgramStatus('blocked', v.question?.text);
    else if (v.status === 'completed') screen.setProgramStatus('done', v.goal);
    else if (v.status === 'stopped') screen.setProgramStatus('error', v.stopReason);
  }
  if (skin.behavior.windowTitle) screen.setWindowTitle(windowTitle(v, skin));
}
