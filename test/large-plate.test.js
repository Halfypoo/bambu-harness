import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { LIMITS } from "../src/allow.js";
import { findZipEntry, inspectGcode3mf, makeStoredZip, readZipEntry } from "../src/gcode3mf.js";
import { summarizeGcode } from "../src/gcode-summary.js";
import { asciiStl, cubeTriangles } from "../src/mesh.js";
import { syntheticPlateGcode } from "./support/synthetic-plate.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const EOCD = 0x06054b50;

function variedBody(targetBytes) {
  const chunks = [];
  let size = 0;
  let n = 0;
  while (size < targetBytes) {
    const x = 10 + (n % 150) + (n % 7) * 0.01;
    const y = 10 + (Math.floor(n / 3) % 150) + (n % 11) * 0.001;
    const e = ((n * 17) % 1000) / 10000;
    const line = `G1 X${x.toFixed(3)} Y${y.toFixed(3)} E${e.toFixed(5)}\n`;
    chunks.push(line);
    size += line.length;
    n += 1;
  }
  return chunks.join("");
}

function deflatedPlate(bodyBytes) {
  const gcode = syntheticPlateGcode({ body: variedBody(bodyBytes) });
  const zip = makeStoredZip({
    "Metadata/plate_1.gcode": { data: gcode, method: 8 },
    "Metadata/project_settings.config": '{"printer_model":"Bambu Lab A1 mini"}',
  });
  const entry = findZipEntry(zip, "Metadata/plate_1.gcode");
  const ratio = entry.uncompSize / Math.max(entry.compSize, 1);
  return { zip, entry, ratio };
}

function repeatedPlate(bytes) {
  const line = "G1 X10 Y10 E0.0100\n";
  const data = line.repeat(Math.ceil(bytes / line.length));
  const zip = makeStoredZip({
    "Metadata/plate_1.gcode": { data, method: 8 },
  });
  const entry = findZipEntry(zip, "Metadata/plate_1.gcode");
  return { zip, entry, ratio: entry.uncompSize / Math.max(entry.compSize, 1) };
}

function zipEntry({ name, method, payload, comp, declaredUncomp }) {
  const nameBuf = Buffer.from(name);
  const crc = zlib.crc32(payload);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(LOCAL, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(comp.length, 18);
  local.writeUInt32LE(declaredUncomp, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(CENTRAL, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(comp.length, 20);
  central.writeUInt32LE(declaredUncomp, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + nameBuf.length, 12);
  eocd.writeUInt32LE(local.length + nameBuf.length + comp.length, 16);
  return Buffer.concat([local, nameBuf, comp, central, nameBuf, eocd]);
}

function runCli(args, env, home) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: process.env.TMPDIR || tmpdir(),
        BAMBU_HARNESS_HOME: path.join(home, "config"),
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function slicePrepared(zip) {
  const home = await mkdtemp(path.join(tmpdir(), "bambu-large-"));
  try {
    const prepared = path.join(home, "prepared.gcode.3mf");
    const script = path.join(home, "fake-slicer.cjs");
    const stl = path.join(home, "cube.stl");
    const out = path.join(home, "out.gcode.3mf");
    const machine = path.join(home, "machine.json");
    const processJson = path.join(home, "process.json");
    const filament = path.join(home, "filament.json");
    await writeFile(prepared, zip);
    await writeFile(stl, asciiStl(cubeTriangles(20)));
    await writeFile(machine, "{}\n");
    await writeFile(processJson, "{}\n");
    await writeFile(filament, "{}\n");
    const source = `#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const args = process.argv.slice(2);
let outName = "";
let outDir = "";
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--export-3mf") outName = args[i + 1] || "";
  else if (args[i] === "--outputdir") outDir = args[i + 1] || "";
}
if (!outName || !outDir) {
  process.stderr.write("fake slicer missing output args\\n");
  process.exit(1);
}
fs.copyFileSync(${JSON.stringify(prepared)}, path.join(outDir, outName));
`;
    await writeFile(script, source, { mode: 0o755 });
    await chmod(script, 0o755);
    return await runCli(
      ["slice", stl, "--filament", "PLA", "--layer", "0.2", "--out", out],
      {
        BAMBU_SLICER_BIN: script,
        BAMBU_MACHINE_JSON: machine,
        BAMBU_PROCESS_JSON: processJson,
        BAMBU_FILAMENT_JSON: filament,
      },
      home,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

function assertBomb(error) {
  assert.equal(error.exitCode, 4);
  assert.equal(error.code, "bad_3mf");
  assert.match(error.message, /possible zip bomb/);
  assert.match(error.message, /100x/);
  return true;
}

function feed(createGcodeSummarizer, text) {
  const summarizer = createGcodeSummarizer();
  for (const line of String(text).split(/\r?\n/)) summarizer.addLine(line);
  return summarizer.finish();
}

test("streaming summarizer matches summarizeGcode", async () => {
  const { createGcodeSummarizer, extrusionBounds } = await import("../src/gcode-summary.js");
  assert.equal(typeof createGcodeSummarizer, "function");
  const sample = [
    "; model printing time: 13m 36s; total estimated time: 19m 34s",
    "; total layer number: 100",
    "; filament used [g] = 3.68",
    "G90",
    "M83",
    "G1 X10 Y10 E0.1",
    "G0 X-13 Y10",
    "G1 X20 Y12 E0.05",
  ].join("\n");
  assert.deepEqual(feed(createGcodeSummarizer, sample), summarizeGcode(sample));
  assert.equal(feed(createGcodeSummarizer, sample).extrusion.outside, 0);
  assert.equal(feed(createGcodeSummarizer, sample).extrusion.moves, 2);
  assert.deepEqual(feed(createGcodeSummarizer, sample).extrusion, extrusionBounds(sample));

  const outside = "G1 X200 Y10 E0.2\n";
  assert.equal(feed(createGcodeSummarizer, outside).extrusion.outside, 1);
  assert.deepEqual(feed(createGcodeSummarizer, outside), summarizeGcode(outside));

  const gated = "G90\nM83\nG1 X200 Y10 E0.2\n; CHANGE_LAYER\nG1 X20 Y20 E0.1\n";
  const gatedSummary = feed(createGcodeSummarizer, gated);
  assert.equal(gatedSummary.extrusion.outside, 0);
  assert.equal(gatedSummary.extrusion.moves, 1);
  assert.deepEqual(gatedSummary, summarizeGcode(gated));

  const buried = `${";".padEnd(120_001, "q")}\n; total layer number: 9\n; filament used [g] = 1.25\n; filament used [g] = 2.5\n`;
  const buriedSummary = feed(createGcodeSummarizer, buried);
  assert.equal(buriedSummary.layerCount, null);
  assert.equal(buriedSummary.filamentGrams, 3.75);
  assert.deepEqual(buriedSummary, summarizeGcode(buried));

  const fixture = fileURLToPath(new URL("./fixtures/sliced/cube-20mm.gcode.3mf", import.meta.url));
  const gcode = readZipEntry(readFileSync(fixture), "Metadata/plate_1.gcode").toString("utf8");
  const streamed = feed(createGcodeSummarizer, gcode);
  const whole = summarizeGcode(gcode);
  assert.deepEqual(streamed, whole);
  assert.equal(whole.layerCount, 100);
  assert.equal(whole.filamentGrams, 3.68);
  assert.equal(whole.extrusion.outside, 0);
  assert.ok(whole.extrusion.moves > 1000);
});

test("slice accepts a deflated plate of about 20MB", async () => {
  const { zip, entry, ratio } = deflatedPlate(20 * 1024 * 1024);
  assert.equal(entry.method, 8);
  assert.ok(entry.uncompSize > 19 * 1024 * 1024, `uncomp ${entry.uncompSize}`);
  assert.ok(ratio > 2 && ratio < 40, `compression ratio ${ratio.toFixed(2)}x`);
  const inspection = inspectGcode3mf(zip, 1);
  assert.equal(inspection.bedTargetC, 60);
  assert.equal(inspection.bedType, "Textured PEI Plate");
  const result = await slicePrepared(zip);
  assert.equal(result.code, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.executed, true);
  assert.equal(body.extrusion.outside, 0);
  assert.ok(body.previewMoves > 0);
  const { createGcodeSummarizer } = await import("../src/gcode-summary.js");
  const { forEachZipEntryLine } = await import("../src/gcode3mf.js");
  const summarizer = createGcodeSummarizer();
  const found = forEachZipEntryLine(zip, "Metadata/plate_1.gcode", (line) => summarizer.addLine(line), {
    maxBytes: LIMITS.maxPlateGcodeBytes,
  });
  assert.equal(found, true);
  assert.equal(summarizer.finish().extrusion.outside, 0);
});

test("slice accepts a deflated plate just over 4 MiB", async () => {
  const { zip, entry, ratio } = deflatedPlate(4 * 1024 * 1024 + 64 * 1024);
  assert.equal(entry.method, 8);
  assert.ok(entry.uncompSize > LIMITS.maxZipEntryBytes, `uncomp ${entry.uncompSize}`);
  assert.ok(entry.uncompSize < 6 * 1024 * 1024);
  assert.ok(ratio > 2 && ratio < 40, `compression ratio ${ratio.toFixed(2)}x`);
  const inspection = inspectGcode3mf(zip, 1);
  assert.equal(inspection.bedTargetC, 60);
  assert.equal(inspection.bedType, "Textured PEI Plate");
  const result = await slicePrepared(zip);
  assert.equal(result.code, 0, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(body.executed, true);
  assert.equal(body.extrusion.outside, 0);
});

test("a highly compressed plate is refused as a zip bomb", () => {
  const { zip, ratio } = repeatedPlate(50 * 1024 * 1024);
  assert.ok(ratio > 100, `compression ratio ${ratio.toFixed(1)}x`);
  assert.throws(() => inspectGcode3mf(zip, 1), assertBomb);
  assert.throws(
    () => readZipEntry(zip, "Metadata/plate_1.gcode", LIMITS.maxPlateGcodeBytes),
    assertBomb,
  );
});

test("a lying uncompressed-size header cannot inflate past the declared size", () => {
  const payload = Buffer.alloc(3 * 1024 * 1024, 0x61);
  const zip = zipEntry({
    name: "Metadata/plate_1.gcode",
    method: 8,
    payload,
    comp: zlib.deflateRawSync(payload),
    declaredUncomp: 1000,
  });
  let returned;
  assert.throws(() => {
    returned = readZipEntry(zip, "Metadata/plate_1.gcode");
  }, (error) => {
    assert.equal(error.exitCode, 4);
    assert.equal(error.code, "bad_3mf");
    assert.match(error.message, /corrupt or exceeds/);
    return true;
  });
  assert.equal(returned, undefined);

  const stored = zipEntry({
    name: "Metadata/note.txt",
    method: 0,
    payload: Buffer.from("abcd"),
    comp: Buffer.from("abcd"),
    declaredUncomp: 2,
  });
  assert.throws(() => readZipEntry(stored, "Metadata/note.txt"), (error) => {
    assert.equal(error.code, "bad_3mf");
    assert.match(error.message, /size mismatch/);
    return true;
  });
});

test("preflight md5 refuses a zip bomb plate", async () => {
  const pre = await import("../src/preflight.js");
  assert.equal(typeof pre.md5OfZipEntry, "function");
  const { zip, ratio } = repeatedPlate(50 * 1024 * 1024);
  assert.ok(ratio > 100, `compression ratio ${ratio.toFixed(1)}x`);
  assert.throws(() => pre.md5OfZipEntry(zip, "Metadata/plate_1.gcode"), assertBomb);
});

test("a metadata entry over 4 MiB is still refused", () => {
  const zip = makeStoredZip({
    "Metadata/plate_1.gcode": "; first_layer_bed_temperature = 60\n",
    "Metadata/project_settings.config": Buffer.alloc(LIMITS.maxZipEntryBytes + 32, 0x78),
  });
  assert.throws(() => readZipEntry(zip, "Metadata/project_settings.config"), (error) => {
    assert.equal(error.exitCode, 4);
    assert.equal(error.code, "bad_3mf");
    assert.match(error.message, /zip entry too large to inspect/);
    return true;
  });
});
