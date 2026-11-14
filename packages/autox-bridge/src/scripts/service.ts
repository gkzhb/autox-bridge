import type { TargetSelection, DeviceAction } from '../types.js';
import { errorMessage } from '../errors.js';
import { compileScript, validateScriptTemplate } from './compile.js';
import { discoverScripts, MAX_SCRIPT_BYTES, readScriptFile, resolveScript } from './registry.js';

/** Shared offline discovery/compilation for CLI and MCP. Never execute host JavaScript. */
export async function listScripts(query?: string) {
  const registry = await discoverScripts();
  const filter = query?.toLowerCase();
  return { root: registry.root, scripts: registry.scripts
    .filter(item => !filter || `${item.manifest.name} ${item.manifest.description}`.toLowerCase().includes(filter))
    .map(item => ({ name: item.manifest.name, description: item.manifest.description, directory: item.directory,
      valid: !registry.diagnostics.some(issue => issue.name === item.manifest.name) })), diagnostics: registry.diagnostics };
}
export async function showScript(name: string) { return resolveScript(await discoverScripts(), name); }
export async function validateScripts() {
  const registry = await discoverScripts();
  for (const script of registry.scripts) {
    try { validateScriptTemplate(script, await readScriptFile(registry.root, script.entryPath, MAX_SCRIPT_BYTES)); }
    catch (error) { registry.diagnostics.push({ name: script.manifest.name, directory: script.directory, error: errorMessage(error) }); }
  }
  return { root: registry.root, ok: registry.diagnostics.length === 0, checked: registry.scripts.length, diagnostics: registry.diagnostics };
}
export async function namedScriptAction(operation: 'run' | 'rerun' | 'stop', name: string, input: unknown, selection: TargetSelection): Promise<DeviceAction> {
  const registry = await discoverScripts();
  const script = resolveScript(registry, name);
  if (operation === 'stop') return { action: 'stop', id: script.id, ...selection };
  const compiled = await compileScript(registry.root, script, input);
  return { action: operation, ...compiled, ...selection };
}
