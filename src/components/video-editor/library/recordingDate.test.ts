import { expect, it, vi } from "vitest";
import { formatLocaleDateTime } from "@/utils/localeFormatUtils";
import { createRecordingDateFormatter } from "./recordingDate";

it.each([
	"ar",
	"en-US",
	"ar-SA",
	"fr-FR",
	"ja-JP",
])("preserves %s recording labels including invalid dates", (locale) => {
	const format = createRecordingDateFormatter(locale);
	for (const time of [0, -1, 1710053999999, 1710054000000, 1730613600000, NaN, Infinity, 9e15]) {
		expect(format(time)).toBe(
			formatLocaleDateTime(time, locale, {
				year: "numeric",
				month: "short",
				day: "numeric",
				hour: "2-digit",
				minute: "2-digit",
			}),
		);
	}
});

it("constructs a formatter only for nonempty renders and never shares it across refreshes", () => {
	const spy = vi.fn();
	const original = Intl.DateTimeFormat;
	Intl.DateTimeFormat = new Proxy(original, {
		construct(target, args) {
			spy();
			return Reflect.construct(target, args);
		},
	});
	try {
		const format = createRecordingDateFormatter("ar");
		expect(spy).not.toHaveBeenCalled();
		for (let i = 0; i < 1000; i++) format(1700000000000 + i * 60000);
		expect(spy).toHaveBeenCalledTimes(1);
		createRecordingDateFormatter("ar")(0);
		expect(spy).toHaveBeenCalledTimes(2);
	} finally {
		Intl.DateTimeFormat = original;
	}
});
