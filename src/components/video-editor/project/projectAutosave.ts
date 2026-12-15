// Rescheduling a debounce must never postpone the first dirty edit indefinitely.
export class ProjectAutosave {
	private idle?: ReturnType<typeof setTimeout>;
	private deadline?: ReturnType<typeof setTimeout>;
	private pending?: () => void;

	private flush = () => {
		const save = this.pending;
		this.cancel();
		save?.();
	};

	schedule(save: () => void) {
		this.pending = save;
		clearTimeout(this.idle);
		this.idle = setTimeout(this.flush, 750);
		this.deadline ??= setTimeout(this.flush, 15_000);
	}

	cancel() {
		clearTimeout(this.idle);
		clearTimeout(this.deadline);
		this.idle = this.deadline = this.pending = undefined;
	}
}
