// The app is one HTML file, so tests load marked sections of its script.
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

export function section(name, exports, globals = {}) {
  const start = html.indexOf(`// <${name}>`);
  const end = html.indexOf(`// </${name}>`);
  if (start === -1 || end === -1) throw new Error(`Section ${name} not found`);
  const keys = Object.keys(globals);
  return new Function(...keys, `${html.slice(start, end)}\nreturn { ${exports.join(", ")} };`)(...keys.map((key) => globals[key]));
}
