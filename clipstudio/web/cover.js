(() => {
  const get = (id) => document.getElementById(id);
  const dialog = get("cover-dialog");
  const canvas = get("cover-canvas");
  const ctx = canvas.getContext("2d");
  const source = get("video");
  const [, , jobId, clipNumber] = location.pathname.split("/");
  const endpoint = `/api/jobs/${jobId}/clips/${clipNumber}/cover`;
  const formats = { vertical: [720, 1280], tall: [720, 1520], landscape: [1280, 720], square: [720, 720] };
  const controls = ["aspect", "text", "font", "color", "size", "shade", "x", "y",
    "bg-x", "bg-y", "bg-zoom", "brightness", "theme"];
  const ratios = { vertical: "9:16", tall: "9:19", landscape: "16:9", square: "1:1" };
  let background;
  let opened = false;
  const frameStrip = get("cover-frames");
  const frameScroll = get("cover-frames-scroll");
  const framePrev = get("cover-frames-prev");
  const frameNext = get("cover-frames-next");
  let sampledRanges;
  let selectedFrame;

  const status = (message) => { get("cover-status").textContent = message; };
  const percent = (id) => Number(get(id).value) / 100;

  function imageSize(target, image, adjusted) {
    const width = image?.naturalWidth || image?.videoWidth || image?.width;
    const height = image?.naturalHeight || image?.videoHeight || image?.height;
    if (!width || !height) return null;
    const scale = Math.max(target.width / width, target.height / height) * (adjusted ? percent("cover-bg-zoom") : 1);
    return [width * scale, height * scale];
  }

  function paint(target, image, adjusted = false) {
    const drawing = target.getContext("2d");
    drawing.fillStyle = "#182422";
    drawing.fillRect(0, 0, target.width, target.height);
    const size = imageSize(target, image, adjusted);
    if (!size) return;
    const [w, h] = size;
    const x = adjusted ? (1 - percent("cover-bg-x")) / 2 : .5;
    const y = adjusted ? (1 - percent("cover-bg-y")) / 2 : .5;
    drawing.save();
    if (adjusted) drawing.filter = `brightness(${percent("cover-brightness")})`;
    drawing.drawImage(image, (target.width - w) * x, (target.height - h) * y, w, h);
    drawing.restore();
  }

  function render() {
    [canvas.width, canvas.height] = formats[get("cover-aspect").value];
    paint(canvas, background, true);
    ctx.fillStyle = `rgba(0,0,0,${percent("cover-shade")})`;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const theme = get("cover-theme").value;
    if (theme === "editorial") {
      const fade = ctx.createLinearGradient(0, canvas.height * .35, 0, canvas.height);
      fade.addColorStop(0, "#0e142200");
      fade.addColorStop(.62, "#101b31dc");
      fade.addColorStop(1, "#0b101b");
      ctx.fillStyle = fade;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    const size = Math.min(canvas.width, canvas.height) * percent("cover-size");
    const x = canvas.width * percent("cover-x"), y = canvas.height * percent("cover-y");
    const maxWidth = Math.max(canvas.width * .2, 2 * Math.min(x, canvas.width - x) - 30);
    ctx.font = `bold ${size}px ${get("cover-font").value}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    ctx.lineWidth = Math.max(2, size / 13);
    ctx.strokeStyle = "#111111";
    ctx.fillStyle = get("cover-color").value;
    const lines = [];
    for (const paragraph of get("cover-text").value.split("\n")) {
      let line = "";
      for (const word of paragraph.split(/\s+/)) {
        const candidate = line ? line + " " + word : word;
        if (line && ctx.measureText(candidate).width > maxWidth) {
          lines.push(line);
          line = word;
        } else line = candidate;
      }
      lines.push(line);
    }
    const lineHeight = size * 1.12;
    const blockTop = Math.max(size / 2, Math.min(y - (lines.length - 1) * lineHeight / 2,
      canvas.height - size / 2 - (lines.length - 1) * lineHeight));
    if (lines.some((line) => line.trim()) && theme !== "plain") {
      const span = Math.min(maxWidth, Math.max(...lines.map((line) => ctx.measureText(line).width)));
      if (theme === "banner") {
        const padding = size * .42;
        ctx.fillStyle = "#111b31ed";
        ctx.beginPath();
        ctx.roundRect(x - span / 2 - padding, blockTop - size * .66, span + padding * 2,
          size * 1.33 + (lines.length - 1) * lineHeight, size * .16);
        ctx.fill();
      } else {
        const accent = Math.min(span, size * 2.6);
        ctx.fillStyle = "#6fa2ff";
        ctx.fillRect(x - accent / 2, Math.max(0, blockTop - size * .8), accent, Math.max(3, size * .075));
      }
      ctx.fillStyle = get("cover-color").value;
    }
    lines.forEach((line, i) => {
      ctx.strokeText(line, x, blockTop + i * lineHeight, maxWidth);
      ctx.fillText(line, x, blockTop + i * lineHeight, maxWidth);
    });
  }

  function snapshot(video) {
    const image = document.createElement("canvas");
    const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight));
    image.width = Math.round(video.videoWidth * scale);
    image.height = Math.round(video.videoHeight * scale);
    image.getContext("2d").drawImage(video, 0, 0, image.width, image.height);
    return image;
  }

  function currentFrame() {
    if (source.readyState < 2) return status("Дождитесь загрузки видео.");
    clearFrameSelection();
    background = snapshot(source);
    render();
    status("Текущий кадр выбран.");
  }

  function waitFor(video, event, change) {
    return new Promise((resolve, reject) => {
      const clean = () => {
        clearTimeout(timer);
        video.removeEventListener(event, ready);
        video.removeEventListener("error", fail);
      };
      const ready = () => { clean(); resolve(); };
      const fail = () => { clean(); reject(new Error("Не удалось получить кадр из видео.")); };
      const timer = setTimeout(fail, 12000);
      video.addEventListener(event, ready, { once: true });
      video.addEventListener("error", fail, { once: true });
      change();
    });
  }

  function score(frame) {
    const small = document.createElement("canvas");
    small.width = 48;
    small.height = 48;
    paint(small, frame);
    const data = small.getContext("2d").getImageData(0, 0, 48, 48).data;
    let previous = 0, brightness = 0, edges = 0, clipped = 0;
    for (let i = 0; i < data.length; i += 4) {
      const luminance = data[i] * .2126 + data[i + 1] * .7152 + data[i + 2] * .0722;
      brightness += luminance;
      if (i % (48 * 4)) edges += Math.abs(luminance - previous);
      if (luminance < 15 || luminance > 244) clipped++;
      previous = luminance;
    }
    return edges / 2304 - Math.abs(brightness / 2304 - 125) * .12 - clipped / 2304 * 18;
  }

  async function* sampleFrames(candidates, count) {
    if (!source.src) throw new Error("Дождитесь загрузки видео.");
    const sampler = document.createElement("video");
    sampler.muted = true;
    sampler.preload = "auto";
    try {
      await waitFor(sampler, "loadeddata", () => { sampler.src = source.src; });
      const length = candidates.reduce((sum, [start, end]) => sum + end - start, 0);
      for (let index = 0; index < count; index++) {
        let position = length * (index + .5) / count;
        for (const [start, end] of candidates) {
          if (position < end - start) {
            const time = Math.max(0, Math.min(sampler.duration - .01, (start + position) / 1000));
            if (Math.abs(sampler.currentTime - time) > .005) {
              await waitFor(sampler, "seeked", () => { sampler.currentTime = time; });
            }
            yield { frame: snapshot(sampler), time };
            break;
          }
          position -= end - start;
        }
      }
    } finally {
      sampler.removeAttribute("src");
      sampler.load();
    }
  }

  async function autoFrame() {
    let best = -Infinity;
    let candidate;
    for await (const { frame } of sampleFrames(playbackRanges(), 7)) {
      const quality = score(frame);
      if (quality > best) { best = quality; candidate = frame; }
    }
    if (!candidate) throw new Error("В клипе нет доступных кадров.");
    clearFrameSelection();
    background = candidate;
    render();
    status("Кадр выбран по резкости и освещению.");
  }

  function clearFrameSelection() {
    selectedFrame?.button.setAttribute("aria-pressed", "false");
    selectedFrame = undefined;
  }

  async function fillFrameStrip() {
    const ranges = playbackRanges();
    const signature = JSON.stringify(ranges);
    if (signature === sampledRanges) return;
    sampledRanges = signature;
    clearFrameSelection();
    frameStrip.replaceChildren();
    frameStrip.scrollLeft = 0;
    updateFrameScroll();
    const feedback = get("cover-frame-status");
    feedback.textContent = "Загружаем…";
    try {
      const length = ranges.reduce((sum, [start, end]) => sum + end - start, 0);
      const count = Math.min(28, Math.max(1, Math.ceil(length / 1800)));
      for await (const { frame, time } of sampleFrames(ranges, count)) {
        if (sampledRanges !== signature) return;
        const url = frame.toDataURL("image/jpeg", .86);
        const button = document.createElement("button");
        button.type = "button";
        button.className = "secondary";
        button.setAttribute("aria-pressed", "false");
        const tenths = Math.floor(time * 10);
        const stamp = `${Math.floor(tenths / 600)}:${((tenths % 600) / 10).toFixed(1).padStart(4, "0")}`;
        const thumbnail = document.createElement("canvas");
        thumbnail.width = 160;
        thumbnail.height = 90;
        paint(thumbnail, frame);
        const image = new Image();
        image.alt = "";
        image.src = thumbnail.toDataURL("image/jpeg", .8);
        button.append(image, stamp);
        button.onclick = async () => {
          clearFrameSelection();
          const choice = { button, image: loadImage(url) };
          selectedFrame = choice;
          button.setAttribute("aria-pressed", "true");
          const frameImage = await choice.image;
          if (selectedFrame !== choice) return;
          background = frameImage;
          get("cover-bg-x").value = get("cover-bg-y").value = 0;
          get("cover-bg-zoom").value = get("cover-brightness").value = 100;
          render();
          status(`Кадр ${stamp} выбран для обложки.`);
        };
        frameStrip.append(button);
        updateFrameScroll();
      }
      if (sampledRanges === signature) feedback.textContent = frameStrip.children.length ? "" : "Нет кадров";
    } catch (error) {
      if (sampledRanges !== signature) return;
      sampledRanges = undefined;
      feedback.textContent = error.message;
    }
  }

  function updateFrameScroll() {
    const limit = Math.max(0, frameStrip.scrollWidth - frameStrip.clientWidth);
    const position = Math.round(frameStrip.scrollLeft);
    frameScroll.max = limit;
    frameScroll.value = position;
    frameScroll.disabled = limit === 0;
    framePrev.disabled = position <= 0;
    frameNext.disabled = position >= limit;
  }

  framePrev.onclick = () => frameStrip.scrollBy({ left: -frameStrip.clientWidth, behavior: "smooth" });
  frameNext.onclick = () => frameStrip.scrollBy({ left: frameStrip.clientWidth, behavior: "smooth" });
  frameScroll.addEventListener("input", () => {
    frameStrip.scrollLeft = frameScroll.valueAsNumber;
  });
  frameStrip.addEventListener("scroll", updateFrameScroll, { passive: true });
  new ResizeObserver(updateFrameScroll).observe(frameStrip);

  async function post(data) {
    const response = await fetch(endpoint, { method: "POST",
      headers: { "X-Clip-Studio": "1", "Content-Type": "application/json" }, body: JSON.stringify(data) });
    const json = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(json.error || `Ошибка сервера (${response.status})`);
    return json;
  }

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("Не удалось открыть изображение."));
      image.src = url;
    });
  }

  function action(id, working, task) {
    const button = get(id);
    button.onclick = async () => {
      button.disabled = true;
      status(working);
      try { await task(); } catch (error) { status(error.message); }
      finally { button.disabled = false; }
    };
  }

  const coverButton = get("open-cover");
  function setCoverRoute(open) {
    const url = new URL(location.href);
    if (open) url.searchParams.set("cover", "1");
    else url.searchParams.delete("cover");
    if (url.href !== location.href) window.history.replaceState(window.history.state, "", url);
  }
  coverButton.onclick = async () => {
    if (dialog.open || get("workspace").hidden) return;
    source.pause();
    dialog.showModal();
    setCoverRoute(true);
    if (!opened) {
      opened = true;
      const mode = get("frame").dataset.aspect;
      get("cover-aspect").value = formats[mode] ? mode : "landscape";
      if (source.readyState >= 2) currentFrame();
      else {
        render();
        source.addEventListener("loadeddata", () => {
          if (dialog.open && !background) currentFrame();
        }, { once: true });
      }
      try {
        const saved = await fetch(endpoint + "/project");
        if (saved.ok) {
          const project = await saved.json();
          if (project.background) background = await loadImage(project.background);
          for (const id of controls) {
            if (typeof project.fields[id] === "string") get("cover-" + id).value = project.fields[id];
          }
          render();
          status("Открыта сохранённая обложка.");
        }
      } catch (error) { status(error.message); }
    }
    if (dialog.open) fillFrameStrip();
    const response = await fetch(endpoint, { method: "HEAD" }).catch(() => null);
    if (response?.ok) {
      get("cover-download").href = endpoint;
      get("cover-download").hidden = false;
    }
  };
  get("close-cover").onclick = () => dialog.close();
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    setCoverRoute(false);
    coverButton.focus();
  });
  if (new URLSearchParams(location.search).get("cover") === "1") {
    if (get("workspace").hidden) {
      document.addEventListener("clip-editor-ready", () => coverButton.click(), { once: true });
    } else {
      coverButton.click();
    }
  }
  get("cover-title").onclick = () => {
    get("cover-text").value = get("title").textContent.slice(0, 200);
    render();
  };
  get("cover-frame").onclick = currentFrame;
  action("cover-auto", "Подбираем кадр…", autoFrame);
  get("cover-upload").onchange = async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 8 * 1024 * 1024) {
      return status("Выберите JPG, PNG или WebP до 8 МБ.");
    }
    const url = URL.createObjectURL(file);
    try { background = await loadImage(url); clearFrameSelection(); render(); status("Фон загружен."); }
    catch (error) { status(error.message); }
    finally { URL.revokeObjectURL(url); }
  };
  controls.forEach((id) => {
    get("cover-" + id).addEventListener("input", render);
  });
  let drag;
  canvas.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;
    const bounds = canvas.getBoundingClientRect();
    const [width, height] = imageSize(canvas, background, true) || [canvas.width, canvas.height];
    drag = {
      pointer: event.pointerId, x: event.clientX, y: event.clientY, bounds, moved: false,
      overflowX: Math.max(0, width - canvas.width) * bounds.width / canvas.width,
      overflowY: Math.max(0, height - canvas.height) * bounds.height / canvas.height,
      panX: Number(get("cover-bg-x").value), panY: Number(get("cover-bg-y").value),
    };
    canvas.setPointerCapture(event.pointerId);
  };
  canvas.onpointermove = event => {
    if (drag?.pointer !== event.pointerId) return;
    const x = event.clientX - drag.x, y = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(x, y) < 3) return;
    drag.moved = true;
    const pan = value => Math.round(Math.max(-100, Math.min(100, value)));
    if (drag.overflowX > 0) get("cover-bg-x").value = pan(drag.panX + 200 * x / drag.overflowX);
    if (drag.overflowY > 0) get("cover-bg-y").value = pan(drag.panY + 200 * y / drag.overflowY);
    render();
  };
  canvas.onpointerup = event => {
    if (drag?.pointer !== event.pointerId || drag.moved || !get("cover-text").value.trim()) return;
    const { bounds } = drag;
    const place = (position, length) => Math.round(Math.max(10, Math.min(90, position / length * 100)));
    get("cover-x").value = place(event.clientX - bounds.left, bounds.width);
    get("cover-y").value = place(event.clientY - bounds.top, bounds.height);
    render();
  };
  canvas.onlostpointercapture = () => { drag = undefined; };
  action("cover-ai", "Обрабатываем фон…", async () => {
    if (!background) throw new Error("Сначала выберите кадр или загрузите изображение.");
    const reference = document.createElement("canvas");
    [reference.width, reference.height] = formats[get("cover-aspect").value];
    paint(reference, background, true);
    const key = get("cover-key");
    const result = await post({ action: "ai", image: reference.toDataURL("image/jpeg", .9),
      instruction: get("cover-instruction").value, key: key.value });
    key.value = "";
    background = await loadImage(result.image);
    get("cover-bg-x").value = get("cover-bg-y").value = 0;
    get("cover-bg-zoom").value = get("cover-brightness").value = 100;
    render();
    status("Фон обработан.");
  });
  function styleCover() {
    const title = get("title").textContent.trim();
    const shortTitle = title.split(/\s+/).slice(0, 8).join(" ");
    if (!get("cover-text").value.trim()) {
      get("cover-text").value = shortTitle;
    }
    get("cover-theme").value = "editorial";
    get("cover-font").value = "Arial";
    get("cover-color").value = "#ffffff";
    get("cover-size").value = 10;
    get("cover-shade").value = 0;
    get("cover-x").value = 50;
    get("cover-y").value = 79;
    render();
  }

  action("cover-style", "Собираем обложку…", async () => {
    if (!background) await autoFrame();
    styleCover();
    status("Обложка оформлена. Заголовок и стиль можно менять.");
  });
  action("cover-design", "ИИ готовит композицию и заголовок…", async () => {
    const choice = selectedFrame;
    if (!choice && !background) await autoFrame();
    const input = choice ? await choice.image : background;
    status("ИИ готовит композицию и заголовок…");
    const reference = document.createElement("canvas");
    const width = input.naturalWidth || input.width;
    const height = input.naturalHeight || input.height;
    const scale = Math.min(1, 1400 / Math.max(width, height));
    reference.width = Math.max(1, Math.round(width * scale));
    reference.height = Math.max(1, Math.round(height * scale));
    paint(reference, input);
    const key = get("cover-key");
    const result = await post({ action: "ai-design", image: reference.toDataURL("image/jpeg", .9),
      ratio: ratios[get("cover-aspect").value], instruction: get("cover-instruction").value, key: key.value });
    key.value = "";
    const generated = await loadImage(result.image);
    if (selectedFrame !== choice) return;
    background = generated;
    get("cover-bg-x").value = get("cover-bg-y").value = 0;
    get("cover-bg-zoom").value = get("cover-brightness").value = 100;
    get("cover-text").value = "";
    get("cover-theme").value = "plain";
    get("cover-shade").value = 0;
    render();
    status("Обложка готова. Заголовок встроен в изображение.");
  });
  action("cover-save", "Сохраняем…", async () => {
    let raster = null;
    if (background) {
      raster = document.createElement("canvas");
      const width = background.naturalWidth || background.width;
      const height = background.naturalHeight || background.height;
      const scale = Math.min(1, 1600 / Math.max(width, height));
      raster.width = Math.max(1, Math.round(width * scale));
      raster.height = Math.max(1, Math.round(height * scale));
      paint(raster, background);
    }
    await post({ action: "save", image: canvas.toDataURL("image/jpeg", .94),
      project: { background: raster?.toDataURL("image/jpeg", .87) || null,
        fields: Object.fromEntries(controls.map((id) => [id, get("cover-" + id).value])) } });
    get("cover-download").href = endpoint + "?v=" + Date.now();
    get("cover-download").hidden = false;
    status("Обложка сохранена.");
  });
})();
