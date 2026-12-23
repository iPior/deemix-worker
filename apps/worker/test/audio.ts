export function audio(format: number) {
	const bytes = Buffer.alloc(512);
	if (format === 9) {
		bytes.write("fLaC");
		bytes.writeUInt32BE(0x80000022, 4);
		bytes.writeUInt16BE(0xfff8, 42);
	} else bytes.writeUInt32BE(format === 1 ? 0xfffb9000 : 0xfffbe000);
	return bytes;
}
