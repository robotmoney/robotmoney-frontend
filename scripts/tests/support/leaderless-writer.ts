// A process whose first thread ends while a second one keeps writing the file
// named in argv (house-seat-workspace-driver.ts; issue 1971). Its /proc state
// reads `Z (zombie)`, though it is alive. Linux only.
import { dlopen } from "bun:ffi";

const loop = `const { writeFileSync } = require("node:fs"); for (;;) { writeFileSync(${JSON.stringify(process.argv[2])}, "x"); Bun.sleepSync(20); }`;
new Worker(URL.createObjectURL(new Blob([loop])));
await Bun.sleep(300);
const libc = dlopen("libc.so.6", { syscall: { args: ["i64", "i64"], returns: "i64" } });
libc.symbols.syscall(process.arch === "arm64" ? 93 : 60, 0); // exit(2): this thread only
