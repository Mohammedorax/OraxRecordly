export const SHORTCUT_ACTIONS = [
	"addZoom",
	"splitClip",
	"addAnnotation",
	"addKeyframe",
	"deleteSelected",
	"playPause",
] as const;

export type ShortcutAction = (typeof SHORTCUT_ACTIONS)[number];

export interface ShortcutBinding {
	key: string;
	/** Maps to Cmd on macOS, Ctrl on Windows/Linux */
	ctrl?: boolean;
	shift?: boolean;
	alt?: boolean;
}

export type ShortcutsConfig = Record<ShortcutAction, ShortcutBinding>;

export interface FixedShortcut {
	label: string;
	display: string;
	bindings: ShortcutBinding[];
}

export const OPEN_EXPORT: ShortcutBinding = { key: "e", ctrl: true };

export function isExportShortcut(event: KeyboardEvent, isMac: boolean, config: ShortcutsConfig) {
	if (
		event.defaultPrevented ||
		event.isComposing ||
		event.repeat ||
		event.altKey ||
		event.shiftKey ||
		event.ctrlKey === event.metaKey
	)
		return false;
	if (!(isMac ? event.metaKey : event.ctrlKey)) return false;
	if (event.key.toLowerCase() !== "e" && event.code !== "KeyE") return false;
	// Existing custom bindings take precedence, including non-Latin layouts.
	return !Object.values(config).some(
		(binding) => matchesShortcut(event, binding, isMac) || bindingsEqual(binding, OPEN_EXPORT),
	);
}

export const FIXED_SHORTCUTS: FixedShortcut[] = [
	{ label: "Open Export", display: "Ctrl + E", bindings: [OPEN_EXPORT] },
	{ label: "Cycle Annotations Forward", display: "Tab", bindings: [{ key: "tab" }] },
	{
		label: "Cycle Annotations Backward",
		display: "Shift + Tab",
		bindings: [{ key: "tab", shift: true }],
	},
	{
		label: "Delete Selected (alt)",
		display: "Del / ⌫",
		bindings: [{ key: "delete" }, { key: "backspace" }],
	},
	{ label: "Pan Timeline", display: "Shift + Scroll", bindings: [] },
	{ label: "Zoom Timeline", display: "Ctrl + Scroll", bindings: [] },
];

export type ShortcutConflict =
	| { type: "configurable"; action: ShortcutAction }
	| { type: "fixed"; label: string };

export function bindingsEqual(a: ShortcutBinding, b: ShortcutBinding): boolean {
	return (
		a.key.toLowerCase() === b.key.toLowerCase() &&
		!!a.ctrl === !!b.ctrl &&
		!!a.shift === !!b.shift &&
		!!a.alt === !!b.alt
	);
}

export function findConflict(
	binding: ShortcutBinding,
	forAction: ShortcutAction,
	config: ShortcutsConfig,
): ShortcutConflict | null {
	for (const fixed of FIXED_SHORTCUTS) {
		if (fixed.bindings.some((b) => bindingsEqual(b, binding))) {
			return { type: "fixed", label: fixed.label };
		}
	}
	for (const action of SHORTCUT_ACTIONS) {
		if (action !== forAction && bindingsEqual(config[action], binding)) {
			return { type: "configurable", action };
		}
	}
	return null;
}

export const DEFAULT_SHORTCUTS: ShortcutsConfig = {
	addZoom: { key: "z" },
	splitClip: { key: "c" },
	addAnnotation: { key: "a" },
	addKeyframe: { key: "f" },
	deleteSelected: { key: "d", ctrl: true },
	playPause: { key: " " },
};

export const SHORTCUT_LABELS: Record<ShortcutAction, string> = {
	addZoom: "Add Zoom",
	splitClip: "Split Clip",
	addAnnotation: "Add Annotation",
	addKeyframe: "Add Keyframe",
	deleteSelected: "Delete Selected",
	playPause: "Play / Pause",
};

export function matchesShortcut(
	e: KeyboardEvent,
	binding: ShortcutBinding,
	isMacPlatform: boolean,
): boolean {
	if (e.key.toLowerCase() !== binding.key.toLowerCase()) return false;

	const primaryMod = isMacPlatform ? e.metaKey : e.ctrlKey;
	if (primaryMod !== !!binding.ctrl) return false;
	if (e.shiftKey !== !!binding.shift) return false;
	if (e.altKey !== !!binding.alt) return false;

	return true;
}

const KEY_LABELS: Record<string, string> = {
	" ": "Space",
	delete: "Del",
	backspace: "⌫",
	escape: "Esc",
	arrowup: "↑",
	arrowdown: "↓",
	arrowleft: "←",
	arrowright: "→",
};

export function formatBinding(binding: ShortcutBinding, isMac: boolean): string {
	const parts: string[] = [];
	if (binding.ctrl) parts.push(isMac ? "⌘" : "Ctrl");
	if (binding.shift) parts.push(isMac ? "⇧" : "Shift");
	if (binding.alt) parts.push(isMac ? "⌥" : "Alt");
	parts.push(KEY_LABELS[binding.key] ?? binding.key.toUpperCase());
	return parts.join(" + ");
}

/**
 * Mirrors `SCREENSHOT_DEFAULT_SHORTCUT` in
 * `electron/ipc/settings/screenshotPreferencesStore.ts`. That module lives in
 * the main process and cannot be imported into the renderer bundle, so the
 * value is duplicated here and has to be kept in sync deliberately.
 */
export const DEFAULT_SCREENSHOT_SHORTCUT = "CommandOrControl+Alt+A";

/**
 * Renders an Electron accelerator (`CommandOrControl+Alt+A`) the same way
 * `formatBinding` renders in-app bindings, so the shortcuts dialog can present
 * the system-wide screenshot hotkey alongside the rebindable ones.
 */
export function formatAccelerator(accelerator: string, isMac: boolean): string {
	return accelerator
		.split("+")
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) => {
			switch (part.toLowerCase()) {
				case "commandorcontrol":
				case "cmdorctrl":
				case "command":
				case "cmd":
				case "super":
				case "meta":
					return isMac ? "⌘" : "Ctrl";
				case "control":
				case "ctrl":
					return "Ctrl";
				case "alt":
				case "option":
					return isMac ? "⌥" : "Alt";
				case "shift":
					return isMac ? "⇧" : "Shift";
				default:
					return (
						KEY_LABELS[part.toLowerCase()] ??
						(part.length === 1 ? part.toUpperCase() : part)
					);
			}
		})
		.join(" + ");
}

export function mergeWithDefaults(partial: Partial<ShortcutsConfig>): ShortcutsConfig {
	const merged = { ...DEFAULT_SHORTCUTS };
	for (const action of SHORTCUT_ACTIONS) {
		if (partial[action]) {
			merged[action] = partial[action] as ShortcutBinding;
		}
	}
	return merged;
}
