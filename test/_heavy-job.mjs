// A stand-in for a heavy command: logs when it starts and ends, so the test can
// see what overlapped. args: <journal> <ms | path of a file to wait for> [exit code]
import { appendFileSync, existsSync } from "node:fs";

const [journal, until, code = "0"] = process.argv.slice(2);
appendFileSync(journal, `start ${process.pid}\n`);
console.log(`job ran in ${process.pid}`);
const end = () => {
  appendFileSync(journal, `end ${process.pid}\n`);
  process.exit(Number(code));
};
if (/^\d+$/.test(until)) setTimeout(end, Number(until));
else setInterval(() => existsSync(until) && end(), 25);
