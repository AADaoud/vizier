import { SLASH_COMMANDS } from './slashCommands';
import { categoryEnabled, type ToggleableCategory } from './categories';
import { hasHandler } from './registry';

/**
 * Where a parsed slash command goes: its handler, or the agent as free text
 * when the command is unknown or its group is switched off.
 */
export function routeSlash(id: string, modules: Record<ToggleableCategory, boolean>): 'dispatch' | 'agent' {
	if (!hasHandler(id)) return 'agent';
	const cmd = SLASH_COMMANDS.find(c => c.id === id);
	if (cmd && !categoryEnabled(cmd.category, modules)) return 'agent';
	return 'dispatch';
}
