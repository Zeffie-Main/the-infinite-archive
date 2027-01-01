// Renders icon.svg, and icon-small.svg up to 24 px, into icon.ico, icon.png and the tray data URL in src/tray.ts.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const { chromium } = createRequire(import.meta.url)("@playwright/test");
const large = readFileSync(`${here}icon.svg`, "utf8");
const small = readFileSync(`${here}icon-small.svg`, "utf8");
const sizes = [16, 24, 32, 48, 64, 128, 256];

const browser = await chromium.launch();
const page = await browser.newPage();
const png = async (size, svg = size <= 24 ? small : large) => {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<body style="margin:0;background:transparent">${svg.replace(/width="256" height="256"/, `width="${size}" height="${size}"`)}</body>`);
  return page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
};
const images = [];
for (const size of sizes) images.push(await png(size));
const tray = await png(32, small); // Windows shows the tray icon at 16 px
const linuxIcon = await png(512);
await browser.close();

// ICO container with PNG entries (Windows Vista+).
const head = Buffer.alloc(6 + 16 * sizes.length);
head.writeUInt16LE(1, 2);
head.writeUInt16LE(sizes.length, 4);
let offset = head.length;
sizes.forEach((size, i) => {
  const at = 6 + i * 16;
  head[at] = size === 256 ? 0 : size;
  head[at + 1] = size === 256 ? 0 : size;
  head.writeUInt16LE(1, at + 4);
  head.writeUInt16LE(32, at + 6);
  head.writeUInt32LE(images[i].length, at + 8);
  head.writeUInt32LE(offset, at + 12);
  offset += images[i].length;
});
const ico = Buffer.concat([head, ...images]);
writeFileSync(`${here}icon.ico`, ico);
writeFileSync(`${here}icon.png`, linuxIcon); // the Linux AppImage icon
assert.equal(ico.readUInt16LE(4), sizes.length);
assert.ok(images.every((p) => p.subarray(1, 4).toString() === "PNG"));

const trayPath = `${here}../src/tray.ts`;
const source = readFileSync(trayPath, "utf8");
const trayData = /"data:image\/png;base64,[^"]*"/;
assert.match(source, trayData);
writeFileSync(trayPath, source.replace(trayData, `"data:image/png;base64,${tray.toString("base64")}"`));
console.log(`icon.ico: ${sizes.join(", ")} px; tray 32 px`);
