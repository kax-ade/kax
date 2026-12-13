import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const output = process.argv[2];
if (!output || process.argv.length !== 3) {
  console.error("Usage: node packages/client/scripts/make-kax-mechanism-study.mjs <output-directory>");
  process.exit(1);
}

// Freeze the original contour with this historical study, independent of the app icon.
const gear = "M-20.5 -76.3Q-18.8 -76.7 -18.5 -81.7L-17.7 -93.5Q-17.4 -98.5 -12.4 -98.5L12.4 -98.5Q17.4 -98.5 17.7 -93.5L18.5 -81.7Q18.8 -76.7 20.5 -76.3L20.5 -76.3Q22.1 -75.8 23.8 -75.3L23.8 -75.3Q25.4 -74.8 27 -74.2L27 -74.2Q28.6 -73.6 30.2 -73L30.2 -73Q31.8 -72.3 33.3 -71.6L33.3 -71.6Q34.9 -70.9 38.4 -74.5L46.5 -83Q50 -86.6 53.8 -83.4L72.8 -67.5Q76.6 -64.3 73.7 -60.2L66.7 -50.7Q63.8 -46.7 64.7 -45.3L64.7 -45.3Q65.7 -43.9 66.6 -42.4L66.6 -42.4Q67.5 -41 68.4 -39.5L68.4 -39.5Q69.3 -38 70 -36.5L70 -36.5Q70.8 -35 71.6 -33.4L71.6 -33.4Q72.3 -31.9 77.3 -32.4L89 -33.7Q94 -34.2 94.8 -29.3L99.1 -4.9Q100 0 95.2 1.2L83.7 4Q78.8 5.2 78.7 6.9L78.7 6.9Q78.5 8.6 78.3 10.3L78.3 10.3Q78.1 12 77.8 13.7L77.8 13.7Q77.5 15.4 77.1 17.1L77.1 17.1Q76.8 18.7 76.3 20.4L76.3 20.4Q75.9 22 80 24.8L89.8 31.4Q94 34.2 91.5 38.5L79.1 60Q76.6 64.3 72.1 62.1L61.5 56.9Q57 54.7 55.8 55.9L55.8 55.9Q54.6 57.1 53.3 58.3L53.3 58.3Q52.1 59.4 50.8 60.5L50.8 60.5Q49.5 61.6 48.1 62.6L48.1 62.6Q46.8 63.7 45.4 64.7L45.4 64.7Q44 65.7 45.3 70.5L48.6 81.8Q50 86.6 45.3 88.3L22.1 96.8Q17.4 98.5 15.3 93.9L10.6 83.1Q8.5 78.5 6.8 78.7L6.8 78.7Q5.1 78.8 3.4 78.9L3.4 78.9Q1.7 79 0 79L0 79Q-1.7 79 -3.4 78.9L-3.4 78.9Q-5.1 78.8 -6.8 78.7L-6.8 78.7Q-8.5 78.5 -10.6 83.1L-15.3 93.9Q-17.4 98.5 -22.1 96.8L-45.3 88.3Q-50 86.6 -48.6 81.8L-45.3 70.5Q-44 65.7 -45.4 64.7L-45.4 64.7Q-46.8 63.7 -48.1 62.6L-48.1 62.6Q-49.5 61.6 -50.8 60.5L-50.8 60.5Q-52.1 59.4 -53.3 58.3L-53.3 58.3Q-54.6 57.1 -55.8 55.9L-55.8 55.9Q-57 54.7 -61.5 56.9L-72.1 62.1Q-76.6 64.3 -79.1 60L-91.5 38.5Q-94 34.2 -89.8 31.4L-80 24.8Q-75.9 22 -76.3 20.4L-76.3 20.4Q-76.8 18.7 -77.1 17.1L-77.1 17.1Q-77.5 15.4 -77.8 13.7L-77.8 13.7Q-78.1 12 -78.3 10.3L-78.3 10.3Q-78.5 8.6 -78.7 6.9L-78.7 6.9Q-78.8 5.2 -83.7 4L-95.2 1.2Q-100 0 -99.1 -4.9L-94.8 -29.3Q-94 -34.2 -89 -33.7L-77.3 -32.4Q-72.3 -31.9 -71.6 -33.4L-71.6 -33.4Q-70.8 -35 -70 -36.5L-70 -36.5Q-69.3 -38 -68.4 -39.5L-68.4 -39.5Q-67.5 -41 -66.6 -42.4L-66.6 -42.4Q-65.7 -43.9 -64.7 -45.3L-64.7 -45.3Q-63.8 -46.7 -66.7 -50.7L-73.7 -60.2Q-76.6 -64.3 -72.8 -67.5L-53.8 -83.4Q-50 -86.6 -46.5 -83L-38.4 -74.5Q-34.9 -70.9 -33.3 -71.6L-33.3 -71.6Q-31.8 -72.3 -30.2 -73L-30.2 -73Q-28.6 -73.6 -27 -74.2L-27 -74.2Q-25.4 -74.8 -23.8 -75.3L-23.8 -75.3Q-22.1 -75.8 -20.5 -76.3Z";

const teeth = 24;
const outer = 215;
const points = [];
for (let tooth = 0; tooth < teeth; tooth++) {
  for (const [offset, radius] of [[-0.48, 175], [-0.26, 152], [0.26, 152], [0.48, 175]]) {
    const angle = (2 * tooth + offset) * Math.PI / teeth;
    points.push(`${(radius * Math.cos(angle)).toFixed(2)} ${(radius * Math.sin(angle)).toFixed(2)}`);
  }
}
const ring = `M${outer} 0A${outer} ${outer} 0 1 0 -${outer} 0A${outer} ${outer} 0 1 0 ${outer} 0Z M${points.join("L")}Z`;
const animation = (animated, to, duration) => animated
  ? `<animateTransform attributeName="transform" type="rotate" from="0" to="${to}" dur="${duration}s" repeatCount="indefinite"/>`
  : "";

function study(animated) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
<defs><path id="gear" d="${gear}"/><path id="ring" fill-rule="evenodd" d="${ring}"/></defs>
<rect width="1024" height="1024" fill="#FFFFFF"/>
<g fill="#131D20" fill-rule="evenodd">
<g transform="translate(560 512)"><g>${animation(animated, 360, "67.043")}<use href="#ring"/></g></g>
<g transform="translate(430 512) scale(1.15)"><g>${animation(animated, 360, "36")}<use href="#gear" stroke="#FFFFFF" stroke-width="2.5" paint-order="stroke"/></g></g>
<g transform="translate(610 512) scale(.55)"><g>${animation(animated, -360, "17.217")}<use href="#gear" stroke="#FFFFFF" stroke-width="2.5" paint-order="stroke"/></g></g>
</g></svg>\n`;
}

mkdirSync(output, { recursive: true });
writeFileSync(join(output, "kax-mechanism-study.svg"), study(false), { flag: "wx" });
writeFileSync(join(output, "kax-mechanism-study-animated.svg"), study(true), { flag: "wx" });
