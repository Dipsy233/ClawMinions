import { useEffect, useLayoutEffect, useRef } from 'react';
import { transport } from '../lib/transport';
import type { BridgeFrame } from '../types/bridge';

interface BridgeConnectionOptions {
  enabled: boolean;
  onFrame: (frame: BridgeFrame, isCurrent: () => boolean) => void;
  onStage?: (stage: 'ipc' | 'spawning' | 'hydrating', workspace?: string) => void;
  onWorkspace: (workspace: string) => void;
  onStderr: (line: string) => void;
  onExit: () => void;
  onError: (error: unknown) => void;
}

/** Own subscriptions and startup separately from the application's frame projection. */
export function useBridgeConnection(options: BridgeConnectionOptions) {
  const latest = useRef(options);
  useLayoutEffect(() => { latest.current = options; });
  useEffect(() => {
    if (!options.enabled) return;
    let active = true;
    const isCurrent = () => active;
    const unFrame = transport.onFrame(frame => {
      if (active) latest.current.onFrame(frame, isCurrent);
    });
    const unStderr = transport.onStderr(line => {
      if (active) latest.current.onStderr(line);
    });
    const unExit = transport.onExit(() => {
      if (active) latest.current.onExit();
    });
    void (async () => {
      try {
        latest.current.onStage?.('ipc');
        await transport.init();
        if (!active) return;
        const workspace = await transport.getDefaultWorkspace();
        if (!active) return;
        latest.current.onWorkspace(workspace);
        latest.current.onStage?.('spawning', workspace);
        await transport.startBridge(workspace);
      } catch (error) {
        if (active) latest.current.onError(error);
      }
    })();
    return () => { active = false; unFrame(); unStderr(); unExit(); };
  }, [options.enabled]);
}
