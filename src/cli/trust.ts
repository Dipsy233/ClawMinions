import { resolve } from 'node:path';
import { stdout } from 'node:process';
import { readWorkspaceTrust, setWorkspaceTrust, type WorkspaceTrustOptions } from '../config/index.js';

const trustHelp = `Usage: clawminions trust [--allow|--revoke] [--workspace path]

Without --allow or --revoke, only show local workspace approval status.
--allow approves project plugins and MCP transports to run with host permissions.
--revoke blocks future loads; close existing sessions/restart to release already loaded resources.
`;

export interface TrustCommandOptions extends WorkspaceTrustOptions {
  cwd?: string;
  write?: (text: string) => void;
}

/** This command does not open a backend, load .env files, or evaluate project extensions. */
export async function runCliTrust(args: string[], options: TrustCommandOptions = {}): Promise<number> {
  const write = options.write ?? ((text: string) => { stdout.write(text); });
  if (args.includes('--help') || args.includes('-h')) { write(trustHelp); return 0; }
  let workspace = options.cwd ?? process.cwd();
  let action: 'allow' | 'revoke' | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--allow' || arg === '--revoke') {
      if (action) throw new Error('trust accepts only one of --allow or --revoke');
      action = arg === '--allow' ? 'allow' : 'revoke';
    } else if (arg === '--workspace' || arg.startsWith('--workspace=')) {
      const value = arg === '--workspace' ? args[++i] : arg.slice('--workspace='.length);
      if (!value?.trim() || value.startsWith('--')) throw new Error('--workspace requires a path');
      workspace = resolve(options.cwd ?? process.cwd(), value);
    } else {
      throw new Error(`Unknown trust argument: ${arg}`);
    }
  }
  const state = action
    ? await setWorkspaceTrust(workspace, action === 'allow', options)
    : await readWorkspaceTrust(workspace, options);
  write(`Workspace: ${state.workspace}\nProject extensions: ${state.trusted ? 'trusted' : 'not trusted'}\n`);
  if (state.trustFile) write(`Local approval record: ${state.trustFile}\n`);
  if (action === 'allow') write('Project plugins and MCP transports may now execute with host permissions. Reload/restart to apply.\n');
  else if (action === 'revoke') write('Future loads are blocked. Close existing sessions/restart to release already loaded resources.\n');
  else if (!state.trusted) {
    write(state.trustFile
      ? 'Review project extensions, then explicitly approve with: clawminions trust --allow --workspace <path>\n'
      : 'Local approval storage is unavailable for this workspace. Select the actual project directory; the approval store must remain outside it.\n');
  }
  return 0;
}
