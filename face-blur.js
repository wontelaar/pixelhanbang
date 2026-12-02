(() => {
  "use strict";

  const ORT_URL = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.min.js";
  const ORT_WASM = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/";
  // OpenCV의 얼굴 찾기 모델(YuNet, MIT). 640×640 한 장을 넣으면 얼굴 위치를 돌려준다.
  const MODEL_URL = "models/face_detection_yunet_2023mar.onnx";
  const MODEL_SIZE = 640;
  const SCORE_MIN = 0.6;
  const PREVIEW_LONG = 1200;

  const input = document.querySelector("#fileInput");
  const dropzone = document.querySelector("#dropzone");
  const chooseButton = document.querySelector("#chooseButton");
  const fileList = document.querySelector("#fileList");
  const previewWrap = document.querySelector("#facePreviewWrap");
  const canvas = document.querySelector("#faceCanvas");
  const faceCount = document.querySelector("#faceCount");
  const effectInputs = [...document.querySelectorAll('input[name="effect"]')];
  const colorGroup = document.querySelector("#colorGroup");
  const swatches = [...document.querySelectorAll(".face-swatch")];
  const customColor = document.querySelector("#customColor");
  const blurGroup = document.querySelector("#blurGroup");
  const strength = document.querySelector("#strength");
  const strengthValue = document.querySelector("#strengthValue");
  const sizeRange = document.querySelector("#size");
  const sizeValue = document.querySelector("#sizeValue");
  const deleteButton = document.querySelector("#deleteButton");
  const clearButton = document.querySelector("#clearButton");
  const detectButton = document.querySelector("#detectButton");
  const processButton = document.querySelector("#processButton");
  const status = document.querySelector("#status");

  let file = null;
  let image = null;
  let objectUrl = null;
  // 가림 하나 = { x, y, r }: 사진 원래 크기 기준 중심과 기본 반지름. 화면·저장 반지름은 r × 크기 비율.
  let covers = [];
  let selected = -1;
  let gesture = null;
  let color = "#111111";
  let sessionPromise = null;
  let detectRun = 0;

  chooseButton.addEventListener("click", () => input.click());
  dropzone.addEventListener("click", event => {
    if (event.target.closest("button")) return;
    input.click();
  });
  dropzone.addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      input.click();
    }
  });
  input.addEventListener("change", () => selectFile(input.files[0]));
  ["dragenter", "dragover"].forEach(type => dropzone.addEventListener(type, event => {
    event.preventDefault();
    dropzone.classList.add("is-over");
  }));
  ["dragleave", "drop"].forEach(type => dropzone.addEventListener(type, event => {
    event.preventDefault();
    dropzone.classList.remove("is-over");
  }));
  dropzone.addEventListener("drop", event => selectFile(event.dataTransfer.files[0]));

  effectInputs.forEach(radio => radio.addEventListener("change", () => {
    const isFill = effect() === "fill";
    colorGroup.classList.toggle("hidden", !isFill);
    blurGroup.classList.toggle("hidden", isFill);
    drawPreview();
  }));
  swatches.forEach(button => button.addEventListener("click", () => setColor(button.dataset.color)));
  customColor.addEventListener("input", () => setColor(customColor.value));
  strength.addEventListener("input", () => {
    strengthValue.textContent = strength.value;
    drawPreview();
  });
  sizeRange.addEventListener("input", () => {
    sizeValue.textContent = sizeRange.value + "%";
    drawPreview();
  });
  deleteButton.addEventListener("click", deleteSelected);
  clearButton.addEventListener("click", () => {
    covers = [];
    selected = -1;
    updateControls();
    drawPreview();
  });
  detectButton.addEventListener("click", () => detectFaces());
  processButton.addEventListener("click", saveImage);
  canvas.addEventListener("keydown", event => {
    if ((event.key === "Delete" || event.key === "Backspace") && selected >= 0) {
      event.preventDefault();
      deleteSelected();
    }
  });

  function effect() {
    return effectInputs.find(radio => radio.checked).value;
  }

  function setColor(value) {
    color = value;
    swatches.forEach(button => button.setAttribute("aria-pressed", String(button.dataset.color === value)));
    customColor.value = value;
    drawPreview();
  }

  function scale() {
    return Number(sizeRange.value) / 100;
  }

  // ---------- 사진 위 조작: 빈 곳을 누르면 추가, 가림을 끌면 이동, 선택한 가림의 손잡이를 끌면 크기 ----------
  canvas.addEventListener("pointerdown", event => {
    if (!image) return;
    event.preventDefault();
    canvas.focus({ preventScroll: true });
    const point = toImagePoint(event);
    const tolerance = 16 / displayFactor();
    canvas.setPointerCapture(event.pointerId);
    if (selected >= 0) {
      const cover = covers[selected];
      const handle = handlePoint(cover);
      if (Math.hypot(point.x - handle.x, point.y - handle.y) <= tolerance) {
        gesture = { type: "resize", index: selected };
        return;
      }
    }
    const hit = hitTest(point);
    if (hit >= 0) {
      gesture = { type: "move", index: hit, dx: point.x - covers[hit].x, dy: point.y - covers[hit].y, start: point, moved: false, wasSelected: hit === selected };
      selected = hit;
      updateControls();
      drawPreview();
      return;
    }
    gesture = { type: "add", start: point, current: point };
    drawPreview();
  });

  canvas.addEventListener("pointermove", event => {
    if (!gesture) return;
    const point = toImagePoint(event);
    if (gesture.type === "move") {
      if (Math.hypot(point.x - gesture.start.x, point.y - gesture.start.y) * displayFactor() > 4) gesture.moved = true;
      covers[gesture.index].x = point.x - gesture.dx;
      covers[gesture.index].y = point.y - gesture.dy;
    } else if (gesture.type === "resize") {
      const cover = covers[gesture.index];
      cover.r = Math.max(minRadius(), Math.hypot(point.x - cover.x, point.y - cover.y) / scale());
    } else {
      gesture.current = point;
    }
    drawPreview();
  });

  ["pointerup", "pointercancel"].forEach(type => canvas.addEventListener(type, event => {
    if (!gesture) return;
    if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    const done = gesture;
    gesture = null;
    if (type === "pointerup") {
      if (done.type === "move" && !done.moved && done.wasSelected) {
        // 이미 선택한 가림을 한 번 더 누르면 선택을 푼다.
        selected = -1;
      } else if (done.type === "add") {
        const dragged = Math.hypot(done.current.x - done.start.x, done.current.y - done.start.y);
        const radius = dragged * displayFactor() > 8 ? Math.max(minRadius(), dragged / scale()) : defaultRadius();
        covers.push({ x: done.start.x, y: done.start.y, r: radius });
        selected = covers.length - 1;
      }
    }
    updateControls();
    drawPreview();
  }));

  function deleteSelected() {
    if (selected < 0) return;
    covers.splice(selected, 1);
    selected = -1;
    updateControls();
    drawPreview();
  }

  function hitTest(point) {
    for (let i = covers.length - 1; i >= 0; i -= 1) {
      const cover = covers[i];
      if (Math.hypot(point.x - cover.x, point.y - cover.y) <= cover.r * scale()) return i;
    }
    return -1;
  }

  function handlePoint(cover) {
    const radius = cover.r * scale();
    return { x: cover.x + radius * Math.SQRT1_2, y: cover.y + radius * Math.SQRT1_2 };
  }

  function minRadius() {
    return Math.max(4, Math.min(image.width, image.height) * 0.01);
  }

  // 새로 누른 곳의 크기는 이미 찾은 얼굴들의 중간 크기를 따르고, 없으면 사진 짧은 변의 7%로 한다.
  function defaultRadius() {
    if (covers.length) {
      const sorted = covers.map(cover => cover.r).sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    }
    return Math.min(image.width, image.height) * 0.07;
  }

  function displayFactor() {
    return canvas.getBoundingClientRect().width / image.width;
  }

  function toImagePoint(event) {
    const rect = canvas.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width * image.width;
    const y = (event.clientY - rect.top) / rect.height * image.height;
    return { x: Math.min(image.width, Math.max(0, x)), y: Math.min(image.height, Math.max(0, y)) };
  }

  // ---------- 사진 불러오기 ----------
  async function selectFile(candidate) {
    if (!candidate || !/^image\/(jpeg|png|webp)$/.test(candidate.type) || candidate.size > 25 * 1024 * 1024) {
      setStatus("JPG, PNG, WebP 이미지(25MB 이하) 한 장을 선택해 주세요.", "error");
      return;
    }
    setStatus("사진을 불러오고 있어요…", "");
    try {
      const decoded = await createImageBitmap(candidate, { imageOrientation: "from-image" });
      closeImage(image);
      file = candidate;
      image = decoded;
      covers = [];
      selected = -1;
      const fit = Math.min(1, PREVIEW_LONG / Math.max(image.width, image.height));
      canvas.width = Math.max(1, Math.round(image.width * fit));
      canvas.height = Math.max(1, Math.round(image.height * fit));
      renderFile();
      previewWrap.classList.add("is-visible");
      // 사진을 올린 뒤에는 큰 업로드 칸을 접어 미리보기를 크게 보여 준다. ×로 지우면 다시 나타난다.
      dropzone.hidden = true;
      updateControls();
      drawPreview();
      const rect = canvas.getBoundingClientRect();
      if (rect.top < 0 || rect.bottom > window.innerHeight) canvas.scrollIntoView({ behavior: "smooth", block: "center" });
      await detectFaces();
    } catch (error) {
      console.error(error);
      setStatus("이 사진을 불러오지 못했어요. 다른 사진으로 다시 시도해 주세요.", "error");
    }
  }

  function renderFile() {
    clearObjectUrl();
    fileList.replaceChildren();
    const row = document.createElement("div");
    row.className = "file-row";
    const thumb = document.createElement("img");
    thumb.className = "file-thumb";
    thumb.alt = "";
    objectUrl = URL.createObjectURL(file);
    thumb.src = objectUrl;
    const info = document.createElement("div");
    const name = document.createElement("div");
    name.className = "file-name";
    name.textContent = file.name;
    const meta = document.createElement("div");
    meta.className = "file-meta";
    meta.textContent = `${formatBytes(file.size)} · ${image.width} × ${image.height}`;
    info.append(name, meta);
    const remove = document.createElement("button");
    remove.className = "remove-file";
    remove.type = "button";
    remove.setAttribute("aria-label", "이 이미지 삭제");
    remove.textContent = "×";
    remove.addEventListener("click", clearFile);
    row.append(thumb, info, remove);
    fileList.appendChild(row);
  }

  function clearObjectUrl() {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
  }

  function clearFile() {
    detectRun += 1;
    clearObjectUrl();
    fileList.replaceChildren();
    closeImage(image);
    file = null;
    image = null;
    covers = [];
    selected = -1;
    input.value = "";
    previewWrap.classList.remove("is-visible");
    dropzone.hidden = false;
    updateControls();
    setStatus("", "");
  }

  function updateControls() {
    const count = covers.length;
    faceCount.textContent = count ? `가린 곳 ${count}개` : "가릴 곳이 없어요";
    deleteButton.disabled = selected < 0;
    clearButton.disabled = count === 0;
    detectButton.disabled = !image;
    processButton.disabled = !image || count === 0;
  }

  // ---------- 얼굴 찾기 ----------
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = src;
      script.onload = resolve;
      script.onerror = () => reject(new Error("script load failed"));
      document.head.appendChild(script);
    });
  }

  function loadSession() {
    if (!sessionPromise) {
      sessionPromise = (async () => {
        if (!window.ort) await loadScript(ORT_URL);
        window.ort.env.wasm.wasmPaths = ORT_WASM;
        return window.ort.InferenceSession.create(MODEL_URL, { executionProviders: ["wasm"] });
      })();
      sessionPromise.catch(() => { sessionPromise = null; });
    }
    return sessionPromise;
  }

  async function detectFaces() {
    if (!image) return;
    const run = ++detectRun;
    const target = image;
    detectButton.disabled = true;
    processButton.disabled = true;
    setStatus("사진 속 얼굴을 찾고 있어요… 처음 한 번은 준비에 몇 초 걸려요.", "");
    try {
      const session = await loadSession();
      const boxes = await findFaces(session, target, () => run !== detectRun);
      if (run !== detectRun) return;
      covers = boxes.map(box => ({ x: box.x + box.w / 2, y: box.y + box.h / 2, r: Math.max(box.w, box.h) / 2 }));
      selected = -1;
      updateControls();
      drawPreview();
      if (covers.length) {
        setStatus(`얼굴 ${covers.length}개를 찾아 가렸어요. 빠진 얼굴은 사진을 눌러 추가하고, 잘못 가린 곳은 눌러서 고른 뒤 ‘선택 삭제’를 누르세요.`, "success");
      } else {
        setStatus("얼굴을 찾지 못했어요. 가릴 곳을 사진 위에서 누르거나 끌어서 직접 추가하세요.", "");
      }
    } catch (error) {
      console.error(error);
      if (run !== detectRun) return;
      updateControls();
      setStatus("얼굴 자동 찾기를 쓸 수 없어요. 가릴 곳을 사진 위에서 직접 눌러 추가하세요.", "error");
    }
  }

  // 단체 사진의 작은 얼굴도 찾도록 사진 전체 → 2×2 → 4×4 조각으로 나눠 찾고, 겹친 결과는 하나로 합친다.
  async function findFaces(session, source, cancelled) {
    const width = source.width;
    const height = source.height;
    const found = [];
    for (const grid of [1, 2, 4]) {
      if (grid > 1 && Math.max(width, height) / grid < 320) continue;
      const tileW = width / grid;
      const tileH = height / grid;
      for (let gy = 0; gy < grid; gy += 1) {
        for (let gx = 0; gx < grid; gx += 1) {
          if (cancelled()) return [];
          const x0 = Math.max(0, Math.floor(gx * tileW - tileW * 0.25));
          const y0 = Math.max(0, Math.floor(gy * tileH - tileH * 0.25));
          const x1 = Math.min(width, Math.ceil((gx + 1) * tileW + tileW * 0.25));
          const y1 = Math.min(height, Math.ceil((gy + 1) * tileH + tileH * 0.25));
          const boxes = await detectTile(session, source, x0, y0, x1 - x0, y1 - y0);
          boxes.forEach(box => found.push({ ...box, x: box.x + x0, y: box.y + y0 }));
        }
      }
    }
    found.sort((a, b) => b.score - a.score);
    const kept = [];
    found.forEach(box => {
      if (kept.every(other => overlap(box, other) < 0.3 && containment(box, other) < 0.6)) kept.push(box);
    });
    return kept;
  }

  const tileCanvas = document.createElement("canvas");
  tileCanvas.width = MODEL_SIZE;
  tileCanvas.height = MODEL_SIZE;

  // 조각을 640×640 왼쪽 위에 맞춰 넣고(남는 곳은 검정), 모델이 받는 BGR·0~255 형태로 바꿔 돌린다.
  async function detectTile(session, source, sx, sy, sw, sh) {
    const fit = MODEL_SIZE / Math.max(sw, sh);
    const ctx = tileCanvas.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, MODEL_SIZE, MODEL_SIZE);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, Math.round(sw * fit), Math.round(sh * fit));
    const pixels = ctx.getImageData(0, 0, MODEL_SIZE, MODEL_SIZE).data;
    const area = MODEL_SIZE * MODEL_SIZE;
    const tensor = new Float32Array(area * 3);
    for (let i = 0; i < area; i += 1) {
      tensor[i] = pixels[i * 4 + 2];
      tensor[area + i] = pixels[i * 4 + 1];
      tensor[area * 2 + i] = pixels[i * 4];
    }
    const output = await session.run({ input: new window.ort.Tensor("float32", tensor, [1, 3, MODEL_SIZE, MODEL_SIZE]) });
    const boxes = [];
    [8, 16, 32].forEach(stride => {
      const cols = MODEL_SIZE / stride;
      const cls = output["cls_" + stride].data;
      const obj = output["obj_" + stride].data;
      const bbox = output["bbox_" + stride].data;
      for (let i = 0; i < cls.length; i += 1) {
        const score = Math.sqrt(clamp01(cls[i]) * clamp01(obj[i]));
        if (score < SCORE_MIN) continue;
        const row = Math.floor(i / cols);
        const col = i % cols;
        const cx = (col + bbox[i * 4]) * stride;
        const cy = (row + bbox[i * 4 + 1]) * stride;
        const w = Math.exp(bbox[i * 4 + 2]) * stride;
        const h = Math.exp(bbox[i * 4 + 3]) * stride;
        boxes.push({ x: (cx - w / 2) / fit, y: (cy - h / 2) / fit, w: w / fit, h: h / fit, score });
      }
    });
    return boxes;
  }

  function clamp01(value) {
    return Math.min(1, Math.max(0, value));
  }

  function intersection(a, b) {
    const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    return Math.max(0, w) * Math.max(0, h);
  }

  function overlap(a, b) {
    const shared = intersection(a, b);
    return shared / (a.w * a.h + b.w * b.h - shared);
  }

  function containment(a, b) {
    return intersection(a, b) / Math.min(a.w * a.h, b.w * b.h);
  }

  // ---------- 그리기 ----------
  function render(target) {
    const ctx = target.getContext("2d");
    const factor = target.width / image.width;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(image, 0, 0, target.width, target.height);
    const fill = effect() === "fill";
    // 흐림은 모두 원본에서 떠 와야 겹친 가림끼리 서로의 결과를 다시 흐리지 않는다.
    const original = fill ? null : copyCanvas(target);
    covers.forEach(cover => {
      const cx = cover.x * factor;
      const cy = cover.y * factor;
      const radius = cover.r * scale() * factor;
      if (fill) {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(cx, cy, radius, 0, Math.PI * 2);
        ctx.fill();
      } else {
        drawBlurCircle(ctx, original, cx, cy, radius);
      }
    });
  }

  function copyCanvas(source) {
    const copy = document.createElement("canvas");
    copy.width = source.width;
    copy.height = source.height;
    copy.getContext("2d").drawImage(source, 0, 0);
    return copy;
  }

  // 원 둘레의 네모를 아주 작게 줄였다가 두 배씩 단계적으로 키워 부드럽게 흐린다(사파리에서도 같은 결과).
  // 가장자리는 살짝 번지게 잘라 붙여 원 모양 테두리가 딱딱하게 보이지 않게 한다.
  function drawBlurCircle(ctx, source, cx, cy, radius) {
    const size = Math.max(2, Math.ceil(radius * 2));
    const left = Math.round(cx - radius);
    const top = Math.round(cy - radius);
    const level = Number(strength.value);
    const shrink = Math.max(3, Math.round(size / (2 + level * 0.9)));
    const target = Math.max(1, Math.round(size / shrink));
    let current = document.createElement("canvas");
    current.width = target;
    current.height = target;
    let currentCtx = current.getContext("2d");
    currentCtx.imageSmoothingEnabled = true;
    currentCtx.imageSmoothingQuality = "high";
    currentCtx.drawImage(source, left, top, size, size, 0, 0, target, target);
    while (current.width < size) {
      const next = document.createElement("canvas");
      next.width = Math.min(size, current.width * 2);
      next.height = next.width;
      const nextCtx = next.getContext("2d");
      nextCtx.imageSmoothingEnabled = true;
      nextCtx.imageSmoothingQuality = "high";
      nextCtx.drawImage(current, 0, 0, next.width, next.height);
      current = next;
      currentCtx = nextCtx;
    }
    const gradient = currentCtx.createRadialGradient(size / 2, size / 2, size / 2 * 0.82, size / 2, size / 2, size / 2);
    gradient.addColorStop(0, "rgba(0,0,0,1)");
    gradient.addColorStop(1, "rgba(0,0,0,0)");
    currentCtx.globalCompositeOperation = "destination-in";
    currentCtx.fillStyle = gradient;
    currentCtx.fillRect(0, 0, size, size);
    ctx.drawImage(current, left, top, size, size);
  }

  function drawPreview() {
    if (!image) return;
    render(canvas);
    const ctx = canvas.getContext("2d");
    const factor = canvas.width / image.width;
    const line = Math.max(1.5, canvas.width / canvas.getBoundingClientRect().width * 1.5 || 1.5);
    ctx.save();
    covers.forEach((cover, index) => {
      const radius = cover.r * scale() * factor;
      ctx.beginPath();
      ctx.arc(cover.x * factor, cover.y * factor, radius, 0, Math.PI * 2);
      ctx.lineWidth = index === selected ? line * 2 : line;
      ctx.setLineDash(index === selected ? [] : [line * 4, line * 3]);
      ctx.strokeStyle = index === selected ? "#1565d8" : "rgba(255, 255, 255, .9)";
      ctx.stroke();
      if (index !== selected) return;
      const handle = handlePoint(cover);
      ctx.beginPath();
      ctx.arc(handle.x * factor, handle.y * factor, line * 5, 0, Math.PI * 2);
      ctx.fillStyle = "#fff";
      ctx.fill();
      ctx.lineWidth = line * 1.5;
      ctx.stroke();
    });
    if (gesture && gesture.type === "add") {
      const dragged = Math.hypot(gesture.current.x - gesture.start.x, gesture.current.y - gesture.start.y);
      if (dragged * displayFactor() > 8) {
        ctx.beginPath();
        ctx.arc(gesture.start.x * factor, gesture.start.y * factor, dragged * factor, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(21, 101, 216, .18)";
        ctx.fill();
        ctx.setLineDash([]);
        ctx.lineWidth = line;
        ctx.strokeStyle = "#1565d8";
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // ---------- 저장 ----------
  if (window.PixelHandoff) window.PixelHandoff.mount(status, async () => image && file ? makeResult() : null);

  async function makeResult() {
    const mime = file.type === "image/png" ? "image/png" : file.type === "image/webp" ? "image/webp" : "image/jpeg";
    const result = document.createElement("canvas");
    result.width = image.width;
    result.height = image.height;
    render(result);
    const blob = await new Promise((resolve, reject) => result.toBlob(value => value ? resolve(value) : reject(new Error("save failed")), mime, .92));
    return { blob, name: outputName(file.name, mime) };
  }

  async function saveImage() {
    if (!image || !file || !covers.length) return;
    processButton.disabled = true;
    setStatus("얼굴을 가린 사진을 저장하고 있어요…", "");
    try {
      const { blob, name } = await makeResult();
      downloadBlob(blob, name);
      setStatus(`가린 곳 ${covers.length}개 · ${image.width} × ${image.height} 저장 준비 완료`, "success");
    } catch (error) {
      console.error(error);
      setStatus("저장하지 못했어요. 다른 사진으로 다시 시도해 주세요.", "error");
    } finally {
      processButton.disabled = !image || covers.length === 0;
    }
  }

  function outputName(name, mime) {
    const base = name.replace(/\.[^.]+$/, "").replace(/[\\/:*?"<>|]/g, "-").slice(0, 80) || "image";
    const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
    return `${base}-face.${ext}`;
  }

  function closeImage(value) {
    if (value && typeof value.close === "function") value.close();
  }

  function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  function setStatus(message, kind) {
    status.textContent = message;
    status.className = "status" + (kind ? " " + kind : "");
  }
})();
