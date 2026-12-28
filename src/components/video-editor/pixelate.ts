/** Use the same grid in preview and export. Never sample at full resolution. */
export function pixelGrid(width: number, height: number, strength: number) {
	const cell = Math.max(2, Number.isFinite(strength) ? strength : 20);
	return {
		columns: Math.max(1, Math.floor(width / cell)),
		rows: Math.max(1, Math.floor(height / cell)),
	};
}

export function samplePixelGrid(
	buffer: HTMLCanvasElement,
	source: HTMLCanvasElement,
	x: number,
	y: number,
	width: number,
	height: number,
	strength: number,
) {
	const { columns, rows } = pixelGrid(width, height, strength);
	if (buffer.width !== columns) buffer.width = columns;
	if (buffer.height !== rows) buffer.height = rows;
	const small = buffer.getContext("2d");
	if (!small) return false;
	small.clearRect(0, 0, columns, rows);
	small.drawImage(source, x, y, width, height, 0, 0, columns, rows);
	return true;
}
