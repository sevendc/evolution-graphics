import { mutationShader, evaluationShader, finalizeShader, rasterShader, guideShader } from "./gpu/shaders.js";
import { downloadBlob, parseToonGenome, safeFilename, serializeJavaScriptGenome, serializeToonGenome } from "./genome.js";
import {
  decodeVideoProject,
  encodeVideoProject,
  parseVideoProjectToon,
  serializeVideoProjectToon
} from "./video-project.js";
import { drawSourceCover, loadImageFile as loadTargetImage, loadVideoFile as loadTargetVideo, makeSampleArtwork } from "./media.js";
import {
  AUTO_FOCUS_DURATION,
  AUTO_FOCUS_FIRST_GENERATION,
  AUTO_FOCUS_INTERVAL,
  FOCUS_DURATION_GENERATIONS,
  createFocusController
} from "./focus.js";
import { bindApplicationEvents } from "./ui/events.js";
import { createAutoModeScheduler } from "./auto-mode.js";

let SIZE = 160;
let IMAGE_BYTES_PER_ROW = Math.ceil(SIZE * 4 / 256) * 256;
const REPORT_EVERY = 5;
const MAX_POPULATION = 2048;
const MAX_SHAPES = 512;
const MAX_VERTICES = 16;
const SHAPE_FLOATS = MAX_VERTICES * 2 + 8;
const SHAPE_BYTES = SHAPE_FLOATS * Float32Array.BYTES_PER_ELEMENT;
const SCORE_NORMALIZER = 160 * 160 * 4 * 10000;
const CANDIDATE_BATCH_SIZE = 512;
const MAX_ATLAS_PIXELS = 23 * 23 * 160 * 160;
const targetCanvas = document.querySelector("#targetCanvas");
const resultCanvas = document.querySelector("#resultCanvas");
const targetContext = targetCanvas.getContext("2d", { willReadFrequently: true });
const resultContext = resultCanvas.getContext("2d");
const imageInput = document.querySelector("#imageInput");
const videoInput = document.querySelector("#videoInput");
const videoTargetCanvas = document.querySelector("#videoTargetCanvas");
const videoResultCanvas = document.querySelector("#videoResultCanvas");
const videoTargetContext = videoTargetCanvas.getContext("2d");
const videoResultContext = videoResultCanvas.getContext("2d");
const videoPreviewCanvas = document.querySelector("#videoPreviewCanvas");
const videoPreviewContext = videoPreviewCanvas.getContext("2d");
const videoLoadPanel = document.querySelector("#videoLoadPanel");
const videoLoadingText = document.querySelector("#videoLoadingText");
const videoLoadingProgress = document.querySelector("#videoLoadingProgress");
const videoFrameProgressCanvas = document.querySelector("#videoFrameProgressBar");
const videoFrameProgressContext = videoFrameProgressCanvas.getContext("2d");
const videoFrameProgressTrack = document.querySelector("#videoFrameProgressTrack");
const videoPlaybackMarker = document.querySelector("#videoPlaybackMarker");
const videoPlaybackSlider = document.querySelector("#videoPlaybackSlider");
const videoProjectInput = document.querySelector("#videoProjectInput");
const videoExportPanel = document.querySelector("#videoExportPanel");
const videoExportText = document.querySelector("#videoExportText");
const videoExportProgress = document.querySelector("#videoExportProgress");
const resolutionSelect = document.querySelector("#resolutionSelect");
const runButton = document.querySelector("#runButton");
const resetButton = document.querySelector("#resetButton");
const notice = document.querySelector("#notice");
const gpuStatus = document.querySelector("#gpuStatus");
const gpuStatusText = document.querySelector("#gpuStatusText");
const triangleRange = document.querySelector("#triangleRange");
const mutationRange = document.querySelector("#mutationRange");
const structureRange = document.querySelector("#structureRange");
const complexityRange = document.querySelector("#complexityRange");
const populationRange = document.querySelector("#populationRange");
const decimateRange = document.querySelector("#decimateRange");
const focusRange = document.querySelector("#focusRange");
const selectionOverlay = document.querySelector("#selectionOverlay");
const selectionBox = document.querySelector("#selectionBox");
const imageSelectionOverlayContainer = selectionOverlay.parentElement;
const toonText = document.querySelector("#toonText");
const toonFileInput = document.querySelector("#toonFileInput");
const autoModeButton = document.querySelector("#autoModeButton");
const autoModeStatus = document.querySelector("#autoModeStatus");






let adapter;
let device;
let gpu = null;
let generation = 0;
let bestError = Infinity;
let initialError = Infinity;
let running = false;
let targetLoaded = false;
let targetBitmap = null;
let videoFrames = [];
let videoFrameIndex = 0;
let videoFrameStartGeneration = 0;
let videoMode = false;
let videoSourceAvailable = false;
let videoFps = 30;
let videoAcceptedGenomes = [];
let videoPlaybackIndex = 0;
let videoPlayTimer = null;
let videoPlaying = false;
let videoExporting = false;
let sampleTarget = true;
let resolutionChanging = false;
let cameraStream = null;
let busy = false;
let lastReportTime = 0;
let lastReportGeneration = 0;
let generationTimes = [];
let candidateRates = [];
let candidateEvaluations = 0;
let lastReportCandidateEvaluations = 0;
let seed = Math.floor(Math.random() * 0xffffffff);
let selectedImageName = "sample";
let pendingGenome = null;
let autoMode = false;
let autoGenerations = 0;
let autoSimplifyNextGeneration = 0;
let autoSimplificationPending = false;
let autoSimplificationInProgress = false;
let autoSettingsSnapshot = null;
let autoFocusSnapshot = null;
let decimationBusy = false;
let decimationPreview = null;
let resumeAfterDecimation = false;
function hasSelectableFocusTarget() {
  const videoWorkspaceVisible = !document.querySelector("#videoWorkspace").hidden;
  return videoWorkspaceVisible
    ? videoMode && videoSourceAvailable && videoFrames.length > 0
    : targetLoaded;
}
const focusController = createFocusController({
  overlay: selectionOverlay,
  getSize: () => SIZE,
  getTargetContext: () => targetContext,
  getFocusStrength: () => Number(focusRange.value) / 100,
  canSelect: () => hasSelectableFocusTarget() && !decimationBusy && !decimationPreview,
  onChange: () => syncDecimationControls(),
  onControlsChange: () => syncFocusControls(),
  onNotice: (message) => setNotice(message)
});
const autoModeScheduler = createAutoModeScheduler({
  getState: () => ({
    autoMode,
    autoGenerations,
    candidateRates,
    gpu,
    populationRange,
    mutationRange,
    complexityRange,
    autoModeStatus,
    focus: focusController
  }),
  updateControlLabels,
  reportEvery: REPORT_EVERY
});

function setNotice(message, isError = false) {
  notice.textContent = message;
  notice.classList.toggle("error", isError);
}

function setVideoLoading(message, current, total) {
  videoLoadPanel.hidden = false;
  videoLoadingText.textContent = message;
  if (Number.isFinite(total) && total > 0) {
    videoLoadingProgress.max = total;
    videoLoadingProgress.value = current || 0;
  } else {
    videoLoadingProgress.removeAttribute("value");
  }
}

function setGpuState(state, label) {
  gpuStatus.classList.toggle("ready", state === "ready");
  gpuStatus.classList.toggle("error", state === "error");
  gpuStatusText.textContent = label;
}

function updateControlLabels() {
  const count = Number(triangleRange.value);
  document.querySelector("#triangleValue").textContent = count;
  document.querySelector("#footerTriangleCount").textContent = count;
  updateGenomeSize(count);
  document.querySelector("#mutationValue").textContent = Number(mutationRange.value).toFixed(3);
  document.querySelector("#structureValue").textContent = `${Number(structureRange.value).toFixed(1)}%`;
  document.querySelector("#complexityValue").textContent = complexityRange.value;
  document.querySelector("#populationValue").textContent = populationRange.value;
  document.querySelector("#decimateValue").textContent = `${decimateRange.value}%`;
  document.querySelector("#focusValue").textContent = `${focusRange.value}%`;
  syncFocusControls();
  syncDecimationControls();
  syncVideoFrameUi();
}

function syncDecimationControls() {
  const operationLocked = decimationBusy || decimationPreview !== null || resolutionChanging;
  const locked = operationLocked || autoMode;
  const unavailable = !gpu?.ready || !Number.isFinite(bestError);
  selectionOverlay.setAttribute("aria-disabled", String(!hasSelectableFocusTarget() || locked));
  for (const id of ["uploadButton", "sampleButton", "toonUploadButton", "toonImportButton", "imageInput", "videoInput", "videoProjectInput", "toonFileInput", "toonText", "cameraButton", "captureButton"]) {
    const control = document.querySelector(`#${id}`);
    if (control) control.disabled = locked;
  }
  runButton.disabled = locked || !gpu?.ready;
  resetButton.disabled = locked || !gpu?.ready;
  triangleRange.disabled = locked || running;
  resolutionSelect.disabled = locked || running || !gpu?.ready;
  mutationRange.disabled = locked;
  structureRange.disabled = locked;
  complexityRange.disabled = locked;
  populationRange.disabled = locked;
  decimateRange.disabled = locked;
  document.querySelector("#decimateButton").disabled = locked || unavailable || gpu.count < 2;
  document.querySelector("#keepDecimationButton").disabled = !decimationPreview || decimationBusy;
  document.querySelector("#discardDecimationButton").disabled = !decimationPreview || decimationBusy;
  document.querySelector("#saveImageButton").disabled = locked || unavailable;
  document.querySelector("#saveDnaButton").disabled = locked || unavailable;
  document.querySelector("#saveJavaScriptButton").disabled = locked || unavailable;
  autoModeButton.disabled = autoMode ? false : operationLocked || !gpu?.ready || !targetLoaded;
  autoModeButton.textContent = autoMode ? "Stop auto mode" : "Auto mode";
  syncFocusControls(locked);
}

function syncFocusControls(locked = decimationBusy || decimationPreview !== null || autoMode) {
  const region = focusController.region;
  const remaining = focusController.generationsRemaining;
  document.querySelector("#clearFocusButton").disabled = !region || locked;
  focusRange.disabled = !region || locked || !hasSelectableFocusTarget();
  document.querySelector("#focusHelp").textContent = region
    ? autoMode
      ? `Auto focus active (${remaining} generations remaining); it will return to global guidance automatically.`
      : `Focus area active (${remaining} generations remaining). Drag on the ${videoMode ? "source frame" : "target image"} to replace it, or clear it to return to global guidance.`
    : autoMode
      ? `Auto mode starts brief focus passes at generation ${AUTO_FOCUS_FIRST_GENERATION}, then every ${AUTO_FOCUS_INTERVAL.toLocaleString()} generations, prioritizing detailed regions.`
      : !hasSelectableFocusTarget()
        ? "Load a target image or source video to select a focus area for guided mutations."
        : `Drag a rectangle on the ${videoMode ? "source frame" : "target image"} to guide mutations toward that area. Focus expires after ${FOCUS_DURATION_GENERATIONS} generations.`;
  const visibleRegion = focusController.draftRegion || region;
  selectionBox.style.display = visibleRegion ? "block" : "none";
  if (visibleRegion) {
    selectionBox.style.left = `${visibleRegion.x0 * 100}%`;
    selectionBox.style.top = `${visibleRegion.y0 * 100}%`;
    selectionBox.style.width = `${(visibleRegion.x1 - visibleRegion.x0) * 100}%`;
    selectionBox.style.height = `${(visibleRegion.y1 - visibleRegion.y0) * 100}%`;
  }
}

function updateGenomeSize(count) {
  document.querySelector("#genomeStat").textContent = `${(count * SHAPE_BYTES / 1024).toFixed(2)} KB DNA`;
}

function makeSample() {
  if (autoMode) return;
  targetBitmap?.close();
  targetBitmap = null;
  videoMode = false;
  videoSourceAvailable = false;
  videoFrames = [];
  sampleTarget = true;
  makeSampleArtwork(targetContext, SIZE);
  selectedImageName = "sample";
  targetReady().catch(reportError);
}

function setTargetBitmap(bitmap) {
  targetBitmap?.close();
  targetBitmap = bitmap;
  sampleTarget = false;
}

function getCandidateAtlasLayout() {
  const maxDimension = device.limits.maxTextureDimension2D;
  if (SIZE > maxDimension) {
    throw new Error(`The selected ${SIZE} × ${SIZE} working size is not supported by this GPU.`);
  }
  const maxColumns = Math.floor(maxDimension / SIZE);
  const maxCells = maxColumns * maxColumns;
  const pixelBudgetCells = Math.floor(MAX_ATLAS_PIXELS / (SIZE * SIZE));
  const batchSize = Math.max(1, Math.min(CANDIDATE_BATCH_SIZE, maxCells, pixelBudgetCells));
  const atlasColumns = Math.min(maxColumns, Math.ceil(Math.sqrt(batchSize)));
  const atlasRows = Math.ceil(batchSize / atlasColumns);
  return { batchSize, atlasColumns, atlasRows };
}

async function changeWorkingResolution() {
  if (autoMode) {
    setNotice("Stop Auto mode before changing the working image size.", true);
    return;
  }
  if (!Array.from(resolutionSelect.options).some((option) => option.value === resolutionSelect.value)) {
    resolutionSelect.value = String(SIZE);
    setNotice("Choose one of the listed working image sizes.", true);
    return;
  }
  const newSize = Number(resolutionSelect.value);
  if (newSize === SIZE) return;
  resolutionChanging = true;
  setRunning(false);
  syncDecimationControls();
  try {
    await waitForEvolutionToStop();
    SIZE = newSize;
    IMAGE_BYTES_PER_ROW = Math.ceil(SIZE * 4 / 256) * 256;
    targetCanvas.width = SIZE;
    targetCanvas.height = SIZE;
    resultCanvas.width = SIZE;
    resultCanvas.height = SIZE;
    if (targetBitmap) {
      drawSourceCover(targetBitmap, targetContext, SIZE);
    } else if (sampleTarget) {
      makeSampleArtwork(targetContext, SIZE);
    } else {
      setNotice("The original target image is no longer available. Upload it again to change working size.", true);
      return;
    }
    await targetReady();
  } finally {
    resolutionChanging = false;
    syncDecimationControls();
  }
}

async function waitForEvolutionToStop() {
  while (busy) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function disposeGpu() {
  if (!gpu) return;
  gpu.targetTexture.destroy();
  gpu.outputTexture.destroy();
  gpu.candidateAtlas.destroy();
  gpu.candidateBuffer.destroy();
  gpu.bestBuffer.destroy();
  gpu.scoreBuffer.destroy();
  gpu.bestScoreBuffer.destroy();
  gpu.candidateCountsBuffer.destroy();
  gpu.bestCountBuffer.destroy();
  gpu.errorMapBuffer.destroy();
  gpu.paramsBuffer.destroy();
  gpu.scoreReadback.destroy();
  gpu.countReadback.destroy();
  gpu.imageReadback.destroy();
  gpu.dnaReadback.destroy();
  gpu.decimationScoreReadback.destroy();
  gpu.autoFocusReadback.destroy();
  gpu = null;
}

async function targetReady() {
  if (autoMode && !videoMode) endAutoMode("Auto mode stopped because the target image changed.");
  setRunning(false);
  decimationPreview = null;
  decimationBusy = false;
  resumeAfterDecimation = false;
  focusController.reset();
  document.querySelector("#decimateReview").hidden = true;
  document.querySelector("#decimateSummary").textContent = "";
  targetLoaded = true;
  const count = Number(triangleRange.value);
  resultContext.clearRect(0, 0, SIZE, SIZE);
  document.querySelector("#fitnessValue").textContent = "—";
  document.querySelector("#fitnessNote").innerHTML = "Lower is closer<br>to the target";
  document.querySelector("#generationStat").textContent = "0";
  document.querySelector("#liveTriangleStat").textContent = count;
  document.querySelector("#improvementStat").textContent = "—";
  document.querySelector("#rateStat").textContent = "—";
  document.querySelector("#rateDetail").textContent = "—";
  updateGenomeSize(count);
  document.querySelector("#progressFill").style.width = "0%";
  generation = 0;
  bestError = Infinity;
  initialError = Infinity;
  generationTimes = [];
  runButton.disabled = true;
  resetButton.disabled = true;
  document.querySelector("#saveImageButton").disabled = true;
  document.querySelector("#saveDnaButton").disabled = true;
  runButton.innerHTML = "▶ &nbsp; Start evolution";
  if (gpu) gpu.ready = false;
  await waitForEvolutionToStop();
  syncDecimationControls();
  disposeGpu();
  if (device) await initializeEvolution();
  else await initializeGpu();
}

function createBuffer(size, usage) {
  return device.createBuffer({ size, usage });
}

function createPipeline(code, label) {
  const module = device.createShaderModule({ code, label });
  return device.createComputePipeline({ label, layout: "auto", compute: { module, entryPoint: "main" } });
}

function createRasterPipeline(code) {
  const module = device.createShaderModule({ code, label: "rasterize candidate shapes" });
  return device.createRenderPipeline({
    label: "rasterize candidate shapes",
    layout: "auto",
    vertex: { module, entryPoint: "vertexMain" },
    fragment: {
      module,
      entryPoint: "fragmentMain",
      targets: [{
        format: "rgba8unorm",
        blend: {
          color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
          alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" }
        }
      }]
    },
    primitive: { topology: "triangle-list" }
  });
}

async function initializeGpu() {
  if (!navigator.gpu) {
    setGpuState("error", "WebGPU unavailable");
    setNotice("WebGPU is not available in this browser. Try a recent Chrome or Edge over HTTPS or localhost.", true);
    return;
  }
  setGpuState("pending", "Requesting GPU");
  adapter = await navigator.gpu.requestAdapter();
  if (!adapter) {
    setGpuState("error", "No compatible GPU");
    setNotice("The browser could not find a WebGPU-compatible adapter.", true);
    return;
  }
  device = await adapter.requestDevice();
  device.lost.then((info) => {
    if (autoMode) endAutoMode("Auto mode stopped because the GPU device was lost.");
    gpu = null;
    running = false;
    syncDecimationControls();
    setGpuState("error", "GPU device lost");
    setNotice(`The GPU device was lost${info.message ? `: ${info.message}` : "."}`, true);
  });
  await initializeEvolution();
}

async function initializeEvolution() {
  if (!device || !targetLoaded) return;
  const count = Number(triangleRange.value);
  const population = Number(populationRange.value);
  const atlasLayout = getCandidateAtlasLayout();
  const maxGenomeBytes = MAX_SHAPES * SHAPE_BYTES;
  const candidateBytes = maxGenomeBytes * atlasLayout.batchSize;
  if (pendingGenome && pendingGenome.length !== count * SHAPE_FLOATS) {
    throw new Error("The loaded TOON genome size does not match the shape count control.");
  }
  const targetTexture = device.createTexture({
    label: "target image",
    size: [SIZE, SIZE],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT
  });
  device.queue.copyExternalImageToTexture(
    { source: targetCanvas },
    { texture: targetTexture },
    [SIZE, SIZE]
  );
  const outputTexture = device.createTexture({
    label: "best candidate render",
    size: [SIZE, SIZE],
    format: "rgba8unorm",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
  });
  const candidateAtlas = device.createTexture({
    label: "candidate render atlas",
    size: [atlasLayout.atlasColumns * SIZE, atlasLayout.atlasRows * SIZE],
    format: "rgba8unorm",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
  });
  const candidateBuffer = createBuffer(candidateBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
  const bestBuffer = createBuffer(maxGenomeBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
  const scoreBuffer = createBuffer(MAX_POPULATION * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
  const bestScoreBuffer = createBuffer(4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
  const candidateCountsBuffer = createBuffer(MAX_POPULATION * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const bestCountBuffer = createBuffer(4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST);
  const errorMapBuffer = createBuffer(SIZE * SIZE * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
  const paramsBuffer = createBuffer(64, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const scoreReadback = createBuffer(4, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  const countReadback = createBuffer(4, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  const imageReadback = createBuffer(IMAGE_BYTES_PER_ROW * SIZE, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  const dnaReadback = createBuffer(maxGenomeBytes, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  const decimationScoreReadback = createBuffer(MAX_POPULATION * 4, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  const autoFocusReadback = createBuffer(SIZE * SIZE * 4, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);

  const mutatePipeline = createPipeline(mutationShader, "mutate genome");
  const evaluatePipeline = createPipeline(evaluationShader, "render and score candidate");
  const finalizePipeline = createPipeline(finalizeShader, "keep best genome");
  const guidePipeline = createPipeline(guideShader, "build residual error map");
  const rasterPipeline = createRasterPipeline(rasterShader);

  const mutateGroup = device.createBindGroup({
    layout: mutatePipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: candidateBuffer } },
      { binding: 1, resource: { buffer: bestBuffer } },
      { binding: 2, resource: { buffer: paramsBuffer } },
      { binding: 3, resource: { buffer: bestCountBuffer } },
      { binding: 4, resource: { buffer: candidateCountsBuffer } },
      { binding: 5, resource: { buffer: errorMapBuffer } },
      { binding: 6, resource: targetTexture.createView() }
    ]
  });
  const evaluateGroup = device.createBindGroup({
    layout: evaluatePipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: targetTexture.createView() },
      { binding: 1, resource: candidateAtlas.createView() },
      { binding: 2, resource: { buffer: scoreBuffer } },
      { binding: 3, resource: { buffer: paramsBuffer } }
    ]
  });
  const finalizeGroup = device.createBindGroup({
    layout: finalizePipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: candidateBuffer } },
      { binding: 1, resource: { buffer: bestBuffer } },
      { binding: 2, resource: { buffer: scoreBuffer } },
      { binding: 3, resource: { buffer: bestScoreBuffer } },
      { binding: 4, resource: { buffer: paramsBuffer } },
      { binding: 5, resource: { buffer: candidateCountsBuffer } },
      { binding: 6, resource: { buffer: bestCountBuffer } }
    ]
  });
  const rasterGroup = device.createBindGroup({
    layout: rasterPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: candidateBuffer } },
      { binding: 1, resource: { buffer: candidateCountsBuffer } },
      { binding: 2, resource: { buffer: paramsBuffer } }
    ]
  });
  const bestRenderGroup = device.createBindGroup({
    layout: rasterPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: bestBuffer } },
      { binding: 1, resource: { buffer: candidateCountsBuffer } },
      { binding: 2, resource: { buffer: paramsBuffer } }
    ]
  });
  const guideGroup = device.createBindGroup({
    layout: guidePipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: targetTexture.createView() },
      { binding: 1, resource: outputTexture.createView() },
      { binding: 2, resource: { buffer: errorMapBuffer } }
    ]
  });
  gpu = {
    ready: true, count, population, ...atlasLayout, genomeBytes: maxGenomeBytes, candidateBytes, targetTexture, outputTexture, candidateAtlas,
    candidateBuffer, bestBuffer, scoreBuffer, bestScoreBuffer, candidateCountsBuffer, bestCountBuffer, errorMapBuffer, paramsBuffer,
    scoreReadback, countReadback, imageReadback, dnaReadback, decimationScoreReadback, autoFocusReadback,
    mutatePipeline, evaluatePipeline, finalizePipeline, guidePipeline, rasterPipeline,
    mutateGroup, evaluateGroup, finalizeGroup, guideGroup, rasterGroup, bestRenderGroup,
    hasGuidance: false,
    importedGenome: pendingGenome !== null
  };
  if (pendingGenome) device.queue.writeBuffer(bestBuffer, 0, pendingGenome);
  device.queue.writeBuffer(bestCountBuffer, 0, new Uint32Array([count]));
  device.queue.writeBuffer(bestScoreBuffer, 0, new Uint32Array([0xffffffff]));
  device.queue.writeBuffer(scoreBuffer, 0, new Uint32Array([0]));
  generation = 0;
  focusController.generationsRemaining = focusController.region ? FOCUS_DURATION_GENERATIONS : 0;
  bestError = Infinity;
  initialError = Infinity;
  generationTimes = [];
  candidateRates = [];
  candidateEvaluations = 0;
  lastReportTime = 0;
  lastReportGeneration = 0;
  lastReportCandidateEvaluations = 0;
  resultContext.clearRect(0, 0, SIZE, SIZE);
  document.querySelector("#fitnessValue").textContent = "—";
  document.querySelector("#fitnessNote").innerHTML = "Lower is closer<br>to the target";
  document.querySelector("#generationStat").textContent = "0";
  document.querySelector("#liveTriangleStat").textContent = count;
  document.querySelector("#improvementStat").textContent = "—";
  document.querySelector("#rateStat").textContent = "—";
  document.querySelector("#rateDetail").textContent = "—";
  document.querySelector("#progressFill").style.width = "0%";
  document.querySelector("#triangleValue").textContent = String(count);
  document.querySelector("#footerTriangleCount").textContent = String(count);
  updateGenomeSize(count);
  runButton.disabled = false;
  resetButton.disabled = false;
  document.querySelector("#saveImageButton").disabled = true;
  document.querySelector("#saveDnaButton").disabled = true;
  resetButton.disabled = false;
  document.querySelector("#resolutionCaption").textContent = `${SIZE} × ${SIZE} working resolution`;
  setGpuState("ready", adapter.info?.description || "WebGPU ready");
  setNotice(pendingGenome
    ? `TOON genome loaded (${count} shapes). Start evolution to mutate and score it against the target.`
    : "Ready to evolve. The first generation starts from a random shape genome.");
  syncDecimationControls();
}

function writeParams(initial, batchStart = 0, batchCount = gpu.population) {
  const data = new ArrayBuffer(64);
  const view = new DataView(data);
  view.setUint32(0, gpu.count, true);
  view.setUint32(4, gpu.atlasColumns, true);
  view.setUint32(8, seed >>> 0, true);
  view.setUint32(12, initial, true);
  view.setFloat32(16, Number(mutationRange.value), true);
  view.setUint32(20, gpu.hasGuidance ? 1 : 0, true);
  view.setUint32(24, batchStart, true);
  view.setUint32(28, batchCount, true);
  view.setFloat32(32, Number(structureRange.value) / 100, true);
  view.setUint32(44, Number(complexityRange.value), true);
  focusController.writeParams(view);
  seed = (seed + 0x6d2b79f5) >>> 0;
  device.queue.writeBuffer(gpu.paramsBuffer, 0, data);
}

async function submitGeneration() {
  const initial = generation === 0 ? (gpu.importedGenome ? 2 : 1) : 0;
  for (let batchStart = 0; batchStart < gpu.population; batchStart += gpu.batchSize) {
    const batchCount = Math.min(gpu.batchSize, gpu.population - batchStart);
    writeParams(initial, batchStart, batchCount);
    const encoder = device.createCommandEncoder({ label: `generation ${generation + 1}, candidates ${batchStart + 1}-${batchStart + batchCount}` });
    encoder.clearBuffer(gpu.scoreBuffer, batchStart * 4, batchCount * 4);

    const mutatePass = encoder.beginComputePass();
    mutatePass.setPipeline(gpu.mutatePipeline);
    mutatePass.setBindGroup(0, gpu.mutateGroup);
    mutatePass.dispatchWorkgroups(Math.ceil(MAX_SHAPES / 64), batchCount);
    mutatePass.end();

    const renderPass = encoder.beginRenderPass({
      label: "rasterize candidate batch",
      colorAttachments: [{
        view: gpu.candidateAtlas.createView(),
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 1, g: 1, b: 1, a: 1 }
      }]
    });
    renderPass.setPipeline(gpu.rasterPipeline);
    renderPass.setBindGroup(0, gpu.rasterGroup);
    for (let localIndex = 0; localIndex < batchCount; localIndex += 1) {
      const x = (localIndex % gpu.atlasColumns) * SIZE;
      const y = Math.floor(localIndex / gpu.atlasColumns) * SIZE;
      renderPass.setViewport(x, y, SIZE, SIZE, 0, 1);
      renderPass.setScissorRect(x, y, SIZE, SIZE);
      renderPass.draw(MAX_SHAPES * (MAX_VERTICES - 2) * 3, 1, 0, localIndex);
    }
    renderPass.end();

    const evaluatePass = encoder.beginComputePass();
    evaluatePass.setPipeline(gpu.evaluatePipeline);
    evaluatePass.setBindGroup(0, gpu.evaluateGroup);
    evaluatePass.dispatchWorkgroups(Math.ceil(SIZE / 8), Math.ceil(SIZE / 8), batchCount);
    evaluatePass.end();

    const finalizePass = encoder.beginComputePass();
    finalizePass.setPipeline(gpu.finalizePipeline);
    finalizePass.setBindGroup(0, gpu.finalizeGroup);
    finalizePass.dispatchWorkgroups(1);
    finalizePass.end();
    device.queue.submit([encoder.finish()]);
  }
  generation += 1;
  candidateEvaluations += gpu.population;
  if (autoMode) autoGenerations += 1;
  if (focusController.tick()) {
    setNotice("Focus guidance ended. Evolution continues with global guidance.");
  }
}

async function updatePreview() {
  const captureAutoFocusMap = focusController.shouldCaptureAutoFocus(autoMode, autoGenerations);
  device.queue.writeBuffer(gpu.candidateCountsBuffer, 0, new Uint32Array([gpu.count]));
  writeEvaluationParams(gpu.count, 1);
  const encoder = device.createCommandEncoder({ label: "preview best candidate" });
  const renderPass = encoder.beginRenderPass({
    label: "rasterize best candidate",
    colorAttachments: [{
      view: gpu.outputTexture.createView(),
      loadOp: "clear",
      storeOp: "store",
      clearValue: { r: 1, g: 1, b: 1, a: 1 }
    }]
  });
  renderPass.setPipeline(gpu.rasterPipeline);
  renderPass.setBindGroup(0, gpu.bestRenderGroup);
  renderPass.setViewport(0, 0, SIZE, SIZE, 0, 1);
  renderPass.setScissorRect(0, 0, SIZE, SIZE);
  renderPass.draw(MAX_SHAPES * (MAX_VERTICES - 2) * 3, 1, 0, 0);
  renderPass.end();
  const guidePass = encoder.beginComputePass();
  guidePass.setPipeline(gpu.guidePipeline);
  guidePass.setBindGroup(0, gpu.guideGroup);
  guidePass.dispatchWorkgroups(Math.ceil(SIZE / 8), Math.ceil(SIZE / 8));
  guidePass.end();
  encoder.copyBufferToBuffer(gpu.bestScoreBuffer, 0, gpu.scoreReadback, 0, 4);
  encoder.copyBufferToBuffer(gpu.bestCountBuffer, 0, gpu.countReadback, 0, 4);
  encoder.copyTextureToBuffer(
    { texture: gpu.outputTexture },
    { buffer: gpu.imageReadback, bytesPerRow: IMAGE_BYTES_PER_ROW, rowsPerImage: SIZE },
    [SIZE, SIZE]
  );
  if (captureAutoFocusMap) {
    encoder.copyBufferToBuffer(gpu.errorMapBuffer, 0, gpu.autoFocusReadback, 0, SIZE * SIZE * Float32Array.BYTES_PER_ELEMENT);
  }
  device.queue.submit([encoder.finish()]);
  gpu.hasGuidance = true;
  const readbacks = [
    gpu.scoreReadback.mapAsync(GPUMapMode.READ),
    gpu.countReadback.mapAsync(GPUMapMode.READ),
    gpu.imageReadback.mapAsync(GPUMapMode.READ)
  ];
  if (captureAutoFocusMap) readbacks.push(gpu.autoFocusReadback.mapAsync(GPUMapMode.READ));
  await Promise.all(readbacks);
  const score = new Uint32Array(gpu.scoreReadback.getMappedRange())[0];
  const count = new Uint32Array(gpu.countReadback.getMappedRange())[0];
  const paddedImage = new Uint8Array(gpu.imageReadback.getMappedRange().slice(0));
  const image = new Uint8ClampedArray(SIZE * SIZE * 4);
  for (let row = 0; row < SIZE; row += 1) {
    image.set(paddedImage.subarray(row * IMAGE_BYTES_PER_ROW, row * IMAGE_BYTES_PER_ROW + SIZE * 4), row * SIZE * 4);
  }
  gpu.scoreReadback.unmap();
  gpu.countReadback.unmap();
  gpu.imageReadback.unmap();
  const errorMap = captureAutoFocusMap
    ? new Float32Array(gpu.autoFocusReadback.getMappedRange().slice(0))
    : null;
  if (captureAutoFocusMap) gpu.autoFocusReadback.unmap();
  gpu.count = count;
  const mse = score / SCORE_NORMALIZER;
  if (Number.isFinite(mse)) {
    bestError = mse;
    if (!Number.isFinite(initialError)) initialError = mse;
    resultContext.putImageData(new ImageData(image, SIZE, SIZE), 0, 0);
    if (videoMode) videoResultContext.putImageData(new ImageData(image, SIZE, SIZE), 0, 0);
    document.querySelector("#fitnessValue").textContent = mse.toFixed(4);
    document.querySelector("#fitnessNote").innerHTML = "1×, ½×, ¼×, ⅛× scales<br>Lower is better";
    document.querySelector("#improvementStat").textContent = `${improvementPercent().toFixed(1)}%`;
    document.querySelector("#progressFill").style.width = `${Math.max(1, Math.min(100, improvementPercent()))}%`;
    document.querySelector("#saveImageButton").disabled = false;
    document.querySelector("#saveDnaButton").disabled = false;
    if (videoMode) document.querySelector("#videoAcceptNextButton").disabled = false;
  }
  document.querySelector("#generationStat").textContent = generation.toLocaleString();
  document.querySelector("#liveTriangleStat").textContent = count.toLocaleString();
  triangleRange.value = String(count);
  document.querySelector("#triangleValue").textContent = String(count);
  document.querySelector("#footerTriangleCount").textContent = String(count);
  updateGenomeSize(count);
  const now = performance.now();
  if (lastReportTime > 0) {
    const generationRate = (generation - lastReportGeneration) / ((now - lastReportTime) / 1000);
    generationTimes.push(generationRate);
    if (generationTimes.length > 5) generationTimes.shift();
    const averageGenerationRate = generationTimes.reduce((a, b) => a + b, 0) / generationTimes.length;
    const candidateRate = (candidateEvaluations - lastReportCandidateEvaluations) / ((now - lastReportTime) / 1000);
    candidateRates.push(candidateRate);
    if (candidateRates.length > 5) candidateRates.shift();
    const averageCandidateRate = candidateRates.reduce((a, b) => a + b, 0) / candidateRates.length;
    document.querySelector("#rateStat").textContent = `${averageCandidateRate.toFixed(1)}/s`;
    document.querySelector("#rateDetail").textContent = `${averageGenerationRate.toFixed(1)} generations/s`;
  }
  lastReportTime = now;
  lastReportGeneration = generation;
  lastReportCandidateEvaluations = candidateEvaluations;
  if (errorMap && autoMode) focusController.activateAutoFocus(errorMap);
  if (autoMode) autoModeScheduler.update();
  syncDecimationControls();
}

async function readBestGenome() {
  const byteLength = gpu.count * SHAPE_BYTES;
  const encoder = device.createCommandEncoder({ label: "copy best genome for simplification" });
  encoder.copyBufferToBuffer(gpu.bestBuffer, 0, gpu.dnaReadback, 0, byteLength);
  device.queue.submit([encoder.finish()]);
  await gpu.dnaReadback.mapAsync(GPUMapMode.READ, 0, byteLength);
  const genome = new Float32Array(gpu.dnaReadback.getMappedRange(0, byteLength).slice(0));
  gpu.dnaReadback.unmap();
  return genome;
}

function writeEvaluationParams(count, candidateCount, batchStart = 0) {
  const data = new ArrayBuffer(64);
  const view = new DataView(data);
  view.setUint32(0, count, true);
  view.setUint32(4, gpu.atlasColumns, true);
  view.setUint32(24, batchStart, true);
  view.setUint32(28, candidateCount, true);
  view.setUint32(44, Number(complexityRange.value), true);
  focusController.writeParams(view);
  device.queue.writeBuffer(gpu.paramsBuffer, 0, data);
}

function submitDecimationEvaluation(candidateCount, triangleCount, readbackBuffer, includePreview = false, candidateGenomes = null) {
  const candidateCounts = new Uint32Array(candidateCount);
  candidateCounts.fill(triangleCount);
  device.queue.writeBuffer(gpu.candidateCountsBuffer, 0, candidateCounts);
  for (let batchStart = 0; batchStart < candidateCount; batchStart += gpu.batchSize) {
    const batchCount = Math.min(gpu.batchSize, candidateCount - batchStart);
    if (candidateGenomes) {
      const start = batchStart * MAX_SHAPES * SHAPE_FLOATS;
      const end = (batchStart + batchCount) * MAX_SHAPES * SHAPE_FLOATS;
      device.queue.writeBuffer(gpu.candidateBuffer, 0, candidateGenomes.subarray(start, end));
    }
    writeEvaluationParams(triangleCount, batchCount, batchStart);

    const encoder = device.createCommandEncoder({ label: "score simplified genome candidates" });
    encoder.clearBuffer(gpu.scoreBuffer, batchStart * 4, batchCount * 4);
    const renderPass = encoder.beginRenderPass({
      label: "rasterize simplification candidates",
      colorAttachments: [{
        view: gpu.candidateAtlas.createView(),
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 1, g: 1, b: 1, a: 1 }
      }]
    });
    renderPass.setPipeline(gpu.rasterPipeline);
    renderPass.setBindGroup(0, gpu.rasterGroup);
    for (let localIndex = 0; localIndex < batchCount; localIndex += 1) {
      const x = (localIndex % gpu.atlasColumns) * SIZE;
      const y = Math.floor(localIndex / gpu.atlasColumns) * SIZE;
      renderPass.setViewport(x, y, SIZE, SIZE, 0, 1);
      renderPass.setScissorRect(x, y, SIZE, SIZE);
      renderPass.draw(MAX_SHAPES * (MAX_VERTICES - 2) * 3, 1, 0, localIndex);
    }
    renderPass.end();

    const evaluatePass = encoder.beginComputePass({ label: "score simplification candidates" });
    evaluatePass.setPipeline(gpu.evaluatePipeline);
    evaluatePass.setBindGroup(0, gpu.evaluateGroup);
    evaluatePass.dispatchWorkgroups(Math.ceil(SIZE / 8), Math.ceil(SIZE / 8), batchCount);
    evaluatePass.end();
    encoder.copyBufferToBuffer(gpu.scoreBuffer, batchStart * 4, readbackBuffer, batchStart * 4, batchCount * 4);
    if (includePreview) {
      encoder.copyTextureToBuffer(
        { texture: gpu.candidateAtlas },
        { buffer: gpu.imageReadback, bytesPerRow: IMAGE_BYTES_PER_ROW, rowsPerImage: SIZE },
        [SIZE, SIZE]
      );
    }
    device.queue.submit([encoder.finish()]);
  }
}

async function mapDecimationImage() {
  const paddedImage = new Uint8Array(gpu.imageReadback.getMappedRange().slice(0));
  const image = new Uint8ClampedArray(SIZE * SIZE * 4);
  for (let row = 0; row < SIZE; row += 1) {
    image.set(paddedImage.subarray(row * IMAGE_BYTES_PER_ROW, row * IMAGE_BYTES_PER_ROW + SIZE * 4), row * SIZE * 4);
  }
  return image;
}

async function simplifyGenome() {
  if (!gpu?.ready || !Number.isFinite(bestError) || gpu.count < 2 || decimationBusy || decimationPreview) return;
  resumeAfterDecimation = running;
  setRunning(false);
  decimationBusy = true;
  document.querySelector("#decimateSummary").textContent = "Pausing evolution and analyzing shape impact…";
  syncDecimationControls();
  try {
    await waitForEvolutionToStop();
    if (!gpu?.ready) throw new Error("The GPU is not ready to simplify the current genome.");

    const originalCount = gpu.count;
    const originalError = bestError;
    const genome = await readBestGenome();
    const floatsPerCandidate = MAX_SHAPES * SHAPE_FLOATS;
    const variants = new Float32Array(originalCount * floatsPerCandidate);
    for (let removedIndex = 0; removedIndex < originalCount; removedIndex += 1) {
      const offset = removedIndex * floatsPerCandidate;
      variants.set(genome.subarray(0, removedIndex * SHAPE_FLOATS), offset);
      variants.set(genome.subarray((removedIndex + 1) * SHAPE_FLOATS), offset + removedIndex * SHAPE_FLOATS);
    }

    document.querySelector("#decimateSummary").textContent = `Scoring ${originalCount} leave-one-shape-out variants…`;
    submitDecimationEvaluation(
      originalCount,
      originalCount - 1,
      gpu.decimationScoreReadback,
      false,
      variants
    );
    await gpu.decimationScoreReadback.mapAsync(GPUMapMode.READ);
    const scores = new Uint32Array(gpu.decimationScoreReadback.getMappedRange(0, originalCount * 4).slice(0));
    gpu.decimationScoreReadback.unmap();

    const requestedRemovalCount = Math.min(
      originalCount - 1,
      Math.max(1, Math.round(originalCount * Number(decimateRange.value) / 100))
    );
    const ranked = Array.from(scores, (score, index) => ({ score, index }));
    ranked.sort((a, b) => a.score - b.score);
    const removed = new Set(ranked.slice(0, requestedRemovalCount).map(({ index }) => index));
    const simplified = new Float32Array((originalCount - removed.size) * SHAPE_FLOATS);
    let destination = 0;
    for (let index = 0; index < originalCount; index += 1) {
      if (removed.has(index)) continue;
      simplified.set(genome.subarray(index * SHAPE_FLOATS, index * SHAPE_FLOATS + SHAPE_FLOATS), destination);
      destination += SHAPE_FLOATS;
    }

    device.queue.writeBuffer(gpu.candidateBuffer, 0, simplified);
    submitDecimationEvaluation(1, simplified.length / SHAPE_FLOATS, gpu.scoreReadback, true);
    await Promise.all([
      gpu.scoreReadback.mapAsync(GPUMapMode.READ),
      gpu.imageReadback.mapAsync(GPUMapMode.READ)
    ]);
    const simplifiedScore = new Uint32Array(gpu.scoreReadback.getMappedRange(0, 4))[0];
    const image = await mapDecimationImage();
    gpu.scoreReadback.unmap();
    gpu.imageReadback.unmap();
    const simplifiedError = simplifiedScore / SCORE_NORMALIZER;

    decimationPreview = {
      genome: simplified,
      count: simplified.length / SHAPE_FLOATS,
      score: simplifiedScore,
      error: simplifiedError,
      originalError
    };
    resultContext.putImageData(new ImageData(image, SIZE, SIZE), 0, 0);
    document.querySelector("#fitnessValue").textContent = simplifiedError.toFixed(4);
    document.querySelector("#fitnessNote").textContent = "Simplification preview; lower is better";
    document.querySelector("#improvementStat").textContent = "—";
    document.querySelector("#liveTriangleStat").textContent = String(decimationPreview.count);
    document.querySelector("#triangleValue").textContent = String(decimationPreview.count);
    document.querySelector("#footerTriangleCount").textContent = String(decimationPreview.count);
    triangleRange.value = String(decimationPreview.count);
    updateGenomeSize(decimationPreview.count);
    const fitnessChange = originalError > 0
      ? ((simplifiedError - originalError) / originalError) * 100
      : (simplifiedError === 0 ? 0 : Infinity);
    const changeLabel = Number.isFinite(fitnessChange) ? `${fitnessChange >= 0 ? "+" : ""}${fitnessChange.toFixed(1)}%` : "increased";
    document.querySelector("#decimateSummary").textContent =
      `Preview: ${originalCount} → ${decimationPreview.count} shapes (${removed.size} removed). ` +
      `Error: ${originalError.toFixed(4)} → ${simplifiedError.toFixed(4)} (${changeLabel}).`;
    document.querySelector("#decimateReview").hidden = false;
    syncDecimationControls();
    setNotice("Review the simplified image. Keep it to continue evolving from this genome, or discard it to restore the previous result.");
  } catch (error) {
    console.error(error);
    document.querySelector("#decimateSummary").textContent = "Simplification could not be completed; the current genome was not changed.";
    setNotice(`Could not simplify the genome: ${error instanceof Error ? error.message : String(error)}`, true);
  } finally {
    decimationBusy = false;
    syncDecimationControls();
    if (!decimationPreview) resumeEvolutionAfterDecimation();
  }
}

function resumeEvolutionAfterDecimation() {
  const shouldResume = resumeAfterDecimation;
  resumeAfterDecimation = false;
  if (shouldResume) setRunning(true);
}

function keepSimplification() {
  if (!decimationPreview || decimationBusy || !gpu?.ready) return false;
  const preview = decimationPreview;
  try {
    device.queue.writeBuffer(gpu.bestBuffer, 0, preview.genome);
    device.queue.writeBuffer(gpu.bestCountBuffer, 0, new Uint32Array([preview.count]));
    device.queue.writeBuffer(gpu.bestScoreBuffer, 0, new Uint32Array([preview.score]));
  } catch (error) {
    console.error(error);
    setNotice(`Could not keep the simplified genome: ${error instanceof Error ? error.message : String(error)}`, true);
    return false;
  }
  gpu.count = preview.count;
  gpu.importedGenome = true;
  gpu.hasGuidance = false;
  pendingGenome = preview.genome.slice();
  generation = 0;
  bestError = preview.error;
  initialError = preview.error;
  generationTimes = [];
  candidateRates = [];
  candidateEvaluations = 0;
  lastReportTime = 0;
  lastReportGeneration = 0;
  lastReportCandidateEvaluations = 0;
  document.querySelector("#generationStat").textContent = "0";
  document.querySelector("#improvementStat").textContent = "0.0%";
  document.querySelector("#progressFill").style.width = "0%";
  document.querySelector("#fitnessValue").textContent = preview.error.toFixed(4);
  document.querySelector("#fitnessNote").textContent = "Fitness after simplification";
  document.querySelector("#liveTriangleStat").textContent = String(preview.count);
  document.querySelector("#triangleValue").textContent = String(preview.count);
  document.querySelector("#footerTriangleCount").textContent = String(preview.count);
  triangleRange.value = String(preview.count);
  updateGenomeSize(preview.count);
  decimationPreview = null;
  document.querySelector("#decimateReview").hidden = true;
  document.querySelector("#decimateSummary").textContent = `Kept the simplified genome with ${preview.count} shapes.`;
  syncDecimationControls();
  setNotice("Simplified genome kept. Evolution will continue from it when started.");
  resumeEvolutionAfterDecimation();
  return true;
}

async function discardSimplification() {
  if (!decimationPreview || decimationBusy || !gpu?.ready) return;
  decimationBusy = true;
  syncDecimationControls();
  try {
    await updatePreview();
    decimationPreview = null;
    document.querySelector("#decimateReview").hidden = true;
    document.querySelector("#decimateSummary").textContent = "Simplification discarded; the previous genome is restored.";
    setNotice("The original genome and image have been restored.");
  } catch (error) {
    console.error(error);
    setNotice(`Could not restore the previous preview: ${error instanceof Error ? error.message : String(error)}`, true);
  } finally {
    decimationBusy = false;
    syncDecimationControls();
    if (!decimationPreview) resumeEvolutionAfterDecimation();
  }
}

function improvementPercent() {
  if (!Number.isFinite(bestError) || !Number.isFinite(initialError) || initialError === 0) return 0;
  return Math.max(0, (1 - bestError / initialError) * 100);
}

function renderRawGenome(context, raw, count, width, height) {
  context.fillStyle = "#fff";
  context.fillRect(0, 0, width, height);
  const colorOffset = MAX_VERTICES * 2;
  for (let index = 0; index < count; index += 1) {
    const offset = index * SHAPE_FLOATS;
    const vertexCount = raw[offset + colorOffset + 4];
    context.beginPath();
    for (let vertex = 0; vertex < vertexCount; vertex += 1) {
      const x = raw[offset + vertex * 2] * width;
      const y = raw[offset + vertex * 2 + 1] * height;
      if (vertex === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    }
    context.closePath();
    context.fillStyle = `rgba(${Math.round(raw[offset + colorOffset] * 255)},${Math.round(raw[offset + colorOffset + 1] * 255)},${Math.round(raw[offset + colorOffset + 2] * 255)},${raw[offset + colorOffset + 3]})`;
    context.fill();
  }
}

function drawPreviewGenome(index) {
  let acceptedIndex = index;
  while (acceptedIndex >= 0 && !videoAcceptedGenomes[acceptedIndex]) acceptedIndex -= 1;
  if (acceptedIndex < 0) {
    videoPreviewContext.fillStyle = "#fff";
    videoPreviewContext.fillRect(0, 0, SIZE, SIZE);
    return;
  }
  const accepted = videoAcceptedGenomes[acceptedIndex];
  renderRawGenome(videoPreviewContext, accepted.genome, accepted.count, SIZE, SIZE);
}

function syncVideoPlaybackControls(acceptedCount) {
  const controlsLocked = videoExporting || autoMode || decimationBusy || decimationPreview !== null || resolutionChanging;
  const hasPreview = acceptedCount > 0 && !controlsLocked;
  videoPlaybackIndex = videoFrames.length
    ? Math.max(0, Math.min(videoPlaybackIndex, videoFrames.length - 1))
    : 0;
  videoPlaybackSlider.max = String(Math.max(1, videoFrames.length));
  videoPlaybackSlider.value = String(videoFrames.length ? videoPlaybackIndex + 1 : 1);
  videoPlaybackSlider.disabled = !hasPreview;
  videoPlaybackSlider.setAttribute("aria-valuetext", videoFrames.length
    ? `Frame ${videoPlaybackIndex + 1} of ${videoFrames.length}`
    : "No video loaded");
  videoPlaybackMarker.style.left = videoFrames.length
    ? `${(videoPlaybackIndex + 0.5) / videoFrames.length * 100}%`
    : "0%";
  document.querySelector("#videoPlayButton").disabled = !hasPreview;
  document.querySelector("#videoStopButton").disabled = !hasPreview;
  document.querySelector("#videoPlaybackPreviousButton").disabled = !hasPreview || videoPlaybackIndex <= 0;
  document.querySelector("#videoPlaybackNextButton").disabled = !hasPreview || videoPlaybackIndex >= videoFrames.length - 1;
}

function seekVideoPlaybackFrame(index) {
  if (!videoFrames.length) return;
  videoPlaybackIndex = Math.max(0, Math.min(Math.trunc(index), videoFrames.length - 1));
  drawPreviewGenome(videoPlaybackIndex);
  syncVideoPlaybackControls(videoAcceptedGenomes.filter(Boolean).length);
  if (!videoPlaying) {
    document.querySelector("#videoPreviewTag").textContent = `FRAME ${videoPlaybackIndex + 1} / ${videoFrames.length}`;
  }
}

function syncVideoFrameUi() {
  document.querySelector("#videoFrameTag").textContent = videoFrames.length
    ? `FRAME ${videoFrameIndex + 1} / ${videoFrames.length}`
    : "NO VIDEO";
  const frameSearch = document.querySelector("#videoFrameSearch");
  if (frameSearch) frameSearch.setAttribute("aria-label", videoFrames.length
    ? `Frame number, 1 through ${videoFrames.length}`
    : "Frame number");
  const frameSlider = document.querySelector("#videoFrameSlider");
  if (frameSlider) {
    frameSlider.max = String(Math.max(1, videoFrames.length));
    frameSlider.value = String(videoFrameIndex + 1);
  }
  const acceptedCount = videoAcceptedGenomes.filter(Boolean).length;
  const remainingCount = videoFrames.length - acceptedCount;
  const controlsLocked = videoExporting || autoMode || decimationBusy || decimationPreview !== null || resolutionChanging;
  document.querySelector("#videoProgress").textContent = videoFrames.length
    ? `${acceptedCount} of ${videoFrames.length} frames evolved · ${remainingCount} not yet evolved`
    : "No frames accepted.";
  videoFrameProgressContext.clearRect(0, 0, videoFrameProgressCanvas.width, videoFrameProgressCanvas.height);
  if (videoFrames.length) {
    const segmentWidth = videoFrameProgressCanvas.width / videoFrames.length;
    for (let index = 0; index < videoFrames.length; index += 1) {
      videoFrameProgressContext.fillStyle = videoAcceptedGenomes[index] ? "#d7fb73" : "#34382f";
      videoFrameProgressContext.fillRect(
        Math.floor(index * segmentWidth),
        0,
        Math.max(1, Math.ceil((index + 1) * segmentWidth) - Math.floor(index * segmentWidth)),
        videoFrameProgressCanvas.height
      );
    }
    const currentX = Math.floor(videoFrameIndex * segmentWidth);
    videoFrameProgressContext.fillStyle = "#ed9c6a";
    videoFrameProgressContext.fillRect(
      currentX,
      0,
      Math.max(1, Math.ceil((videoFrameIndex + 1) * segmentWidth) - currentX),
      videoFrameProgressCanvas.height
    );
    videoFrameProgressCanvas.setAttribute(
      "aria-label",
      `${acceptedCount} of ${videoFrames.length} frames evolved, ${remainingCount} not yet evolved. Current frame ${videoFrameIndex + 1}.`
    );
  } else {
    videoFrameProgressCanvas.setAttribute("aria-label", "No video frames loaded.");
  }
  syncVideoPlaybackControls(acceptedCount);
  document.querySelector("#videoExportButton").disabled = acceptedCount === 0 || controlsLocked;
  document.querySelector("#videoUploadButton").disabled = controlsLocked;
  document.querySelector("#videoLoadProjectButton").disabled = controlsLocked;
  videoInput.disabled = controlsLocked;
  videoProjectInput.disabled = controlsLocked;
  document.querySelector("#videoFrameSearch").disabled = controlsLocked;
  document.querySelector("#videoFrameSearchButton").disabled = controlsLocked;
  document.querySelector("#videoFrameSlider").disabled = controlsLocked || !videoFrames.length;
  document.querySelector("#videoSaveButton").disabled = acceptedCount === 0 || controlsLocked;
  document.querySelector("#videoSaveToonButton").disabled = acceptedCount === 0 || controlsLocked;
  document.querySelector("#videoRunButton").disabled = !videoMode || !videoSourceAvailable || !gpu?.ready || controlsLocked;
  document.querySelector("#videoAcceptNextButton").disabled = !videoMode || !videoSourceAvailable || !gpu?.ready || !Number.isFinite(bestError) || controlsLocked;
  document.querySelector("#videoPreviousButton").disabled = videoFrameIndex <= 0 || controlsLocked;
  document.querySelector("#videoNextButton").disabled = !videoFrames.length || videoFrameIndex >= videoFrames.length - 1 || controlsLocked;
}

async function showVideoFrame(index) {
  if (!videoFrames.length || index < 0 || index >= videoFrames.length) return;
  setRunning(false);
  await waitForEvolutionToStop();
  videoFrameIndex = index;
  pendingGenome = videoAcceptedGenomes[index]?.genome?.slice()
    || videoAcceptedGenomes.slice(0, index).reverse().find(Boolean)?.genome?.slice()
    || null;
  if (pendingGenome) triangleRange.value = String(videoAcceptedGenomes[index]?.count || pendingGenome.length / SHAPE_FLOATS);
  if (!videoSourceAvailable) {
    videoTargetCanvas.width = SIZE;
    videoTargetCanvas.height = SIZE;
    videoTargetContext.clearRect(0, 0, SIZE, SIZE);
    if (pendingGenome) renderRawGenome(
      videoResultContext,
      pendingGenome,
      videoAcceptedGenomes[index]?.count || pendingGenome.length / SHAPE_FLOATS,
      SIZE,
      SIZE
    );
    else {
      videoResultContext.fillStyle = "#fff";
      videoResultContext.fillRect(0, 0, SIZE, SIZE);
    }
    drawPreviewGenome(index);
    syncVideoFrameUi();
    return;
  }
  targetContext.putImageData(videoFrames[index], 0, 0);
  videoTargetCanvas.width = SIZE;
  videoTargetCanvas.height = SIZE;
  videoTargetContext.putImageData(videoFrames[index], 0, 0);
  await targetReady();
  if (pendingGenome) renderRawGenome(
    videoResultContext,
    pendingGenome,
    videoAcceptedGenomes[index]?.count || pendingGenome.length / SHAPE_FLOATS,
    SIZE,
    SIZE
  );
  else {
    videoResultContext.fillStyle = "#fff";
    videoResultContext.fillRect(0, 0, SIZE, SIZE);
  }
  drawPreviewGenome(index);
  syncVideoFrameUi();
}

async function acceptVideoFrameAndNext() {
  if (!videoMode || !videoSourceAvailable || !gpu?.ready || !Number.isFinite(bestError)) {
    setNotice("Wait for a valid evolved frame before accepting it.", true);
    return;
  }
  const shouldResume = running || (autoMode && running);
  setRunning(false);
  await waitForEvolutionToStop();
  const genome = await readBestGenome();
  videoAcceptedGenomes[videoFrameIndex] = { count: gpu.count, genome };
  drawPreviewGenome(videoFrameIndex);
  syncVideoFrameUi();
  if (videoFrameIndex + 1 >= videoFrames.length) {
    setNotice("The final frame is accepted. Play the preview or save the animation project.");
    return;
  }
  await showVideoFrame(videoFrameIndex + 1);
  if (shouldResume) setRunning(true);
  setNotice(`Frame ${videoFrameIndex + 1} of ${videoFrames.length} is ready. Evolve and accept it when satisfied.`);
}

function stopVideoPreview() {
  if (videoPlayTimer !== null) {
    clearInterval(videoPlayTimer);
    videoPlayTimer = null;
  }
  videoPlaying = false;
  seekVideoPlaybackFrame(0);
  document.querySelector("#videoPreviewTag").textContent = "STOPPED";
  document.querySelector("#videoPlayButton").textContent = "Play preview";
}

function pauseVideoPreview() {
  if (videoPlayTimer !== null) {
    clearInterval(videoPlayTimer);
    videoPlayTimer = null;
  }
  videoPlaying = false;
  document.querySelector("#videoPreviewTag").textContent = "PAUSED";
  document.querySelector("#videoPlayButton").textContent = "Play preview";
}

function playVideoPreview() {
  if (videoPlaying) {
    pauseVideoPreview();
    return;
  }
  const acceptedCount = videoAcceptedGenomes.filter(Boolean).length;
  if (!acceptedCount) return;
  if (videoPlaybackIndex >= videoFrames.length - 1) seekVideoPlaybackFrame(0);
  videoPlaying = true;
  document.querySelector("#videoPreviewTag").textContent = "PLAYING";
  document.querySelector("#videoPlayButton").textContent = "Pause preview";
  videoPlayTimer = setInterval(() => {
    seekVideoPlaybackFrame((videoPlaybackIndex + 1) % videoFrames.length);
  }, 1000 / videoFps);
}

function saveVideoProject() {
  try {
    const project = encodeVideoProject(videoAcceptedGenomes, {
      fps: videoFps,
      size: SIZE,
      name: selectedImageName
    });
    const projectBlob = new Blob([JSON.stringify(project)], { type: "application/json;charset=utf-8" });
    if (projectBlob.size > 50 * 1024 * 1024) throw new Error("The compressed project exceeds the 50 MB limit.");
    downloadBlob(
      projectBlob,
      `${safeFilename(selectedImageName)}-animation.json`
    );
    setNotice("Saved the JSON video project. Load project can reopen it for preview and export.");
  } catch (error) {
    console.error(error);
    setNotice(`Could not save the video project: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

function saveVideoProjectToon() {
  try {
    const project = encodeVideoProject(videoAcceptedGenomes, {
      fps: videoFps,
      size: SIZE,
      name: selectedImageName
    });
    const projectBlob = new Blob([serializeVideoProjectToon(project)], { type: "text/plain;charset=utf-8" });
    if (projectBlob.size > 50 * 1024 * 1024) throw new Error("The TOON project exceeds the 50 MB limit.");
    downloadBlob(projectBlob, `${safeFilename(selectedImageName)}-animation.toon`);
    setNotice("Saved the video project as TOON. Load project can reopen it for preview and export.");
  } catch (error) {
    console.error(error);
    setNotice(`Could not save the TOON video project: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

async function loadVideoProject(file) {
  if (!file) return;
  if (autoMode) {
    setNotice("Stop Auto mode before loading a video project.", true);
    videoProjectInput.value = "";
    return;
  }
  try {
    if (file.size > 50 * 1024 * 1024) throw new Error("The project file exceeds the 50 MB limit.");
    const contents = await file.text();
    const serializedProject = /\.toon$/i.test(file.name)
      ? parseVideoProjectToon(contents)
      : JSON.parse(contents);
    const project = decodeVideoProject(serializedProject);
    stopVideoPreview();
    setRunning(false);
    await waitForEvolutionToStop();
    const emptyFrame = new ImageData(SIZE, SIZE);
    videoFrames = Array(project.frames.length).fill(emptyFrame);
    videoAcceptedGenomes = project.frames;
    videoFrameIndex = 0;
    videoPlaybackIndex = 0;
    videoFps = project.fps;
    videoMode = true;
    videoSourceAvailable = false;
    focusController.reset();
    selectedImageName = safeFilename(project.name || file.name.replace(/\.(?:json|toon)$/i, ""));
    videoTargetCanvas.width = SIZE;
    videoTargetCanvas.height = SIZE;
    videoTargetContext.clearRect(0, 0, SIZE, SIZE);
    videoPreviewCanvas.width = SIZE;
    videoPreviewCanvas.height = SIZE;
    videoResultCanvas.width = SIZE;
    videoResultCanvas.height = SIZE;
    videoResultContext.fillStyle = "#fff";
    videoResultContext.fillRect(0, 0, SIZE, SIZE);
    setWorkspaceMode("video");
    await showVideoFrame(0);
    const acceptedCount = videoAcceptedGenomes.filter(Boolean).length;
    const message = `Loaded project with ${acceptedCount} evolved frames. This project contains genomes only, not the source video; preview and WebM export are available.`;
    document.querySelector("#videoStatus").textContent = message;
    setNotice(message);
  } catch (error) {
    console.error(error);
    setNotice(`Could not load the video project: ${error instanceof Error ? error.message : String(error)}`, true);
  } finally {
    videoProjectInput.value = "";
  }
}

async function downloadVideoFile() {
  const acceptedCount = videoAcceptedGenomes.filter(Boolean).length;
  const frameIndices = Array.from({ length: videoFrames.length }, (_, index) => index);
  if (!acceptedCount || !frameIndices.length) return;
  if (typeof MediaRecorder === "undefined" || typeof videoPreviewCanvas.captureStream !== "function") {
    setNotice("Video export is not supported by this browser. Use a recent Chrome or Edge.", true);
    return;
  }
  const mimeType = typeof MediaRecorder.isTypeSupported === "function"
    ? ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"]
      .find((type) => MediaRecorder.isTypeSupported(type))
    : "video/webm";
  if (!mimeType) {
    setNotice("This browser does not support a compatible WebM video encoder.", true);
    return;
  }

  const previousPlaybackIndex = videoPlaybackIndex;
  const resumePlayback = videoPlaying;
  if (videoPlaying) pauseVideoPreview();
  let stream;
  let recorder;
  videoExporting = true;
  videoExportPanel.hidden = false;
  videoExportProgress.max = frameIndices.length;
  videoExportProgress.value = 0;
  videoExportText.textContent = `Rendering ${frameIndices.length} preview frames…`;
  syncVideoFrameUi();
  try {
    stream = videoPreviewCanvas.captureStream(videoFps);
    recorder = new MediaRecorder(stream, { mimeType });
    const chunks = [];
    const blob = await new Promise((resolve, reject) => {
      let recordingError = null;
      recorder.addEventListener("dataavailable", (event) => {
        if (event.data.size) chunks.push(event.data);
      });
      recorder.addEventListener("error", (event) => {
        recordingError = event.error instanceof Error ? event.error : new Error("The browser could not encode the video.");
        if (recorder.state !== "inactive") {
          try {
            recorder.stop();
          } catch (error) {
            recordingError = error;
          }
        }
      }, { once: true });
      recorder.addEventListener("stop", () => {
        if (recordingError) {
          reject(recordingError);
          return;
        }
        resolve(new Blob(chunks, { type: recorder.mimeType || mimeType }));
      }, { once: true });
      recorder.start();
      const renderFrames = async () => {
        try {
          for (let index = 0; index < frameIndices.length; index += 1) {
            const frameIndex = frameIndices[index];
            videoPlaybackIndex = frameIndex;
            drawPreviewGenome(frameIndex);
            syncVideoPlaybackControls(acceptedCount);
            videoExportProgress.value = index + 1;
            videoExportText.textContent = `Rendering frame ${index + 1} of ${frameIndices.length}…`;
            await new Promise((resolveFrame) => setTimeout(resolveFrame, 1000 / videoFps));
          }
        } catch (error) {
          recordingError = error;
        }
        if (recorder.state !== "inactive") {
          try {
            recorder.stop();
          } catch (error) {
            reject(error);
          }
        } else if (recordingError) reject(recordingError);
      };
      renderFrames().catch(reject);
    });
    if (!blob.size) throw new Error("The browser produced an empty video file.");
    downloadBlob(blob, `${safeFilename(selectedImageName)}-evolved.webm`);
    setNotice(`Downloaded a silent WebM preview with ${frameIndices.length} frames; ${acceptedCount} evolved.`);
  } catch (error) {
    console.error(error);
    setNotice(`Could not export the video: ${error instanceof Error ? error.message : String(error)}`, true);
  } finally {
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch (error) {
        console.error(error);
        setNotice(`Could not stop the video recorder: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    }
    stream?.getTracks().forEach((track) => track.stop());
    videoExporting = false;
    videoExportPanel.hidden = true;
    videoPlaybackIndex = previousPlaybackIndex;
    seekVideoPlaybackFrame(previousPlaybackIndex);
    syncVideoFrameUi();
    if (resumePlayback) playVideoPreview();
  }
}

async function evolve() {
  if (busy || !running || !gpu?.ready) return;
  busy = true;
  try {
    while (running && gpu?.ready) {
      for (let i = 0; i < REPORT_EVERY && running; i += 1) {
        await submitGeneration();
      }
      if (!running) break;
      await updatePreview();
      if (autoMode && gpu.count >= MAX_SHAPES && autoGenerations >= autoSimplifyNextGeneration) {
        running = false;
        runButton.innerHTML = "▶ &nbsp; Start evolution";
        autoSimplificationPending = true;
        break;
      }
    }
    if (gpu?.ready && generation !== lastReportGeneration) await updatePreview();
  } catch (error) {
    running = false;
    runButton.innerHTML = "▶ &nbsp; Start evolution";
    if (autoMode) endAutoMode("Auto mode stopped because evolution encountered an error.");
    reportError(error);
  } finally {
    busy = false;
    if (autoSimplificationPending) {
      autoSimplificationPending = false;
      if (autoMode) simplifyAutomatically().catch((error) => {
        endAutoMode("Auto mode stopped because automatic simplification failed.");
        reportError(error);
      });
    }
  }
}

function setRunning(value) {
  if (decimationBusy || decimationPreview) return;
  if (autoMode && !value) {
    running = false;
    runButton.innerHTML = "▶ &nbsp; Start evolution";
    syncDecimationControls();
    return;
  }
  running = value;
  runButton.innerHTML = value ? "Ⅱ &nbsp; Pause evolution" : "▶ &nbsp; Start evolution";
  const videoRunButton = document.querySelector("#videoRunButton");
  if (videoRunButton) videoRunButton.textContent = value ? "Pause evolution" : "Start evolution";
  syncDecimationControls();
  if (value) evolve();
}

function restoreAutoSettings() {
  if (!autoSettingsSnapshot) return;
  mutationRange.value = autoSettingsSnapshot.mutation;
  structureRange.value = autoSettingsSnapshot.structure;
  complexityRange.value = autoSettingsSnapshot.complexity;
  decimateRange.value = autoSettingsSnapshot.decimate;
  focusRange.value = autoSettingsSnapshot.focus;
  populationRange.value = autoSettingsSnapshot.population;
  if (gpu?.ready) gpu.population = Number(populationRange.value);
  if (autoFocusSnapshot) {
    focusController.region = autoFocusSnapshot.region;
    focusController.generationsRemaining = autoFocusSnapshot.remaining;
  }
  autoSettingsSnapshot = null;
  autoFocusSnapshot = null;
  updateControlLabels();
}

function endAutoMode(message) {
  if (!autoMode) return;
  autoMode = false;
  autoModeScheduler.stopSampling();
  autoSimplificationPending = false;
  running = false;
  runButton.innerHTML = "▶ &nbsp; Start evolution";
  autoModeStatus.textContent = "Auto mode is off.";
  if (!autoSimplificationInProgress) restoreAutoSettings();
  syncDecimationControls();
  if (message) setNotice(message);
}

async function startAutoMode() {
  if (autoMode || !gpu?.ready || !targetLoaded || decimationBusy || decimationPreview) return;
  autoSettingsSnapshot = {
    mutation: mutationRange.value,
    structure: structureRange.value,
    complexity: complexityRange.value,
    decimate: decimateRange.value,
    focus: focusRange.value,
    population: populationRange.value
  };
  autoFocusSnapshot = {
    region: focusController.region,
    remaining: focusController.generationsRemaining
  };
  autoMode = true;
  setRunning(false);
  autoModeStatus.textContent = "Auto mode: preparing the search settings.";
  autoGenerations = 0;
  focusController.resetAutoFocusSchedule();
  autoSimplifyNextGeneration = 0;
  autoModeScheduler.reset();
  autoSimplificationPending = false;
  focusController.reset();
  autoModeScheduler.startSampling();
  try {
    await waitForEvolutionToStop();
    mutationRange.value = "0.65";
    structureRange.value = "1";
    complexityRange.value = "6";
    decimateRange.value = "10";
    focusRange.value = "70";
    populationRange.value = "64";
    const hasExistingGenome = Number.isFinite(bestError) || pendingGenome !== null;
    if (!hasExistingGenome) {
      triangleRange.step = "1";
      triangleRange.value = "1";
      await resetEvolution({ fromAutoMode: true });
    } else if (gpu?.ready) {
      gpu.population = Number(populationRange.value);
    }
    updateControlLabels();
    autoModeScheduler.update();
    setNotice(hasExistingGenome
      ? "Auto mode started from the current best or imported genome."
      : "Auto mode started from one shape with high mutation and a 1% structural-change chance.");
    setRunning(true);
  } catch (error) {
    endAutoMode("Auto mode could not start.");
    throw error;
  }
}

async function simplifyAutomatically() {
  if (!autoMode || !gpu?.ready) return;
  autoSimplificationInProgress = true;
  autoModeStatus.textContent = "Auto mode: analyzing a 10% simplification at the shape limit.";
  decimateRange.value = "10";
  try {
    await simplifyGenome();
    if (!autoMode) {
      if (decimationPreview) await discardSimplification();
      return;
    }
    if (decimationPreview) {
      if (keepSimplification()) {
        autoModeStatus.textContent = `Auto mode kept the simplified genome at ${gpu.count} shapes.`;
        setNotice(`Auto mode simplified the genome by 10% and resumed from ${gpu.count} shapes.`);
      } else {
        endAutoMode("Auto mode stopped because the simplification could not be kept; the previous genome remains available.");
      }
    } else if (autoMode) {
      autoModeStatus.textContent = "Auto mode could not simplify at the shape limit; the current genome was retained.";
    }
  } catch (error) {
    if (autoMode) endAutoMode("Auto mode stopped because automatic simplification failed.");
    throw error;
  } finally {
    autoSimplificationInProgress = false;
    autoSimplifyNextGeneration = autoGenerations + 150;
    if (!autoMode) restoreAutoSettings();
    syncDecimationControls();
    if (autoMode && gpu?.ready) setRunning(true);
  }
}

async function resetEvolution({ fromAutoMode = false } = {}) {
  if (autoMode && !fromAutoMode) {
    setNotice("Stop Auto mode before resetting evolution.", true);
    return;
  }
  if (decimationBusy || decimationPreview) return;
  setRunning(false);
  await waitForEvolutionToStop();
  if (gpu?.importedGenome && pendingGenome && pendingGenome.length !== gpu.count * SHAPE_FLOATS) {
    pendingGenome = await readBestGenome();
  }
  if (gpu) gpu.ready = false;
  disposeGpu();
  if (targetLoaded && device) await initializeEvolution();
  else if (targetLoaded) await initializeGpu();
}

async function saveDna() {
  if (!gpu?.ready) return;
  try {
    const encoder = device.createCommandEncoder({ label: "copy best genome for export" });
    encoder.copyBufferToBuffer(gpu.bestBuffer, 0, gpu.dnaReadback, 0, gpu.genomeBytes);
    device.queue.submit([encoder.finish()]);
    await gpu.dnaReadback.mapAsync(GPUMapMode.READ);
    const raw = new Float32Array(gpu.dnaReadback.getMappedRange().slice(0));
    gpu.dnaReadback.unmap();
    const toon = serializeToonGenome(raw, gpu.count, SIZE, bestError);
    downloadBlob(
      new Blob([toon], { type: "text/plain;charset=utf-8" }),
      `${safeFilename(selectedImageName)}-genome.toon`
    );
  } catch (error) {
    reportError(error);
  }
}

async function saveJavaScript() {
  if (!gpu?.ready) return;
  try {
    const encoder = device.createCommandEncoder({ label: "copy best genome for JavaScript export" });
    encoder.copyBufferToBuffer(gpu.bestBuffer, 0, gpu.dnaReadback, 0, gpu.genomeBytes);
    device.queue.submit([encoder.finish()]);
    await gpu.dnaReadback.mapAsync(GPUMapMode.READ);
    const raw = new Float32Array(gpu.dnaReadback.getMappedRange().slice(0));
    gpu.dnaReadback.unmap();
    const script = serializeJavaScriptGenome(raw, gpu.count, SIZE, SIZE);
    downloadBlob(
      new Blob([script], { type: "application/javascript;charset=utf-8" }),
      `${safeFilename(selectedImageName)}-render.js`
    );
  } catch (error) {
    reportError(error);
  }
}

async function importToonGenome(text) {
  if (autoMode) {
    setNotice("Stop Auto mode before importing a genome.", true);
    return;
  }
  try {
    const imported = parseToonGenome(text, Number(triangleRange.min), Number(triangleRange.max));
    complexityRange.value = String(Math.max(Number(complexityRange.value), imported.maxVertices));
    setRunning(false);
    triangleRange.step = "1";
    triangleRange.value = String(imported.count);
    pendingGenome = imported.genome;
    updateControlLabels();
    if (targetLoaded) {
      await resetEvolution();
    } else {
      setNotice(`TOON genome loaded (${imported.count} shapes). Choose a target image to begin evolution.`);
    }
  } catch (error) {
    setNotice(error instanceof Error ? error.message : String(error), true);
  }
}

async function loadToonFile(file) {
  if (!file) return;
  try {
    const text = await file.text();
    toonText.value = text;
    await importToonGenome(text);
  } catch (error) {
    setNotice(`Could not read the TOON file: ${error.message}`, true);
  }
}

function reportError(error) {
  console.error(error);
  if (autoMode) endAutoMode("Auto mode stopped because an error occurred.");
  setGpuState("error", "Initialization error");
  setNotice(error instanceof Error ? error.message : String(error), true);
  runButton.disabled = true;
  autoModeButton.disabled = true;
}

function stopCamera() {
  if (cameraStream) {
    for (const track of cameraStream.getTracks()) track.stop();
    cameraStream = null;
  }
  const video = document.querySelector("#cameraVideo");
  if (video) {
    video.pause();
    video.srcObject = null;
    video.classList.remove("active");
  }
  const captureButton = document.querySelector("#captureButton");
  if (captureButton) captureButton.classList.remove("active");
  const cameraButton = document.querySelector("#cameraButton");
  if (cameraButton) cameraButton.textContent = "◎  Use camera";
}

async function toggleCamera() {
  if (autoMode) {
    setNotice("Stop Auto mode before changing the camera target.", true);
    return;
  }
  if (cameraStream) {
    stopCamera();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    setNotice("Camera capture is not available here. Use HTTPS or localhost, or upload an image.", true);
    return;
  }
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: false });
    const video = document.querySelector("#cameraVideo");
    if (!video) return;
    video.srcObject = cameraStream;
    await video.play();
    video.classList.add("active");
    const captureButton = document.querySelector("#captureButton");
    if (captureButton) captureButton.classList.add("active");
    const cameraButton = document.querySelector("#cameraButton");
    if (cameraButton) cameraButton.textContent = "×  Stop camera";
    setNotice("Camera is ready. Capture a frame to use it as the target.");
  } catch (error) {
    setNotice(`Could not access the camera: ${error.message}`, true);
  }
}

const cameraButton = document.querySelector("#cameraButton");
const captureButton = document.querySelector("#captureButton");
bindApplicationEvents({
  uploadButton: document.querySelector("#uploadButton"),
  videoUploadButton: document.querySelector("#videoUploadButton"),
  imageInput,
  videoInput,
  sampleButton: document.querySelector("#sampleButton"),
  resolutionSelect,
  toonUploadButton: document.querySelector("#toonUploadButton"),
  toonFileInput,
  toonImportButton: document.querySelector("#toonImportButton"),
  toonText,
  cameraButton,
  captureButton,
  clearFocusButton: document.querySelector("#clearFocusButton"),
  autoModeButton,
  runButton,
  resetButton,
  triangleRange,
  populationRange,
  mutationRange,
  structureRange,
  complexityRange,
  decimateRange,
  focusRange,
  decimateButton: document.querySelector("#decimateButton"),
  keepDecimationButton: document.querySelector("#keepDecimationButton"),
  discardDecimationButton: document.querySelector("#discardDecimationButton"),
  saveImageButton: document.querySelector("#saveImageButton"),
  saveDnaButton: document.querySelector("#saveDnaButton"),
  saveJavaScriptButton: document.querySelector("#saveJavaScriptButton")
}, {
  uploadImage: (file) => {
    if (autoMode) {
      setNotice("Stop Auto mode before changing the target image.", true);
      return;
    }
    return loadTargetImage(file, {
      context: targetContext,
      size: SIZE,
      setImageName: (name) => { selectedImageName = name; },
      setImageSource: setTargetBitmap,
      stopCamera,
      targetReady,
      setNotice,
      reportError
    });
  },
  uploadVideo: async (file) => {
    if (autoMode) {
      setNotice("Stop Auto mode before changing the target video.", true);
      return;
    }
    if (!file || !file.type.startsWith("video/")) {
      setNotice("Choose a supported video file.", true);
      return;
    }
    setWorkspaceMode("video");
    stopVideoPreview();
    setRunning(false);
    videoMode = false;
    videoSourceAvailable = false;
    videoFps = 30;
    videoFrames = [];
    videoAcceptedGenomes = [];
    videoFrameIndex = 0;
    videoPlaybackIndex = 0;
    focusController.reset();
    videoPreviewContext.clearRect(0, 0, SIZE, SIZE);
    syncDecimationControls();
    syncVideoFrameUi();
    document.querySelector("#videoStatus").textContent = `Loading ${file.name}…`;
    setVideoLoading("Reading video metadata…");
    try {
      await loadTargetVideo(file, {
        context: targetContext,
        size: SIZE,
        setImageName: (name) => { selectedImageName = name; },
        setVideoFrames: (frames) => {
          videoFrames = frames;
          videoFrameIndex = 0;
          videoFrameStartGeneration = 0;
        },
        onProgress: (message, current, total) => setVideoLoading(message, current, total),
        stopCamera,
        targetReady,
        setNotice,
        reportError: (error) => {
          document.querySelector("#videoStatus").textContent = `Video loading failed: ${error instanceof Error ? error.message : String(error)}`;
          reportError(error);
        }
      });
      if (videoFrames.length > 0) {
        videoMode = true;
        videoSourceAvailable = true;
        await showVideoFrame(0);
        syncVideoFrameUi();
        document.querySelector("#videoStatus").textContent = `Video loaded: ${videoFrames.length} frames at an approximate 30 fps. Evolve frame 1, then accept it to continue.`;
        setNotice(`Video loaded: ${videoFrames.length} frames at an approximate 30 fps. Evolve frame 1, then accept it to continue.`);
      }
    } finally {
      videoLoadPanel.hidden = true;
    }
  },
  makeSample,
  changeWorkingResolution: () => changeWorkingResolution().catch(reportError),
  loadToonFile,
  importToonGenome,
  toggleCamera,
  captureCamera: async () => {
    if (autoMode) return;
    const video = document.querySelector("#cameraVideo");
    if (!video || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      setNotice("Wait for the camera preview to become available, then capture again.", true);
      return;
    }
    drawSourceCover(video, targetContext, SIZE);
    selectedImageName = "camera-capture";
    stopCamera();
    await targetReady().catch(reportError);
  },
  clearFocus: () => {
    focusController.clear();
    setNotice("Focus area cleared. Guided mutations will sample across the whole image.");
  },
  toggleAutoMode: () => {
    if (autoMode) {
      endAutoMode("Auto mode stopped. The best image so far has been preserved.");
    } else {
      startAutoMode().catch(reportError);
    }
  },
  toggleEvolution: () => {
    if (!autoMode) setRunning(!running);
  },
  resetEvolution: () => {
    if (!autoMode) resetEvolution();
  },
  updateControlLabels,
  changeTriangleCount: () => {
    if (!targetLoaded) return;
    if (pendingGenome && pendingGenome.length !== Number(triangleRange.value) * SHAPE_FLOATS) {
      pendingGenome = null;
      setNotice("Shape count changed; the imported TOON genome was cleared. Evolution will restart with a random genome.");
    }
    resetEvolution().catch(reportError);
  },
  changePopulation: () => {
  if (gpu?.ready) gpu.population = Number(populationRange.value);
  },
  changeFocusStrength: () => {
    document.querySelector("#focusValue").textContent = `${focusRange.value}%`;
  },
  simplifyGenome,
  keepSimplification,
  discardSimplification,
  saveImage: () => {
    resultCanvas.toBlob((blob) => {
      if (blob) downloadBlob(blob, `${safeFilename(selectedImageName)}-evolved.png`);
    }, "image/png");
  },
  saveDna,
  saveJavaScript,
  onPageHide: () => targetBitmap?.close()
});

function setWorkspaceMode(mode) {
  const video = mode === "video";
  if (!video && videoPlaying) pauseVideoPreview();
  const controlPanel = document.querySelector(".control-panel");
  const focusPanel = document.querySelector(".focus-panel");
  const videoControls = document.querySelector("#videoControls");
  if (video) videoTargetCanvas.parentElement.append(selectionOverlay);
  else imageSelectionOverlayContainer.append(selectionOverlay);
  if (video) videoControls.append(controlPanel, focusPanel);
  else document.querySelector("#imageWorkspace").append(controlPanel, focusPanel);
  videoControls.hidden = !video;
  document.querySelector(".shell").classList.toggle("video-mode", video);
  document.querySelector("#imageWorkspace").hidden = video;
  document.querySelector("#videoWorkspace").hidden = !video;
  document.querySelector(".intro").hidden = video;
  document.querySelector("footer").hidden = video;
  document.querySelector("#imageModeTab").classList.toggle("active", !video);
  document.querySelector("#videoModeTab").classList.toggle("active", video);
  document.querySelector("#imageModeTab").setAttribute("aria-selected", String(!video));
  document.querySelector("#videoModeTab").setAttribute("aria-selected", String(video));
  syncDecimationControls();
}

document.querySelector("#imageModeTab").addEventListener("click", () => {
  setWorkspaceMode("image");
});
document.querySelector("#videoModeTab").addEventListener("click", () => {
  setWorkspaceMode("video");
});
document.querySelector("#videoUploadButton").addEventListener("click", () => videoInput.click());
document.querySelector("#videoLoadProjectButton").addEventListener("click", () => videoProjectInput.click());
videoProjectInput.addEventListener("change", (event) => loadVideoProject(event.target.files[0]));
document.querySelector("#videoRunButton").addEventListener("click", () => {
  if (gpu?.ready && videoMode) setRunning(!running);
});
document.querySelector("#videoAcceptNextButton").addEventListener("click", () => {
  acceptVideoFrameAndNext().catch(reportError);
});
document.querySelector("#videoPreviousButton").addEventListener("click", () => {
  showVideoFrame(videoFrameIndex - 1).catch(reportError);
});
document.querySelector("#videoNextButton").addEventListener("click", () => {
  showVideoFrame(videoFrameIndex + 1).catch(reportError);
});
function parseVideoFrameQuery(query) {
  const value = query.trim();
  if (/^\d+$/.test(value)) return Math.max(1, Math.min(videoFrames.length, Number(value))) - 1;
  const timestamp = value.match(/^(\d+):([0-5]?\d)(?:[.:](\d{1,3}))?$/);
  if (timestamp) {
    const seconds = Number(timestamp[1]) * 60 + Number(timestamp[2]) + (timestamp[3] ? Number(`0.${timestamp[3]}`) : 0);
    return Math.max(0, Math.min(videoFrames.length - 1, Math.floor(seconds * videoFps)));
  }
  return null;
}
document.querySelector("#videoFrameSearchButton").addEventListener("click", () => {
  if (!videoFrames.length) return;
  const index = parseVideoFrameQuery(document.querySelector("#videoFrameSearch").value);
  if (index === null) {
    setNotice("Enter a frame number or timestamp such as 120 or 00:05.", true);
    return;
  }
  showVideoFrame(index).catch(reportError);
});
document.querySelector("#videoFrameSearch").addEventListener("keydown", (event) => {
  if (event.key === "Enter") document.querySelector("#videoFrameSearchButton").click();
});
document.querySelector("#videoFrameSlider").addEventListener("change", (event) => {
  showVideoFrame(Number(event.target.value) - 1).catch(reportError);
});
document.querySelector("#videoPlayButton").addEventListener("click", playVideoPreview);
document.querySelector("#videoStopButton").addEventListener("click", stopVideoPreview);
document.querySelector("#videoPlaybackPreviousButton").addEventListener("click", () => {
  if (videoPlaying) pauseVideoPreview();
  seekVideoPlaybackFrame(videoPlaybackIndex - 1);
});
document.querySelector("#videoPlaybackNextButton").addEventListener("click", () => {
  if (videoPlaying) pauseVideoPreview();
  seekVideoPlaybackFrame(videoPlaybackIndex + 1);
});
videoPlaybackSlider.addEventListener("input", (event) => {
  seekVideoPlaybackFrame(Number(event.target.value) - 1);
});
function seekVideoPlaybackFromPointer(event) {
  if (!videoFrames.length || !videoAcceptedGenomes.some(Boolean)) return;
  const bounds = videoFrameProgressTrack.getBoundingClientRect();
  const position = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
  seekVideoPlaybackFrame(Math.round(position * (videoFrames.length - 1)));
}
videoFrameProgressTrack.addEventListener("pointerdown", (event) => {
  seekVideoPlaybackFromPointer(event);
  videoFrameProgressTrack.setPointerCapture(event.pointerId);
});
videoFrameProgressTrack.addEventListener("pointermove", (event) => {
  if (videoFrameProgressTrack.hasPointerCapture(event.pointerId)) seekVideoPlaybackFromPointer(event);
});
document.querySelector("#videoSaveButton").addEventListener("click", saveVideoProject);
document.querySelector("#videoSaveToonButton").addEventListener("click", saveVideoProjectToon);
document.querySelector("#videoExportButton").addEventListener("click", () => downloadVideoFile());

updateControlLabels();
if (navigator.gpu) {
  setGpuState("pending", "WebGPU available");
  setNotice("WebGPU is available. Load an image or try the sample artwork to begin.");
} else {
  setGpuState("error", "WebGPU unavailable");
  setNotice("WebGPU is required. Try a recent Chrome or Edge on HTTPS or localhost.", true);
}
makeSample();
  