import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DEFAULT_EDITOR_PREFERENCES } from "../editorPreferences";
import { useExportSettings } from "../export/useExportSettings";
import { useAppearanceState } from "../state/useAppearanceState";
import { useProjectState } from "../state/useProjectState";
import { useTimelineState } from "../state/useTimelineState";
import { useProjectSnapshotModel } from "./useProjectSnapshotModel";

describe("project cursor presentation", () => {
  it.each([
    { preference: true, override: false, expected: false },
    { preference: true, override: null, expected: true },
    { preference: false, override: null, expected: false },
  ])("persists the visible cursor state for %o", ({ preference, override, expected }) => {
    function Snapshot() {
      const prefs = { ...DEFAULT_EDITOR_PREFERENCES, showCursor: preference };
      const appearance = useAppearanceState(prefs);
      const snapshot = useProjectSnapshotModel({
        t: (key) => key,
        project: useProjectState(),
        appearance,
        effectiveShowCursor: override ?? appearance.showCursor,
        timeline: useTimelineState(),
        exportSettings: useExportSettings(prefs, [], []),
        aspectRatio: "16:9",
        projectNameInputRef: { current: null },
        projectSaveDialogInputRef: { current: null },
      });
      return String(snapshot.currentPersistedEditorState.showCursor);
    }
    expect(renderToStaticMarkup(createElement(Snapshot))).toBe(String(expected));
  });
});
