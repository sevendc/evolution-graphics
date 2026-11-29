const MAX_VERTICES = 16;
const MAX_SHAPES = 512;
const SHAPE_FLOATS = MAX_VERTICES * 2 + 8;
const SHAPE_BYTES = SHAPE_FLOATS * Float32Array.BYTES_PER_ELEMENT;
const MAX_FRAMES = 100000;
const MAX_DECODED_BYTES = 256 * 1024 * 1024;
const KEYFRAME_INTERVAL = 30;

function compactShape(genome, shapeIndex) {
  const offset = shapeIndex * SHAPE_FLOATS;
  const colorOffset = MAX_VERTICES * 2;
  const vertexCount = genome[offset + colorOffset + 4];
  const shape = [];
  for (let color = 0; color < 4; color += 1) {
    shape.push(Number(genome[offset + colorOffset + color].toFixed(6)));
  }
  for (let vertex = 0; vertex < vertexCount; vertex += 1) {
    shape.push(
      Number(genome[offset + vertex * 2].toFixed(6)),
      Number(genome[offset + vertex * 2 + 1].toFixed(6))
    );
  }
  return shape;
}

function validateShape(shape, frameIndex, shapeIndex) {
  if (!Array.isArray(shape) || shape.length < 10 || shape.length > 4 + MAX_VERTICES * 2
    || shape.length % 2 !== 0
    || shape.some((value) => !Number.isFinite(value) || value < 0 || value > 1)) {
    throw new Error(`Invalid shape ${shapeIndex + 1} in video frame ${frameIndex + 1}.`);
  }
  return shape.slice();
}

function validateFrameCount(count, frameIndex) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_SHAPES) {
    throw new Error(`Invalid shape count in video frame ${frameIndex + 1}.`);
  }
}

function decodeShapes(shapes, count, frameIndex) {
  validateFrameCount(count, frameIndex);
  if (!Array.isArray(shapes) || shapes.length !== count) {
    throw new Error(`Video frame ${frameIndex + 1} does not contain its declared number of shapes.`);
  }
  const validated = shapes.map((shape, shapeIndex) => validateShape(shape, frameIndex, shapeIndex));
  const genome = new Float32Array(count * SHAPE_FLOATS);
  const colorOffset = MAX_VERTICES * 2;
  for (let shapeIndex = 0; shapeIndex < count; shapeIndex += 1) {
    const shape = validated[shapeIndex];
    const vertexCount = (shape.length - 4) / 2;
    const offset = shapeIndex * SHAPE_FLOATS;
    for (let color = 0; color < 4; color += 1) {
      genome[offset + colorOffset + color] = shape[color];
    }
    for (let vertex = 0; vertex < vertexCount; vertex += 1) {
      genome[offset + vertex * 2] = shape[4 + vertex * 2];
      genome[offset + vertex * 2 + 1] = shape[5 + vertex * 2];
    }
    genome[offset + colorOffset + 4] = vertexCount;
  }
  return { count, genome, shapes: validated };
}

export function encodeVideoProject(acceptedFrames, { fps, size, name }) {
  if (!Array.isArray(acceptedFrames) || acceptedFrames.length === 0 || acceptedFrames.length > MAX_FRAMES) {
    throw new Error("The video project has an invalid frame count.");
  }

  const frames = [];
  let previousShapes = null;
  let previousCount = 0;
  let previousFrameIndex = -1;
  let acceptedSinceKeyframe = 0;
  let decodedBytes = 0;

  for (let index = 0; index < acceptedFrames.length; index += 1) {
    const accepted = acceptedFrames[index];
    const timestamp = index / fps;
    if (!accepted) {
      frames.push({ timestamp, count: 0 });
      continue;
    }

    validateFrameCount(accepted.count, index);
    if (!(accepted.genome instanceof Float32Array) || accepted.genome.length < accepted.count * SHAPE_FLOATS) {
      throw new Error(`Video frame ${index + 1} has an invalid genome.`);
    }
    decodedBytes += accepted.count * SHAPE_BYTES;
    if (decodedBytes > MAX_DECODED_BYTES) throw new Error("The video project is too large to save.");
    const shapes = Array.from({ length: accepted.count }, (_, shapeIndex) => compactShape(accepted.genome, shapeIndex));
    const changes = [];
    if (previousShapes && previousCount === accepted.count) {
      for (let shapeIndex = 0; shapeIndex < shapes.length; shapeIndex += 1) {
        const shape = shapes[shapeIndex];
        const previousShape = previousShapes[shapeIndex];
        if (shape.length !== previousShape.length || shape.some((value, valueIndex) => value !== previousShape[valueIndex])) {
          changes.push([shapeIndex, shape]);
        }
      }
    }

    const useKeyframe = !previousShapes
      || previousCount !== accepted.count
      || acceptedSinceKeyframe >= KEYFRAME_INTERVAL
      || changes.length >= Math.ceil(accepted.count * .75);
    if (useKeyframe) {
      frames.push({ timestamp, count: accepted.count, keyframe: shapes });
      acceptedSinceKeyframe = 0;
    } else {
      frames.push({ timestamp, count: accepted.count, base: previousFrameIndex, changes });
    }
    previousShapes = shapes;
    previousCount = accepted.count;
    previousFrameIndex = index;
    acceptedSinceKeyframe += 1;
  }

  if (previousFrameIndex < 0) throw new Error("The video project contains no evolved frames.");
  return {
    format: "form-signal-video",
    version: 2,
    encoding: "shape-replacement-delta-v1",
    fps,
    size,
    name,
    frames
  };
}

export function decodeVideoProject(project) {
  if (!project || typeof project !== "object" || project.format !== "form-signal-video") {
    throw new Error("Unsupported video project format.");
  }
  if (project.version !== 1 && project.version !== 2) {
    throw new Error(`Unsupported video project version: ${project.version}.`);
  }
  if (project.version === 2 && project.encoding !== "shape-replacement-delta-v1") {
    throw new Error("Unsupported video project encoding.");
  }
  if (!Number.isFinite(project.fps) || project.fps < 1 || project.fps > 120
    || !Number.isInteger(project.size) || project.size < 1 || project.size > 2048) {
    throw new Error("The video project has invalid frame rate or dimensions.");
  }
  if (!Array.isArray(project.frames) || project.frames.length === 0 || project.frames.length > MAX_FRAMES) {
    throw new Error("The video project has an invalid frame count.");
  }

  const decodedFrames = [];
  let previousShapes = null;
  let previousCount = 0;
  let previousFrameIndex = -1;
  let decodedBytes = 0;
  for (let index = 0; index < project.frames.length; index += 1) {
    const frame = project.frames[index];
    if (!frame || typeof frame !== "object"
      || !Number.isFinite(frame.timestamp) || frame.timestamp < 0) {
      throw new Error(`Invalid metadata in video frame ${index + 1}.`);
    }
    if (project.version === 1) {
      if (frame.genome === null) {
        decodedFrames.push(null);
        continue;
      }
      const decoded = decodeShapes(frame.genome, frame.count, index);
      decodedBytes += decoded.count * SHAPE_BYTES;
      if (decodedBytes > MAX_DECODED_BYTES) throw new Error("The video project is too large to load.");
      decodedFrames.push({ count: decoded.count, genome: decoded.genome });
      previousShapes = decoded.shapes;
      previousCount = decoded.count;
      previousFrameIndex = index;
      continue;
    }

    if (frame.count === 0 && frame.keyframe === undefined && frame.base === undefined && frame.changes === undefined) {
      decodedFrames.push(null);
      continue;
    }

    let decoded;
    if (Array.isArray(frame.keyframe)) {
      decoded = decodeShapes(frame.keyframe, frame.count, index);
    } else {
      if (!Number.isInteger(frame.base) || frame.base !== previousFrameIndex
        || frame.count !== previousCount || !previousShapes || !Array.isArray(frame.changes)) {
        throw new Error(`Video frame ${index + 1} has an invalid delta reference.`);
      }
      const shapes = previousShapes.map((shape) => shape.slice());
      const changedIndices = new Set();
      for (const change of frame.changes) {
        if (!Array.isArray(change) || change.length !== 2
          || !Number.isInteger(change[0]) || change[0] < 0 || change[0] >= frame.count
          || changedIndices.has(change[0])) {
          throw new Error(`Invalid shape delta in video frame ${index + 1}.`);
        }
        changedIndices.add(change[0]);
        shapes[change[0]] = validateShape(change[1], index, change[0]);
      }
      decoded = decodeShapes(shapes, frame.count, index);
    }
    decodedBytes += decoded.count * SHAPE_BYTES;
    if (decodedBytes > MAX_DECODED_BYTES) throw new Error("The video project is too large to load.");
    decodedFrames.push({ count: decoded.count, genome: decoded.genome });
    previousShapes = decoded.shapes;
    previousCount = decoded.count;
    previousFrameIndex = index;
  }

  if (!decodedFrames.some(Boolean)) throw new Error("The video project contains no evolved frames.");
  return {
    fps: project.fps,
    size: project.size,
    name: typeof project.name === "string" ? project.name : "video-project",
    frames: decodedFrames
  };
}

export function serializeVideoProjectToon(project) {
  if (!project || project.format !== "form-signal-video" || project.version !== 2
    || project.encoding !== "shape-replacement-delta-v1") {
    throw new Error("Only version 2 video projects can be saved as TOON.");
  }
  if (!Number.isFinite(project.fps) || project.fps < 1 || project.fps > 120
    || !Number.isInteger(project.size) || project.size < 1 || project.size > 2048
    || !Array.isArray(project.frames) || project.frames.length === 0 || project.frames.length > MAX_FRAMES) {
    throw new Error("The video project has invalid metadata.");
  }

  const frameRows = [];
  const shapeRows = [];
  let previousFrameIndex = -1;
  let previousCount = 0;
  for (let frameIndex = 0; frameIndex < project.frames.length; frameIndex += 1) {
    const frame = project.frames[frameIndex];
    if (!frame || !Number.isFinite(frame.timestamp) || frame.timestamp < 0
      || !Number.isInteger(frame.count) || frame.count < 0 || frame.count > MAX_SHAPES) {
      throw new Error(`Invalid metadata in video frame ${frameIndex + 1}.`);
    }
    if (frame.count === 0) {
      if (frame.keyframe !== undefined || frame.base !== undefined || frame.changes !== undefined) {
        throw new Error(`Invalid empty frame ${frameIndex + 1}.`);
      }
      frameRows.push(`${frame.timestamp},0,empty,-`);
      continue;
    }
    if (Array.isArray(frame.keyframe)) {
      validateFrameCount(frame.count, frameIndex);
      if (frame.keyframe.length !== frame.count || frame.base !== undefined || frame.changes !== undefined) {
        throw new Error(`Invalid keyframe ${frameIndex + 1}.`);
      }
      frameRows.push(`${frame.timestamp},${frame.count},keyframe,-`);
      for (let shapeIndex = 0; shapeIndex < frame.keyframe.length; shapeIndex += 1) {
        const shape = validateShape(frame.keyframe[shapeIndex], frameIndex, shapeIndex);
        shapeRows.push(serializeShapeRow(frameIndex, shapeIndex, shape));
      }
      previousCount = frame.count;
      previousFrameIndex = frameIndex;
    } else {
      if (frame.base !== previousFrameIndex || frame.count !== previousCount
        || !Array.isArray(frame.changes) || frame.keyframe !== undefined) {
        throw new Error(`Invalid delta reference in video frame ${frameIndex + 1}.`);
      }
      const changedIndices = new Set();
      frameRows.push(`${frame.timestamp},${frame.count},delta,${frame.base}`);
      for (const change of frame.changes) {
        if (!Array.isArray(change) || change.length !== 2) {
          throw new Error(`Invalid shape delta in video frame ${frameIndex + 1}.`);
        }
        const [shapeIndex, shape] = change;
        if (!Number.isInteger(shapeIndex) || shapeIndex < 0 || shapeIndex >= frame.count
          || changedIndices.has(shapeIndex)) {
          throw new Error(`Invalid shape delta in video frame ${frameIndex + 1}.`);
        }
        changedIndices.add(shapeIndex);
        shapeRows.push(serializeShapeRow(
          frameIndex,
          shapeIndex,
          validateShape(shape, frameIndex, shapeIndex)
        ));
      }
      previousFrameIndex = frameIndex;
    }
  }
  if (previousFrameIndex < 0) throw new Error("The video project contains no evolved frames.");

  return [
    "format: form-signal-video",
    "version: 2",
    `encoding: shape-replacement-delta-v1`,
    `fps: ${project.fps}`,
    `size: ${project.size}`,
    `name: ${JSON.stringify(typeof project.name === "string" && project.name ? project.name : "video-project")}`,
    `frames[${frameRows.length}]{timestamp,count,kind,base}:`,
    ...frameRows,
    `shapes[${shapeRows.length}]{frame,shape,vertices,r,g,b,opacity,points}:`,
    ...shapeRows,
    ""
  ].join("\n");
}

function serializeShapeRow(frameIndex, shapeIndex, shape) {
  const vertexCount = (shape.length - 4) / 2;
  return [frameIndex, shapeIndex, vertexCount, ...shape].join(",");
}

function parseToonNumber(value) {
  const text = value.trim();
  if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return NaN;
  return Number(text);
}

export function parseVideoProjectToon(text) {
  if (typeof text !== "string") throw new Error("The video TOON project must be text.");
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).map((line) => line.trim());
  if (lines[0] !== "format: form-signal-video") {
    throw new Error("Unsupported video TOON project: expected `format: form-signal-video`.");
  }
  const metadata = new Map();
  for (const line of lines.slice(1)) {
    const match = line.match(/^([a-z]+):\s*(.*)$/);
    if (match) metadata.set(match[1], match[2]);
  }
  if (metadata.get("version") !== "2" || metadata.get("encoding") !== "shape-replacement-delta-v1") {
    throw new Error("Unsupported video TOON version or encoding.");
  }
  const frameHeaderIndex = lines.findIndex((line) => /^frames\[\d+\]\{timestamp,count,kind,base\}:$/.test(line));
  const shapeHeaderIndex = lines.findIndex((line) => /^shapes\[\d+\]\{frame,shape,vertices,r,g,b,opacity,points\}:$/.test(line));
  if (frameHeaderIndex < 0 || shapeHeaderIndex <= frameHeaderIndex) {
    throw new Error("The video TOON project is missing its frames or shapes table.");
  }
  const frameHeader = lines[frameHeaderIndex].match(/^frames\[(\d+)\]/);
  const shapeHeader = lines[shapeHeaderIndex].match(/^shapes\[(\d+)\]/);
  const frameCount = Number(frameHeader[1]);
  const shapeRowCount = Number(shapeHeader[1]);
  const frameRows = lines.slice(frameHeaderIndex + 1, shapeHeaderIndex).filter(Boolean);
  const shapeRows = lines.slice(shapeHeaderIndex + 1).filter(Boolean);
  if (frameRows.length !== frameCount || shapeRows.length !== shapeRowCount) {
    throw new Error("The video TOON table counts do not match their rows.");
  }

  let name = "video-project";
  if (metadata.has("name")) {
    try {
      name = JSON.parse(metadata.get("name"));
    } catch {
      throw new Error("The video TOON project name is invalid.");
    }
    if (typeof name !== "string") throw new Error("The video TOON project name must be text.");
  }
  const frames = frameRows.map((row, frameIndex) => {
    const values = row.split(",");
    if (values.length !== 4) throw new Error(`Invalid frame row ${frameIndex + 1}.`);
    const timestamp = parseToonNumber(values[0]);
    const count = parseToonNumber(values[1]);
    const kind = values[2].trim();
    const base = values[3].trim() === "-" ? null : parseToonNumber(values[3]);
    if (!Number.isFinite(timestamp) || !Number.isInteger(count)
      || (base !== null && !Number.isInteger(base))) {
      throw new Error(`Invalid frame values on TOON row ${frameIndex + 1}.`);
    }
    return { timestamp, count, kind, base, shapes: [] };
  });

  const seenShapeIndices = frames.map(() => new Set());
  for (let rowIndex = 0; rowIndex < shapeRows.length; rowIndex += 1) {
    const values = shapeRows[rowIndex].split(",").map(parseToonNumber);
    const [frameIndex, shapeIndex, vertexCount] = values;
    if (values.some((value) => !Number.isFinite(value))
      || !Number.isInteger(frameIndex) || frameIndex < 0 || frameIndex >= frames.length
      || !Number.isInteger(shapeIndex) || shapeIndex < 0 || !Number.isInteger(vertexCount)
      || vertexCount < 3 || vertexCount > MAX_VERTICES || values.length !== 7 + vertexCount * 2
      || seenShapeIndices[frameIndex].has(shapeIndex)) {
      throw new Error(`Invalid shape row ${rowIndex + 1} in the video TOON project.`);
    }
    seenShapeIndices[frameIndex].add(shapeIndex);
    frames[frameIndex].shapes.push({
      index: shapeIndex,
      values: values.slice(3)
    });
  }

  const projectFrames = frames.map((frame, frameIndex) => {
    const orderedShapes = frame.shapes
      .sort((left, right) => left.index - right.index)
      .map((shape) => shape.values);
    if (frame.kind === "empty") {
      if (frame.count !== 0 || frame.base !== null || orderedShapes.length) {
        throw new Error(`Invalid empty frame ${frameIndex + 1}.`);
      }
      return { timestamp: frame.timestamp, count: 0 };
    }
    if (frame.kind === "keyframe") {
      if (frame.base !== null || orderedShapes.length !== frame.count
        || orderedShapes.some((_, index) => !seenShapeIndices[frameIndex].has(index))) {
        throw new Error(`Invalid keyframe ${frameIndex + 1}.`);
      }
      return { timestamp: frame.timestamp, count: frame.count, keyframe: orderedShapes };
    }
    if (frame.kind === "delta") {
      if (frame.base === null || frame.count < 1
        || frame.shapes.some((shape) => shape.index >= frame.count)) {
        throw new Error(`Invalid delta frame ${frameIndex + 1}.`);
      }
      return {
        timestamp: frame.timestamp,
        count: frame.count,
        base: frame.base,
        changes: frame.shapes.map((shape) => [shape.index, shape.values])
      };
    }
    throw new Error(`Unknown frame kind "${frame.kind}" in row ${frameIndex + 1}.`);
  });

  return {
    format: "form-signal-video",
    version: 2,
    encoding: metadata.get("encoding"),
    fps: Number(metadata.get("fps")),
    size: Number(metadata.get("size")),
    name,
    frames: projectFrames
  };
}
