// detectWriteTargets — conservative shell-write detection. Pure (no store), fast.
// Asserts the real write vectors are caught, that quoted `>` is NOT a redirect,
// and that out-of-repo / fd / /dev paths are ignored.
import { detectWriteTargets } from "../lib/bash-targets.mjs";

// Drive-prefixed root on Windows: path.resolve("/repo", x) prefixes the current
// drive there, which would put every resolved path "outside" a bare "/repo".
const ROOT = process.platform === "win32" ? "C:/repo" : "/repo";
let ok = true;
const eq = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
const t = (cmd, expected) => {
  const got = detectWriteTargets(cmd, ROOT).sort();
  const want = expected.slice().sort();
  const pass = eq(got, want);
  if (!pass) ok = false;
  console.log(`  ${pass ? "✓" : "✗"} ${cmd}\n      got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
};

// true positives
t("echo hi > config.json", ["config.json"]);
t("cat x >> logs/app.log", ["logs/app.log"]);
t("build 2> err.txt", ["err.txt"]);
t("sed -i 's/a/b/g' src/app.js", ["src/app.js"]);
t("sed -i '' 's/a/b/' src/app.js", ["src/app.js"]); // BSD/macOS form
t("cp dist/a.js dist/b.js", ["dist/b.js"]);
t("mv old.txt sub/new.txt", ["sub/new.txt"]);
t("touch a.txt b.txt", ["a.txt", "b.txt"]);
t("cmd | tee -a out.log", ["out.log"]);
t("sed -i -e 1d file.txt", ["file.txt"]); // -e: the script is the flag's arg, not a file
t("sed -i d notes.log", ["notes.log"]); // no -e: first positional is the script, dropped

// PowerShell write vectors (Windows agents route shell work through the
// PowerShell tool — same guard, same detector)
t("Set-Content src/config.json 'x'", ["src/config.json"]);
t('"text" | Out-File -FilePath notes.md', ["notes.md"]);
t('Add-Content -Path readme.md "line"', ["readme.md"]);
t('echo x > "my file.txt"', ["my file.txt"]); // quoted target with a space

// false-positive guards
t("cat <<EOF > out.txt\nrm > evil.txt\nEOF", ["out.txt"]); // heredoc body is data, not commands
t("sed -i p config.json", ["config.json"]); // 'p' is a sed script, not a file
t('echo "use > inside a string" hello', []); // quoted > is literal
t('git commit -m "fix > the bug"', []); // commit message, not a redirect
t("ls -la && grep foo src/app.js", []); // read-only
t("cmd > /dev/null 2>&1", []); // /dev/null + fd dup
t("echo x > ../outside.txt", []); // escapes the repo
t("echo x > /etc/hosts", []); // absolute, outside repo
t("node x.mjs > $null", []); // PowerShell null sink, not a file
t("script > nul", []); // cmd.exe null sink
t("echo x > $env:TEMP/out.txt", []); // unexpandable variable — skip, never claim
t('echo "use Set-Content x.json for this"', []); // cmdlet named in prose

// a newline ends a command: the next line's words are not files it writes
t("sed -i 's/a/b/' lib.js\ncat row.js", ["lib.js"]);
t("touch a.txt\r\nnpm test", ["a.txt"]);
t("cp a.txt b.txt\npython run.py", ["b.txt"]); // the real destination used to be lost
t("Get-Date | Out-File -Append\nGet-Content x.md", []); // no target named on that line
t("cp a.txt \\\n  b.txt", ["b.txt"]); // continued line
t("Set-Content `\n  -Path notes.md 'x'", ["notes.md"]); // continued line, PowerShell
t("echo 'one\ntwo' > out.txt", ["out.txt"]); // a newline inside quotes is text

// a literal cd moves the relative targets after it...
t("cd ../other && echo x > sheet.py", []);
t(`cd ${ROOT}/src && echo x > out.txt`, ["src/out.txt"]);
t("cd src || exit 1\nsed -i 's/a/b/' app.js", ["src/app.js"]);
t("cd src && touch a.txt && cd .. && touch b.txt", ["src/a.txt", "b.txt"]);
t("(cd src && touch a.txt); touch b.txt", ["src/a.txt", "b.txt"]); // a subshell's cd ends with it
t("Set-Location -LiteralPath 'src'; Set-Content a.txt 'x'", ["src/a.txt"]);
if (process.platform === "win32") t("cd /c/repo/src && touch a.txt", ["src/a.txt"]); // Git Bash path
t("echo cd src; touch a.txt", ["a.txt"]); // not a command here
// ...and one that cannot be followed drops them, but never an absolute target
t('cd "$DIR" && touch a.txt', []);
t("cd - && touch a.txt", []);
t("cd $(git rev-parse --show-toplevel) && touch a.txt", []);
t("test -d src || cd lib; touch a.txt", []); // may or may not have run
t(`cd "$DIR" && echo x > ${ROOT}/a.txt`, ["a.txt"]);

// cwd resolution: relative target in a subdir maps to the subdir's repo path
{
  const got = detectWriteTargets("echo x > out.txt", ROOT, ROOT + "/src");
  const pass = got.length === 1 && got[0] === "src/out.txt";
  if (!pass) ok = false;
  console.log(`  ${pass ? "✓" : "✗"} cwd-relative resolve\n      got=${JSON.stringify(got)} want=["src/out.txt"]`);
}

console.log(ok ? "PASS ✅" : "FAIL ❌");
process.exit(ok ? 0 : 1);
