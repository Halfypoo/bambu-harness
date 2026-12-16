import { A1_MINI } from "./a1mini.js";

function parseDuration(text) {
  const source = String(text || "");
  const hours = /(\d+)\s*h/i.exec(source);
  const minutes = /(\d+)\s*m/i.exec(source);
  const seconds = /(\d+)\s*s/i.exec(source);
  if (!hours && !minutes && !seconds) return null;
  return (hours ? Number(hours[1]) * 3600 : 0) + (minutes ? Number(minutes[1]) * 60 : 0) + (seconds ? Number(seconds[1]) : 0);
}

const HEADER_CHARS = 120_000;

export function isSlicedLayerMarker(line) {
  return /^;\s*CHANGE_LAYER\s*$/.test(line) || /^;\s*layer num\/total_layer_count:\s*\d+\//.test(line);
}

function blankBounds() {
  return {
    moves: 0,
    outside: 0,
    minX: Infinity,
    minY: Infinity,
    minZ: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
    maxZ: -Infinity,
  };
}

function noteExtrusion(acc, nextX, nextY, nextZ, bed) {
  acc.moves += 1;
  acc.minX = Math.min(acc.minX, nextX);
  acc.minY = Math.min(acc.minY, nextY);
  acc.maxX = Math.max(acc.maxX, nextX);
  acc.maxY = Math.max(acc.maxY, nextY);
  if (nextZ !== null) {
    acc.minZ = Math.min(acc.minZ, nextZ);
    acc.maxZ = Math.max(acc.maxZ, nextZ);
  }
  if (nextX < -1 || nextY < -1 || nextX > bed + 1 || nextY > bed + 1 || (nextZ !== null && (nextZ < -1 || nextZ > bed + 1))) {
    acc.outside += 1;
  }
}

function boundsResult(acc) {
  return {
    moves: acc.moves,
    outside: acc.outside,
    min: acc.moves ? [round(acc.minX), round(acc.minY), Number.isFinite(acc.minZ) ? round(acc.minZ) : null] : null,
    max: acc.moves ? [round(acc.maxX), round(acc.maxY), Number.isFinite(acc.maxZ) ? round(acc.maxZ) : null] : null,
  };
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

/**
 * One-pass summary. finish() matches summarizeGcode: header regexes on the first
 * 120,000 characters, filament grams over every line, extrusion gated on the
 * first layer marker when any marker exists.
 */
export function createGcodeSummarizer() {
  let header = "";
  let headerLines = 0;
  let headerDone = false;
  let grams = 0;
  let gramHits = 0;
  const gramRe = /filament used \[g\]\s*=\s*([0-9]+(?:\.[0-9]+)?)/gi;

  let absolute = true;
  let relativeE = true;
  let x = null;
  let y = null;
  let z = null;
  let e = 0;
  let seenMarker = false;
  const beforeMarker = blankBounds();
  const fromMarker = blankBounds();
  const bed = A1_MINI.bedMm;

  function feedGrams(line) {
    if (!/filament used/i.test(line)) return;
    gramRe.lastIndex = 0;
    let match;
    while ((match = gramRe.exec(line))) {
      grams += Number(match[1]);
      gramHits += 1;
    }
  }

  function addLine(line) {
    if (!headerDone) {
      const piece = headerLines > 0 ? `\n${line}` : line;
      headerLines += 1;
      const room = HEADER_CHARS - header.length;
      if (piece.length <= room) header += piece;
      else {
        header += piece.slice(0, room);
        headerDone = true;
      }
    }
    feedGrams(line);
    if (isSlicedLayerMarker(line)) seenMarker = true;
    const acc = seenMarker ? fromMarker : beforeMarker;
    const code = line.split(";", 1)[0].trim();
    if (!code) return;
    const head = code.split(/\s+/, 1)[0].toUpperCase();
    if (head === "G90") absolute = true;
    else if (head === "G91") absolute = false;
    else if (head === "M82") relativeE = false;
    else if (head === "M83") relativeE = true;
    else if (head === "G0" || head === "G1") {
      const parsed = {};
      const re = /([XYZE])\s*(-?(?:\d+(?:\.\d*)?|\.\d+))/gi;
      let match;
      while ((match = re.exec(code))) parsed[match[1].toUpperCase()] = Number(match[2]);
      const nextX = parsed.X === undefined ? x : (absolute || x === null ? parsed.X : x + parsed.X);
      const nextY = parsed.Y === undefined ? y : (absolute || y === null ? parsed.Y : y + parsed.Y);
      const nextZ = parsed.Z === undefined ? z : (absolute || z === null ? parsed.Z : z + parsed.Z);
      let extruding = false;
      if (parsed.E !== undefined) {
        if (relativeE) extruding = parsed.E > 0;
        else {
          extruding = parsed.E > e + 1e-6;
          e = parsed.E;
        }
      }
      if (extruding && nextX !== null && nextY !== null) noteExtrusion(acc, nextX, nextY, nextZ, bed);
      x = nextX;
      y = nextY;
      z = nextZ;
    }
  }

  function finish() {
    const modelTime = /model printing time:\s*([^;]+)/i.exec(header);
    const totalTime = /total estimated time:\s*([^\n;]+)/i.exec(header);
    const layers = /total layer number:\s*(\d+)/i.exec(header);
    return {
      estimatedTime: totalTime ? totalTime[1].trim() : null,
      estimatedSeconds: totalTime ? parseDuration(totalTime[1]) : null,
      modelTime: modelTime ? modelTime[1].trim() : null,
      modelSeconds: modelTime ? parseDuration(modelTime[1]) : null,
      filamentGrams: gramHits ? Math.round(grams * 1000) / 1000 : null,
      layerCount: layers ? Number(layers[1]) : null,
      extrusion: boundsResult(seenMarker ? fromMarker : beforeMarker),
    };
  }

  return { addLine, finish };
}

export function summarizeGcode(gcode) {
  const text = String(gcode || "");
  const summarizer = createGcodeSummarizer();
  for (const line of text.split(/\r?\n/)) summarizer.addLine(line);
  return summarizer.finish();
}

export function extrusionBounds(gcode) {
  return summarizeGcode(gcode).extrusion;
}

export function parseDurationForTest(text) {
  return parseDuration(text);
}
