import { createHash } from "node:crypto";
import path from "node:path";
import type { WebContents } from "electron";

// An editor owns the generation it read, not the last one opened globally.
const opened = new WeakMap<WebContents, { path: string; hash: string }>();

function revision(project: unknown) {
	return createHash("sha256").update(JSON.stringify(project)).digest("hex");
}

export function rememberProjectRevision(
	sender: WebContents | undefined,
	file: string,
	project: unknown,
) {
	if (sender) opened.set(sender, { path: path.resolve(file), hash: revision(project) });
}

export function rememberOpenedProject(sender: WebContents, result: unknown) {
	if (!result || typeof result !== "object") return;
	if (
		"success" in result &&
		result.success &&
		"path" in result &&
		typeof result.path === "string" &&
		"project" in result
	) {
		rememberProjectRevision(sender, result.path, result.project);
	}
}

export function editorProjectPath(sender: WebContents) {
	return opened.get(sender)?.path;
}

export function forgetEditorProject(sender: WebContents) {
	opened.delete(sender);
}

export function revisionChanged(sender: WebContents, file: string, project: unknown) {
	const current = opened.get(sender);
	return current && (current.path !== path.resolve(file) || current.hash !== revision(project));
}

export function rememberEditorRename(sender: WebContents, source: string, target: string) {
	const current = opened.get(sender);
	if (current && current.path === path.resolve(source)) current.path = path.resolve(target);
}
