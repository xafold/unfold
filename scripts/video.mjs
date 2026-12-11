// Make a narrated video (MP4) of an unfold figure: build the page, play its tour full-window in headless Chrome,
// and lay the recorded narration under the frames.
//
//   node scripts/video.mjs examples/attention-head [--out attention-head] [--size 1920x1080] [--theme dark|light]
//                          [--tts elevenlabs|gemini|openai] [--voice ID] [--model ID] [--voice-dir DIR] [--max 300] [--gif]
//   node scripts/video.mjs page.html [same options, except --tts]
//   node scripts/video.mjs --check [examples/attention-head] [--live]
//
// From an example folder it runs `node build.mjs --artifact <tmp>`, so the checked-in pages are not touched, and the
// page follows --theme. With --tts, every voiced scene is read again by that provider (its key from the environment:
// ELEVENLABS_API_KEY, GEMINI_API_KEY or OPENAI_API_KEY), and the build fails if any scene gets no clip, so a video
// never falls back to a silent browser voice. The clips are cached in the example's voice/ folder (or --voice-dir),
// so a second run makes no request. Without --tts the video uses the clips the build already has.
// --size: 1920x1080 (default), 1280x720, 1080x1920 (vertical), 1080x1080. The page fills the window at that size.
// The narration also shows as captions under the drawing.
//
// --check tests the voice path with no browser and no real key: a local server that answers like the ElevenLabs
// text-to-speech API, a build against it, the request each scene sends, the clips in the page, the cache, a refused
// key, and an MP4 made from those clips and made-up frames (H.264 + AAC, the voice at each scene's start).
// --live adds one short real ElevenLabs request when ELEVENLABS_API_KEY is set in the environment.
//
// The key is read from the environment only. Nothing here prints or writes it.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loudness, muxMp4, probe, run } from "./mux.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const KIT = join(HERE, "..", "kit", "concept-kit.mjs");
const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const KEYS = { elevenlabs: ["ELEVENLABS_API_KEY", "XI_API_KEY"], gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], openai: ["OPENAI_API_KEY"] };
const ALL_KEYS = Object.values(KEYS).flat();

try {
  if (args.includes("--check")) await check();
  else await make();
} catch (error) {
  // A child's error arrives wrapped in its stack: show only its last "Error: …" line.
  const lines = error.message.split("\n").filter((l) => /^(\w*Error: )/.test(l));
  console.error(`video: ${(lines.at(-1) ?? error.message).replace(/^\w*Error: /, "").replace(/^.*? failed: /, "")}`);
  process.exit(1);
}

// Build an example folder into one page at `page`, with these extra environment values. Resolves to the build's
// log. Async, so the mock server in this same process can answer while the build runs.
function build(folder, page, extra = {}, { strip = false } = {}) {
  const env = { ...process.env, ...extra };
  if (strip) for (const k of ALL_KEYS) if (!(k in extra)) delete env[k];
  return new Promise((done) => {
    const child = spawn(process.execPath, ["build.mjs", "--artifact", page], { cwd: folder, env });
    let log = "";
    child.stdout.on("data", (c) => (log += c));
    child.stderr.on("data", (c) => (log += c));
    child.on("close", (code) => done({ ok: code === 0, log }));
  });
}

async function make() {
  const input = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.match(/^--(out|size|theme|tts|voice|model|voice-dir|max)$/));
  if (!input) {
    console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).slice(0, 20).map((l) => l.slice(3)).join("\n"));
    process.exit(1);
  }
  const [width, height] = opt("--size", "1920x1080").split("x").map(Number);
  if (!(width >= 320 && height >= 320)) throw new Error("--size must look like 1920x1080");
  const theme = opt("--theme", "dark");
  const tts = opt("--tts", null);
  const work = mkdtempSync(join(tmpdir(), "unfold-video-"));
  let page = resolve(input);
  let name = basename(page, ".html");
  if (statSync(page).isDirectory()) {
    if (!existsSync(join(page, "build.mjs"))) throw new Error(`${input} has no build.mjs`);
    name = basename(page);
    const extra = {};
    if (tts) {
      if (!KEYS[tts]) throw new Error(`--tts must be one of ${Object.keys(KEYS).join(", ")}`);
      if (!KEYS[tts].some((k) => process.env[k]))
        console.warn(`video: ${KEYS[tts][0]} is not set. Only clips already cached for ${tts} can be used; the build stops if one is missing.`);
      Object.assign(extra, { UNFOLD_TTS_FORCE: "1", UNFOLD_TTS_STRICT: "1", UNFOLD_TTS_PROVIDER: tts });
      if (opt("--voice")) extra.UNFOLD_TTS_VOICE = opt("--voice");
      if (opt("--model")) extra.UNFOLD_TTS_MODEL = opt("--model");
    }
    if (opt("--voice-dir")) extra.UNFOLD_VOICE_DIR = resolve(opt("--voice-dir"));
    const built = join(work, `${name}.html`);
    console.log(`video: building ${input}${tts ? ` with ${tts} narration` : ""} ...`);
    const r = await build(page, built, extra);
    process.stdout.write(r.log.split("\n").filter((l) => l.startsWith("narrate")).map((l) => `  ${l}\n`).join(""));
    if (!r.ok) throw new Error(`the build failed: ${r.log.split("\n").filter((l) => /^\w*Error: /.test(l)).at(-1)?.replace(/^\w*Error: /, "") ?? r.log.slice(-500)}`);
    page = built;
  } else if (tts) throw new Error("--tts needs an example folder (with build.mjs), not a built page");
  const clips = (readFileSync(page, "utf8").match(/data-audio="data:audio/g) ?? []).length;
  if (!clips) console.warn("video: this page has no recorded narration, so the video will be silent. Use --tts with a key set.");
  const out = resolve(opt("--out", `${name}-video`)).replace(/\.mp4$/, "");
  mkdirSync(dirname(out), { recursive: true });
  run(process.execPath, [join(HERE, "record.mjs"), page, "--out", out, "--viewport", "--video", "--width", String(width), "--height", String(height), "--theme", theme, "--max", opt("--max", "300"), ...(args.includes("--gif") ? [] : ["--no-gif"])]);
  const p = probe(`${out}.mp4`);
  rmSync(work, { recursive: true, force: true });
  console.log(`video: wrote ${out}.mp4 (${p.video.width} x ${p.video.height}, ${p.duration.toFixed(1)} s, ${p.audio ? "with voice" : "no audio"})`);
}

// ---------- --check ----------

// A stand-in for ElevenLabs' POST /v1/text-to-speech/{voice}?output_format=pcm_24000. It answers 16-bit mono PCM
// at 24 kHz: a tone for each sentence (length by its letters) and a 0.4 s pause after it, like a voice.
function mockServer(key) {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const url = new URL(req.url, "http://mock");
      const voice = /^\/v1\/text-to-speech\/([^/]+)$/.exec(url.pathname)?.[1];
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {}
      requests.push({ method: req.method, path: url.pathname, voice, format: url.searchParams.get("output_format"), keyOk: req.headers["xi-api-key"] === key, type: req.headers["content-type"], body });
      if (req.headers["xi-api-key"] !== key) return res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ detail: { status: "invalid_api_key", message: "Invalid API key" } }));
      if (req.method !== "POST" || !voice || !body?.text) return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ detail: "bad request" }));
      const rate = 24000;
      const parts = [];
      for (const sentence of body.text.split(/(?<=[.?!])\s+/)) {
        const n = Math.round(rate * Math.min(4, 0.3 + sentence.length * 0.045));
        parts.push(Int16Array.from({ length: n }, (_, i) => Math.round(8000 * Math.sin((2 * Math.PI * 220 * i) / rate))), new Int16Array(Math.round(rate * 0.4)));
      }
      const pcm = Buffer.concat(parts.map((p) => Buffer.from(p.buffer)));
      res.writeHead(200, { "content-type": "audio/pcm" }).end(pcm);
    });
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done({ server, requests, url: `http://127.0.0.1:${server.address().port}` })));
}

async function check() {
  const { default: assert } = await import("node:assert/strict");
  const folder = resolve(args.find((a) => !a.startsWith("--")) ?? join(HERE, "..", "examples", "attention-head"));
  const work = mkdtempSync(join(tmpdir(), "unfold-video-check-"));
  const KEY = "mock-key-for-the-local-test"; // not a real key: only the local mock server accepts it
  const { server, requests, url } = await mockServer(KEY);
  const voiceDir = join(work, "voice");
  const repoVoice = join(folder, "voice");
  const before = existsSync(repoVoice) ? readdirSync(repoVoice).sort().join() : "";
  const env = { ELEVENLABS_API_KEY: KEY, ELEVENLABS_BASE_URL: url, UNFOLD_TTS_FORCE: "1", UNFOLD_TTS_STRICT: "1", UNFOLD_TTS_PROVIDER: "elevenlabs", UNFOLD_VOICE_DIR: voiceDir };
  const ok = (text) => console.log(`  ok  ${text}`);
  try {
    // 1. A build against the mock records one clip per voiced scene.
    const page = join(work, "page.html");
    const first = await build(folder, page, env, { strip: true });
    assert.ok(first.ok, `build failed:\n${first.log.slice(-1500)}`);
    const html = readFileSync(page, "utf8");
    const voiced = [...html.matchAll(/<div class="u-cc">([\s\S]*?)<\/div>/g)][0]?.[1].match(/<p class="u-at"/g)?.length ?? 0;
    assert.ok(voiced > 0, "the page has no voiced scenes");
    assert.equal(requests.length, voiced, "one request per voiced scene");
    ok(`build sent ${requests.length} requests, one per voiced scene`);
    for (const r of requests) {
      assert.equal(r.method, "POST");
      assert.equal(r.path, "/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb", "the default ElevenLabs voice, not the pinned Gemini voice");
      assert.equal(r.format, "pcm_24000");
      assert.ok(r.keyOk, "the key goes in the xi-api-key header");
      assert.equal(r.type, "application/json");
      assert.equal(r.body.model_id, "eleven_multilingual_v2");
      assert.ok(r.body.text.length > 20 && !/[<>]/.test(r.body.text), "the text is plain spoken text");
    }
    ok("each request: POST /v1/text-to-speech/<voice>?output_format=pcm_24000, xi-api-key header, { text, model_id }");
    const clips = [...html.matchAll(/data-at="(\d+)" data-audio="data:audio\/mpeg;base64,([^"]+)"([^>]*)>/g)];
    assert.equal(clips.length, voiced, "every voiced scene has its clip in the page");
    const withBeats = clips.filter((m) => /data-beats="/.test(m[3])).length;
    ok(`page carries ${clips.length} MP3 clips${withBeats ? `, ${withBeats} with beat times from the pauses` : ""}`);
    assert.equal(readdirSync(voiceDir).filter((f) => f.endsWith(".mp3")).length, voiced);
    assert.equal(existsSync(repoVoice) ? readdirSync(repoVoice).sort().join() : "", before, "the example's voice/ folder is untouched");
    ok("clips cached in the test folder; the example's voice/ folder is untouched");

    // 2. A second build uses the cache and makes no request.
    const again = await build(folder, join(work, "page2.html"), env, { strip: true });
    assert.ok(again.ok);
    assert.equal(requests.length, voiced, "the cached clips need no new request");
    ok("second build: no request (cache)");

    // 3. A refused key stops the build, with the reason, and never prints the key.
    const bad = await build(folder, join(work, "page3.html"), { ...env, ELEVENLABS_API_KEY: "wrong-key", UNFOLD_VOICE_DIR: join(work, "voice-bad") }, { strip: true });
    assert.ok(!bad.ok, "a refused key must fail the build in strict mode");
    assert.match(bad.log, /TTS 401: Invalid API key/);
    assert.ok(!bad.log.includes("wrong-key") && !bad.log.includes(KEY), "the log never shows a key");
    ok("a refused key fails the build with 'TTS 401: Invalid API key', and the key is not printed");

    // 4. The clips under made-up frames, timed like the tour: each scene opens when the last clip ends + 0.9 s.
    const files = clips.map((m, i) => {
      const f = join(work, `a${i}.mp3`);
      writeFileSync(f, Buffer.from(m[2], "base64"));
      return f;
    });
    const lengths = files.map((f) => probe(f).duration);
    const colors = ["0x1d3557", "0x2a9d8f", "0xe9c46a", "0xf4a261", "0xe76f51", "0x6d597a", "0x355070", "0x264653"];
    const frames = [];
    const starts = [];
    let t = 0;
    files.forEach((_, i) => {
      const png = join(work, `f${i}.png`);
      run("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=${colors[i % colors.length]}:s=1920x1080`, "-frames:v", "1", png]);
      frames.push({ file: png, t: t * 1000 });
      starts.push(t);
      t += lengths[i] + 0.9;
    });
    const mp4 = join(work, "check.mp4");
    muxMp4({ frames, clips: files.map((file, i) => ({ file, t: starts[i] * 1000 })), out: mp4, work, tail: 900 });
    const p = probe(mp4);
    assert.deepEqual(p.video, { codec: "h264", width: 1920, height: 1080 });
    assert.equal(p.audio?.codec, "aac");
    const voiceEnd = t - 0.9;
    assert.ok(p.duration > voiceEnd - 0.2 && p.duration < t + 0.6, `duration ${p.duration} s, expected ${voiceEnd.toFixed(1)} to ${t.toFixed(1)} s`);
    for (let i = 0; i < files.length; i++) {
      assert.ok(loudness(mp4, starts[i] + 0.05, starts[i] + 0.25) > -40, `voice at the start of scene ${i + 1}`);
      assert.ok(loudness(mp4, starts[i] + lengths[i] + 0.2, starts[i] + lengths[i] + 0.8) < -60, `quiet between scene ${i + 1} and ${i + 2}`);
    }
    ok(`MP4 ${p.video.width} x ${p.video.height} h264 + aac, ${p.duration.toFixed(1)} s; voice starts with each scene, quiet in the gaps`);

    // 5. Optional: one real request.
    if (args.includes("--live")) {
      if (!KEYS.elevenlabs.some((k) => process.env[k])) console.log("  skip --live: ELEVENLABS_API_KEY is not set in this environment");
      else {
        const live = spawnSync(process.execPath, ["--input-type=module", "-e", `
          import { narrate } from ${JSON.stringify(KIT)};
          const [clip] = await narrate([{ voice: "This is a short test of the unfold narration." }], { dir: ${JSON.stringify(join(work, "live"))}, provider: "elevenlabs" });
          if (!clip) process.exit(1);`], { env: { ...process.env, ELEVENLABS_BASE_URL: "", UNFOLD_TTS_STRICT: "1" }, encoding: "utf8" });
        assert.equal(live.status, 0, `real ElevenLabs request failed: ${(live.stdout + live.stderr).split("\n").filter((l) => l.startsWith("narrate")).join(" ")}`);
        const f = readdirSync(join(work, "live")).find((x) => x.endsWith(".mp3"));
        ok(`real ElevenLabs request: ${probe(join(work, "live", f)).duration.toFixed(1)} s clip`);
      }
    }
    console.log("video check ok");
  } finally {
    server.close();
    rmSync(work, { recursive: true, force: true });
  }
}

