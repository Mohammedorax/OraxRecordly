import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.tsx";
import { getInitialLocale, I18nProvider } from "./contexts/I18nContext.tsx";
import { ThemeProvider } from "./contexts/ThemeContext.tsx";
import { getLocaleDirection } from "./i18n/config";
import { installPreloadBridgeGuard } from "./lib/preloadBridgeGuard";
import { registerSmokeRoot } from "./lib/smokeExportShutdown";
import "./index.css";

// A renderer can come up without the preload bridge (Electron's sandbox
// bootstrap occasionally fails); without this the app dies on its first
// settings read and only shows the generic error screen.
installPreloadBridgeGuard();

document.documentElement.dataset.platform = /mac/i.test(navigator.platform) ? "macos" : "other";

// Seed <html lang> / <html dir> from the persisted language before the first
// React render, so an RTL locale never flashes a left-to-right layout.
const initialLocale = getInitialLocale();
document.documentElement.lang = initialLocale;
document.documentElement.dir = getLocaleDirection(initialLocale);

const root = ReactDOM.createRoot(document.getElementById("root")!);
if (new URLSearchParams(window.location.search).get("smokeExport") === "1") {
	registerSmokeRoot(() => root.unmount());
} else if (new URLSearchParams(window.location.search).get("windowType") === "editor") {
	// A native close does not unmount React. Release the video sources and
	// Pixi ticker before Chromium tears down the GPU channel. A cancelled
	// close never reaches pagehide. Cached pages must remain resumable.
	window.addEventListener("pagehide", (event) => {
		if (!event.persisted) root.unmount();
	});
}
root.render(
	<React.StrictMode>
		<ThemeProvider>
			<I18nProvider>
				<App />
			</I18nProvider>
		</ThemeProvider>
	</React.StrictMode>,
);
