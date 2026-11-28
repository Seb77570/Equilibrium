/** Window event fired after the app settings change (the first-launch Claude
 *  command choice, the Settings page), so views that read them re-read. */
export const SETTINGS_CHANGED = 'equilibrium:settings-changed';

/** The two ways to start Claude offered at first launch. */
export const AGENT_COMMAND_SAFE = 'claude';
export const AGENT_COMMAND_SKIP_PERMISSIONS = 'claude --dangerously-skip-permissions';
