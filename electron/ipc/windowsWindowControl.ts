import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { HIDDEN_WINDOW_OPTIONS } from "../childProcess";
import type { SelectedSource, WindowBounds } from "./types";
import { getScreen, parseWindowId } from "./utils";
import { convertPhysicalBoundsToDip } from "./windowsCaptureSelection";

const execFileAsync = promisify(execFile);

/**
 * PowerShell that restores the selected window only when it could not be
 * captured otherwise.
 *
 * Windows Graphics Capture reads a window's own content, so an occluded window
 * records perfectly well. Raising it unconditionally therefore only had one
 * effect: yanking focus away from whatever the user was doing the moment a
 * recording started. The window is raised only when it is minimized or hidden,
 * where capture would otherwise produce nothing.
 */
export function buildWindowsWindowForwardScript(): string {
	return [
		'Add-Type -TypeDefinition @"',
		"using System; using System.Runtime.InteropServices;",
		"public static class RecordlyForegroundWindow {",
		'  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);',
		'  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
		'  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
		'  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
		"}",
		'"@',
		"$handle = [IntPtr][Int64]$env:RECORDLY_WINDOW_ID",
		"$needsRaise = $false",
		"if ([RecordlyForegroundWindow]::IsIconic($handle)) {",
		"  [RecordlyForegroundWindow]::ShowWindowAsync($handle, 9) | Out-Null",
		"  $needsRaise = $true",
		"} elseif (-not [RecordlyForegroundWindow]::IsWindowVisible($handle)) {",
		"  [RecordlyForegroundWindow]::ShowWindowAsync($handle, 5) | Out-Null",
		"  $needsRaise = $true",
		"}",
		"if ($needsRaise) { [RecordlyForegroundWindow]::SetForegroundWindow($handle) | Out-Null }",
	].join("\n");
}

export async function bringWindowsWindowForward(windowId: number): Promise<void> {
	await execFileAsync(
		"powershell.exe",
		["-NoProfile", "-Command", buildWindowsWindowForwardScript()],
		{
			...HIDDEN_WINDOW_OPTIONS,
			timeout: 5000,
			env: { ...process.env, RECORDLY_WINDOW_ID: String(windowId) },
		},
	);
}

function buildBoundsScript(repeat: boolean) {
	return [
		"$windowId = $env:RECORDLY_WINDOW_ID",
		"$windowTitle = $env:RECORDLY_WINDOW_TITLE",
		'Add-Type -TypeDefinition @"',
		"using System;",
		"using System.Runtime.InteropServices;",
		"public static class RecordlyWindowBounds {",
		"  [StructLayout(LayoutKind.Sequential)]",
		"  public struct RECT {",
		"    public int Left;",
		"    public int Top;",
		"    public int Right;",
		"    public int Bottom;",
		"  }",
		'  [DllImport("user32.dll")]',
		"  [return: MarshalAs(UnmanagedType.Bool)]",
		"  public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);",
		'  [DllImport("dwmapi.dll")]',
		"  public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out RECT rect, int size);",
		'  [DllImport("user32.dll")]',
		"  public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpiContext);",
		"  public static void Report(IntPtr hwnd, bool repeat) {",
		"    SetThreadDpiAwarenessContext(new IntPtr(-4));",
		"    RECT r;",
		"    int size = Marshal.SizeOf(typeof(RECT));",
		'    while (!repeat || Console.ReadLine() == "probe") {',
		"      if (DwmGetWindowAttribute(hwnd, 9, out r, size) != 0 && !GetWindowRect(hwnd, out r)) return;",
		String.raw`      Console.WriteLine(String.Format(System.Globalization.CultureInfo.InvariantCulture, "{{\"x\":{0},\"y\":{1},\"width\":{2},\"height\":{3}}}", r.Left, r.Top, r.Right-r.Left, r.Bottom-r.Top));`,
		"      if (!repeat) return;",
		"    }",
		"  }",
		"}",
		'"@',
		"$handle = [Int64]0",
		"if ($windowId) { $handle = [Int64]$windowId }",
		"$escapedWindowTitle = if ($windowTitle) { [WildcardPattern]::Escape($windowTitle) } else { $null }",
		"if ($handle -le 0 -and $windowTitle) {",
		'  $matchingProcess = Get-Process | Where-Object { $_.MainWindowTitle -eq $windowTitle -or ($escapedWindowTitle -and $_.MainWindowTitle -like "*$escapedWindowTitle*") } | Select-Object -First 1',
		"  if ($matchingProcess) { $handle = $matchingProcess.MainWindowHandle.ToInt64() }",
		"}",
		"if ($handle -le 0) { exit 1 }",
		`[RecordlyWindowBounds]::Report([IntPtr]$handle, $${repeat})`,
	].join("\n");
}

export async function resolveWindowsWindowBounds(
	source: SelectedSource,
): Promise<WindowBounds | null> {
	const windowId = parseWindowId(source.id);
	const windowTitle =
		typeof source.windowTitle === "string" ? source.windowTitle.trim() : source.name.trim();

	if (!windowId && !windowTitle) return null;

	try {
		const { stdout } = await execFileAsync(
			"powershell.exe",
			["-NoProfile", "-Command", buildBoundsScript(false)],
			{
				...HIDDEN_WINDOW_OPTIONS,
				timeout: 5000,
				env: {
					...process.env,
					RECORDLY_WINDOW_ID: String(windowId ?? ""),
					RECORDLY_WINDOW_TITLE: windowTitle,
				},
			},
		);
		return parseBounds(stdout);
	} catch {
		return null;
	}
}

function parseBounds(stdout: string): WindowBounds | null {
	try {
		const bounds = JSON.parse(stdout) as WindowBounds;
		if (
			!bounds ||
			![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) ||
			bounds.width <= 0 ||
			bounds.height <= 0
		)
			return null;

		const electronScreen = getScreen();
		return typeof electronScreen.screenToDipPoint === "function"
			? convertPhysicalBoundsToDip(bounds, (point) => electronScreen.screenToDipPoint(point))
			: bounds;
	} catch {
		return null;
	}
}

// One fixed HWND per helper. stdin only accepts a literal trigger, never code or titles.
function startBoundsWorker(windowId: number) {
	const child = spawn(
		"powershell.exe",
		["-NoProfile", "-NonInteractive", "-Command", buildBoundsScript(true)],
		{
			...HIDDEN_WINDOW_OPTIONS,
			env: {
				...process.env,
				RECORDLY_WINDOW_ID: String(windowId),
				RECORDLY_WINDOW_TITLE: "",
			},
			stdio: ["pipe", "pipe", "ignore"],
		},
	);
	let pending: ((bounds: WindowBounds | null) => void) | null = null;
	let closed = false;
	let ready = false;
	let warmTimeout = false;
	function stop() {
		if (closed) return;
		closed = true;
		pending?.(null);
		if (child.exitCode === null && child.signalCode === null) child.kill();
	}
	child.on("error", stop);
	child.once("exit", stop);
	child.stdin.on("error", stop);
	child.stdout.on("error", stop);
	const lines = createInterface({ input: child.stdout });
	lines.on("error", stop);
	lines.on("line", (line) => pending?.(parseBounds(line)));

	return {
		windowId,
		stop,
		get warmTimeout() {
			return warmTimeout;
		},
		get closed() {
			return closed;
		},
		read() {
			return new Promise<WindowBounds | null>((resolve) => {
				if (closed || pending) return resolve(null);
				// Compilation needs a longer startup allowance than a live HWND query.
				const timeout = setTimeout(
					() => {
						warmTimeout = ready;
						stop();
					},
					ready ? 500 : 5000,
				);
				pending = (result) => {
					clearTimeout(timeout);
					pending = null;
					if (result) ready = true;
					resolve(result);
				};
				child.stdin.write("probe\n");
			});
		},
	};
}

export function createWindowsBoundsProbe() {
	let worker: ReturnType<typeof startBoundsWorker> | undefined;
	function stop() {
		worker?.stop();
		worker = undefined;
	}
	return {
		stop,
		get warmTimeout() {
			return worker?.warmTimeout === true;
		},
		async read(source: SelectedSource) {
			const id = parseWindowId(source.id);
			if (worker?.windowId !== id || worker?.closed) stop();
			// Keep title-based lookup dynamic for sources without a stable HWND.
			if (!id) return resolveWindowsWindowBounds(source);
			try {
				worker ??= startBoundsWorker(id);
				return await worker.read();
			} catch {
				stop();
				return null;
			}
		},
	};
}
