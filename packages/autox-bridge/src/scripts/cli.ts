import type { Command } from 'commander';
import type { BridgeAction, TargetSelection } from '../types.js';
import { parseScriptInput } from './compile.js';
import { listScripts, showScript, validateScripts, namedScriptAction } from './service.js';

interface NamedScriptOptions extends TargetSelection { input: string }
export function registerScriptCommands(program: Command, print: (value: unknown) => void, action: (input: BridgeAction) => Promise<void>) {
  const scripts = program.command('scripts').description('Discover and run user-configured AutoX scripts (one directory level)');
  scripts.command('list').description('List local manifest metadata and diagnostics without contacting bridge')
    .option('--query <text>', 'Filter by name or description')
    .action(async (options: { query?: string }) => {
      print(await listScripts(options.query));
    });
  scripts.command('show <name>').description('Show a local manifest, paths and stable script identity (not source)')
    .action(async (name: string) => print(await showScript(name)));
  scripts.command('validate').description('Validate local manifests, files and input templates; never execute')
    .action(async () => {
      const result = await validateScripts();
      print(result);
      if (!result.ok) process.exitCode = 1;
    });
  const target = (command: Command) => command.option('-d, --device <id-or-name>', 'Target device ID or unique name')
    .option('-a, --all', 'Explicitly target all attached devices');
  for (const operation of ['run', 'rerun', 'x'] as const) {
    const parent = operation === 'x' ? program : scripts;
    target(parent.command(`${operation} <name>`).description(operation === 'x' ? 'Shorthand for scripts run <name>' : `${operation} a user-configured AutoX script`))
      .option('--input <json>', 'Input object validated against manifest parameters', '{}')
      .action(async (name: string, options: NamedScriptOptions) => {
        const input = parseScriptInput(options.input);
        await action(await namedScriptAction(operation === 'rerun' ? 'rerun' : 'run', name, input, { device: options.device, all: options.all ?? false }));
      });
  }
  target(scripts.command('stop <name>').description('Stop a registered script by its stable identity'))
    .action(async (name: string, options: TargetSelection) => {
      await action(await namedScriptAction('stop', name, {}, { device: options.device, all: options.all ?? false }));
    });
}
