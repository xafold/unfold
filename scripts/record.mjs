// Record a built page's narrated tour as an MP4 with the voice, and a fast silent GIF for a README.
//   node record.mjs page.html --out demo [--width 1440] [--height 1100] [--viewport] [--video] [--theme dark|light]
//                             [--max 200] [--no-gif] [--gif-speed 6] [--gif-width 720]
// Writes <out>.mp4 and <out>.gif. Needs ffmpeg and Chrome.
// It presses Play in headless Chrome, takes timed screenshots until the tour ends, and logs when each scene's clip
// starts. Then it rebuilds the video from the frames at their real times and lays the same clips (the page's own
// data-audio) under it at the logged times.
//   --viewport  frames are the whole window (--width x --height), not the card: for a full-window page and a video.
//   --video     marks the page as a video (html[data-unfold-video]): the scene buttons, the controls, the key hint
//               and the readout hide, and the narration shows as captions under the drawing.
//   --theme     emulate the reader's colour scheme (an Artifact page follows it).
// scripts/video.mjs runs this with --viewport --video at 1920 x 1080 and builds the page first.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gif, muxMp4, run } from "./mux.mjs";

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const page = args.find((a) => a.endsWith(".html"));
if (!page) {
  console.log("usage: node record.mjs page.html --out demo [--width 1440] [--height 1100] [--viewport] [--video] [--theme dark|light] [--max 200] [--no-gif] [--gif-speed 6] [--gif-width 720]");
  process.exit(1);
}
const out = resolve(opt("--out", "demo"));
const maxSeconds = Number(opt("--max", 200));
const viewport = args.includes("--viewport");
const DRIVE = join(dirname(fileURLToPath(import.meta.url)), "drive.mjs");
const work = mkdtempSync(join(tmpdir(), "unfold-record-"));

// Log each clip start: [ms, scene].
writeFileSync(join(work, "preload.js"), `window.__starts = [];
const __start = AudioBufferSourceNode.prototype.start;
AudioBufferSourceNode.prototype.start = function (...a) {
  window.__starts.push([performance.now(), Number(document.querySelector(".u-stage")?.dataset.scene)]);
  return __start.apply(this, a);
};`);

// A frame takes about 0.1 to 0.2 s, so this count covers maxSeconds; frames after the tour ends are dropped.
const frames = Math.ceil(maxSeconds / 0.1);
const target = viewport ? ":viewport" : null;
const state = `JSON.stringify([performance.now(), document.querySelector(".u-play").getAttribute("aria-pressed")])`;
// A video page is marked right after the click on Play (a real click, so the browser lets the voice play), and
// before the first frame, so no frame shows the buttons.
const actions = [["wait", 1500], ["eval", state], ["click", ".u-play"]];
if (args.includes("--video")) actions.push(["eval", `(document.documentElement.setAttribute("data-unfold-video", ""), dispatchEvent(new Event("resize")), "")`], ["wait", 300]);
for (let k = 0; k < frames; k++) actions.push(["shot", join(work, `f${String(k).padStart(5, "0")}.png`), target], ["eval", state]);
actions.push(["eval", "JSON.stringify(window.__starts)"]);
writeFileSync(join(work, "actions.json"), JSON.stringify(actions));

console.log(`recording ${page} (up to ${maxSeconds} s) ...`);
const theme = opt("--theme", null);
const log = run(process.execPath, [DRIVE, resolve(page), "--actions", join(work, "actions.json"), "--preload", join(work, "preload.js"), "--width", opt("--width", "1440"), "--height", opt("--height", "1100"), ...(theme ? ["--theme", theme] : [])]);
const evals = [...log.matchAll(/eval: "?(.*?)"?$/gm)].map((m) => m[1]).filter((m) => m.startsWith("[")).map((m) => JSON.parse(m.replace(/\\"/g, '"')));
const starts = evals.pop();
const t0 = evals.shift()[0];
// evals[k] is the time after frame k. Keep frames until Play is released (the tour ended), plus 1.5 s.
let end = evals.findIndex(([, p], k) => k > 5 && p === "false");
if (end < 0) end = evals.length - 1;
const endTime = evals[end][0] + 1500;
const kept = evals.map(([t], k) => ({ file: join(work, `f${String(k).padStart(5, "0")}.png`), t })).filter(({ t }) => t <= endTime);

// The clips, from the page itself, by scene.
const html = readFileSync(page, "utf8");
const clip = {};
for (const m of html.matchAll(/data-at="(\d+)" data-audio="data:audio\/mpeg;base64,([^"]+)"/g)) {
  writeFileSync(join(work, `a${m[1]}.mp3`), Buffer.from(m[2], "base64"));
  clip[m[1]] = join(work, `a${m[1]}.mp3`);
}
const used = starts.filter(([, s]) => clip[s]);
muxMp4({ frames: kept, clips: used.map(([t, s]) => ({ file: clip[s], t })), out: `${out}.mp4`, work });
if (!args.includes("--no-gif")) gif({ frames: kept, out: `${out}.gif`, work, speed: Number(opt("--gif-speed", 6)), width: Number(opt("--gif-width", 720)) });
rmSync(work, { recursive: true, force: true });
console.log(`tour ${((endTime - t0) / 1000).toFixed(1)} s, ${kept.length} frames, ${used.length} clips (scenes ${used.map(([, s]) => s).join(",")})`);
console.log(`wrote ${out}.mp4${args.includes("--no-gif") ? "" : ` and ${out}.gif`}`);
