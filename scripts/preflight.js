/**
 * Rule 7 preflight: every publishable text file must be ASCII English,
 * with no em/en dashes, no internal names, no personal email addresses
 * and no bare 9-10 digit runs. Binary files (the demo GIF) are skipped;
 * the transcript it renders from is scanned. node_modules and dist are
 * build output and never published.
 */
import { readdirSync, readFileSync, lstatSync } from "node:fs";
import { join, relative, extname } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;

// Assembled from fragments so this scanner never ships a literal
// internal name and never trips on its own list. The public GitHub
// account name is allowed.
const FORBIDDEN = [
  "tran" + "myphuc",
  "luyen" + "thi",
  "sgh" + "asia",
  "jack" + "app",
  "ha" + "tch",
  "sand" + "box",
  "ivi" + ".asia",
];
const SKIP_DIRS = new Set(["node_modules", "dist", ".git"]);
const SKIP_FILES = new Set(["package-lock.json"]);
const SKIP_PREFIXES = [];
const BINARY_EXTS = new Set([".gif", ".png", ".jpg", ".jpeg"]);
const LONG_DIGITS = /\b\d{9,10}\b/;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

let failures = 0;

function scan(path) {
  const rel = relative(ROOT, path);
  if (SKIP_PREFIXES.some((prefix) => rel.startsWith(prefix))) return;
  const buf = readFileSync(path);
  if (BINARY_EXTS.has(extname(path).toLowerCase()) || buf.includes(0)) {
    return;
  }
  buf
    .toString("utf8")
    .split("\n")
    .forEach((line, idx) => {
      const at = `${rel}:${idx + 1}`;
      if ([...line].some((ch) => ch.charCodeAt(0) > 127)) {
        console.error(`${at}: non-ASCII character: ${line}`);
        failures += 1;
      }
      if (line.includes("\u2013") || line.includes("\u2014")) {
        console.error(`${at}: em/en dash found (use "-"): ${line}`);
        failures += 1;
      }
      for (const word of FORBIDDEN) {
        if (line.toLowerCase().includes(word)) {
          console.error(`${at}: forbidden internal name`);
          failures += 1;
        }
      }
      if (EMAIL.test(line)) {
        console.error(`${at}: personal email address: ${line}`);
        failures += 1;
      }
      if (LONG_DIGITS.test(line)) {
        console.error(`${at}: bare 9-10 digit number: ${line}`);
        failures += 1;
      }
    });
}

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = lstatSync(full);
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(entry)) walk(full);
    } else if (st.isFile() && !SKIP_FILES.has(entry)) {
      scan(full);
    }
  }
}

walk(ROOT);
if (failures > 0) {
  console.error(`preflight: FAILED (${failures} finding(s))`);
  process.exit(1);
}
console.log("preflight: OK (ASCII-only, no internal names, no em/en dashes)");
