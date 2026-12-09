// Copies the bundled terminal fonts into the built web folder.
//
// config/settings.json names each bundled font's stylesheets as
// fonts/<package>/<file>.css. Each comes from the @fontsource/<package>
// npm package, together with the woff2 files it points to. Browsers that
// run the app all read woff2, so the woff fallbacks are left out.
//
// Runs after vite build, which empties dist/web. A stylesheet or font file
// that can't be found fails the build.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const settings = JSON.parse(fs.readFileSync(path.join(appRoot, "config", "settings.json"), "utf8"));
const webDir = path.join(appRoot, "dist", "web");

let copied = 0;
for (const font of settings.terminal.fonts) {
  for (const sheet of font.stylesheets ?? []) {
    const [, pkg, file] = sheet.split("/");
    const source = path.join(appRoot, "node_modules", "@fontsource", pkg);
    const target = path.join(webDir, "fonts", pkg);
    const css = fs.readFileSync(path.join(source, file), "utf8");
    fs.mkdirSync(path.join(target, "files"), { recursive: true });
    fs.writeFileSync(path.join(target, file), css);
    for (const [, ref] of css.matchAll(/url\(\.\/(files\/[^)]+\.woff2)\)/g)) {
      fs.copyFileSync(path.join(source, ref), path.join(target, ref));
      copied += 1;
    }
  }
}
console.log(`Copied ${copied} font files into ${path.relative(appRoot, webDir)}/fonts`);
