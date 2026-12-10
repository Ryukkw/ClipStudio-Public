const byId = (id) => document.getElementById(id);
const [, , job, number] = location.pathname.split("/");
const api = `/api/jobs/${job}/clips/${number}/edit`;
const video = byId("video");
const seek = byId("seek");
const timeline = byId("timeline-scroll");
const ruler = byId("ruler");
const rows = byId("cues");
const start = byId("start");
const end = byId("end");
const exportButton = byId("export");
const exportButtonLabel = exportButton.textContent;
const clipTitle = byId("title");
const presetArtwork = byId("preset-artwork");
let yearReview = false;
let sourcePreset = "standard";
const clipPreset = byId("clip-preset");

function refreshPresetArtwork() {
  if (yearReview) presetArtwork.src = `${api}/files/${clipPreset.value}.png?v=6&title=${encodeURIComponent(clipTitle.textContent)}`;
}
const renameClipForm = byId("rename-clip");
let nameInput = byId("clip-name-input");
const suggestTitleButton = byId("suggest-clip-title");
const titleSuggestions = byId("clip-title-suggestions");
let titleRequest;
const seconds = (ms) => (ms / 1000).toFixed(3);
const millis = (input) => Math.round(input.valueAsNumber * 1000);
let duration;
let timelineDuration = 0;
let timelineSegments = [];
let timelineZoom = 1;
let storyboard;
let frameTimes = [];
let sourceAspect;
let ranges = [];
let removedCues = [];
let originalCues = [];
let selectedCut;
let selected = 0;
let frameRequest;
let auditioningCue = false;
const undoStack = [];
const redoStack = [];
let lastEdit;
let latestExport;
let exporting = false;
const aspect = byId("aspect");
const framing = byId("framing");
const volume = byId("volume");
const style = byId("style");
const panX = byId("pan-x");
const panY = byId("pan-y");
const zoom = byId("zoom");
const cameraTrack = byId("camera-track");
const removeCameraPoint = byId("remove-camera-point");
const cameraMenu = byId("camera-point-menu");
const createCameraPointButton = byId("create-camera-point");
const copyCameraPointButton = byId("copy-camera-point");
const pasteCameraPointButton = byId("paste-camera-point");
const deleteCameraPointButton = byId("delete-camera-point");
let cameraMenuMarker;
let cameraMenuTime;
let copiedCamera;
let baseCamera = [0, 0, 0, 100];
let cameraPoints = [];
let activeCamera;
const frame = byId("frame");
const highlight = byId("highlight");
const highlightColor = byId("highlight-color");
const captionPreview = byId("caption-preview");
const wordPane = byId("clip-words");
const wordEditor = byId("clip-word-editor");
const wordMenu = byId("clip-word-menu");
const wordsView = byId("view-words");
const captionLayoutMenu = byId("caption-layout-menu");
let lastCaptionLayout;
const removedMenu = byId("removed-caption-menu");
const cueWordRanges = new WeakMap();
let captionMode = "words";
let selectedCaptionWord;
let lastCaptionRow;
let addingCaptionText = false;
let captionWordButtons = [];
let captionWordAnchor;
let captionWordPair;
const mergeCaptionWords = byId("merge-caption-words");
let markedCaptionWord;
let highlightedCue;
let followCaptionWords = true;
let wordPaneScrollTop = 0;
let draggedCaption;
let captionDropTarget;
let keepCaptionScrollOnSeek = false;
let overflow = [0, 0];
let spokenWords = [];
let recognizingWords = false;
let lastCaption;

byId("back").href = `/#${job}`;

function closeRenameClip(focus = true) {
  renameClipForm.hidden = true;
  titleRequest?.abort();
  titleSuggestions.hidden = true;
  titleSuggestions.replaceChildren();
  clipTitle.closest("h1").hidden = false;
  if (focus) clipTitle.focus({ preventScroll: true });
}

clipTitle.onclick = () => {
  nameInput.value = yearReview ? clipTitle.textContent : clipTitle.textContent.replace(/\s*\n\s*/g, " ");
  clipTitle.closest("h1").hidden = true;
  renameClipForm.hidden = false;
  nameInput.focus({ preventScroll: true });
  nameInput.select();
};

async function saveClipTitle(focus) {
  if (nameInput.disabled || renameClipForm.hidden) return;
  const title = nameInput.value.trim();
  if (!title || title === clipTitle.textContent) {
    closeRenameClip(focus);
    return;
  }
  nameInput.disabled = true;
  try {
    const saved = await request({ title, preset: clipPreset.value }, "/title", { keepalive: true });
    clipTitle.textContent = saved.title;
    refreshPresetArtwork();
    updateExportNotice();
    closeRenameClip(focus);
  } catch (error) {
    notice(error.message, true);
    nameInput.disabled = false;
    if (focus) nameInput.focus({ preventScroll: true });
  } finally {
    nameInput.disabled = false;
  }
}

renameClipForm.addEventListener("pointerdown", event => {
  event.target.closest("button:not(:disabled)")?.focus({ preventScroll: true });
});
renameClipForm.addEventListener("focusout", event => {
  if (event.relatedTarget && renameClipForm.contains(event.relatedTarget)) return;
  saveClipTitle(false);
});
renameClipForm.addEventListener("keydown", event => {
  if (event.key === "Escape" && !nameInput.disabled) {
    event.preventDefault();
    closeRenameClip();
  }
});
renameClipForm.onsubmit = event => {
  event.preventDefault();
  saveClipTitle(true);
};

suggestTitleButton.onclick = async () => {
  const controller = new AbortController();
  titleRequest = controller;
  nameInput.focus({ preventScroll: true });
  suggestTitleButton.disabled = true;
  suggestTitleButton.textContent = "Генерируем…";
  try {
    const { titles } = await request(editSnapshot(), "/title-suggestions", { signal: controller.signal });
    if (controller.signal.aborted) return;
    titleSuggestions.replaceChildren(...titles.map(title => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "secondary";
      button.textContent = title;
      button.onclick = () => {
        nameInput.value = title;
        nameInput.focus({ preventScroll: true });
      };
      return button;
    }));
    titleSuggestions.hidden = false;
  } catch (error) {
    if (!controller.signal.aborted) notice(error.message, true);
  } finally {
    if (titleRequest === controller) {
      titleRequest = undefined;
      suggestTitleButton.disabled = false;
      suggestTitleButton.textContent = "Сгенерировать";
    }
  }
};

function notice(text, error = false) {
  const status = byId("edit-status");
  status.hidden = !text;
  status.textContent = text;
  status.classList.toggle("error", error);
}

async function request(data, suffix = "", fetchOptions = {}) {
  const options = data === undefined ? {} : {
    method: "POST",
    headers: { "X-Clip-Studio": "1", "Content-Type": "application/json" },
    body: JSON.stringify(data),
  };
  const response = await fetch(api + suffix, { ...options, ...fetchOptions });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `Ошибка сервера (${response.status})`);
  return result;
}

async function waitForTask() {
  while (true) {
    const state = await request();
    if (!state.stage) {
      if (state.error) throw new Error(state.error);
      return state;
    }
    await new Promise((resolve) => setTimeout(resolve, 650));
  }
}

function cues() {
  return [...rows.children].map(readCue);
}

function readCue(row) {
  const cue = {
    start: millis(row.querySelector(".cue-start")),
    end: millis(row.querySelector(".cue-end")),
    text: row.querySelector("textarea").value,
  };
  const ranges = cueWordRanges.get(row);
  if (ranges) cue.word_ranges = ranges;
  return cue;
}

function timingsFor(cue, count) {
  if (cue.word_ranges?.length === count) return cue.word_ranges;
  const timed = spokenWords.filter(([lo, hi]) => lo < cue.end && hi > cue.start);
  return Array.from({ length: count }, (_, index) => {
    const first = Math.ceil(index * timed.length / count);
    const after = Math.ceil((index + 1) * timed.length / count);
    if (first >= after) return null;
    return [Math.max(cue.start, timed[first][0]), Math.min(cue.end, timed[after - 1][1])];
  });
}

function selectCaptionWord(row, index, text, time) {
  lastCaptionRow = row;
  selectedCaptionWord = { row, index };
  addingCaptionText = false;
  byId("clip-word-label").textContent = "Слово с";
  byId("clip-word-delete").hidden = false;
  byId("clip-word-text").value = text;
  byId("clip-word-time").textContent = time == null ? "реплики" : `${seconds(time)} с`;
  wordEditor.hidden = false;
}

function deleteCaptionWord() {
  const selection = selectedCaptionWord;
  if (!selection?.row.isConnected) return;
  const cue = readCue(selection.row);
  const tokens = [...cue.text.matchAll(/\S+/g)];
  const token = tokens[selection.index];
  if (!token) return;
  const timing = timingsFor(cue, tokens.length).slice();
  timing.splice(selection.index, 1);
  const left = cue.text.slice(0, token.index);
  const right = cue.text.slice(token.index + token[0].length);
  const text = right.startsWith(" ") || right.startsWith("\t")
    ? left + right.replace(/^[ \t]+/, "")
    : left.replace(/[ \t]+$/, "") + right;
  if (text.trim()) {
    selection.row.querySelector("textarea").value = text.trim();
    if (cue.word_ranges || spokenWords.length) cueWordRanges.set(selection.row, timing);
  } else selection.row.remove();
  wordMenu.hidden = wordEditor.hidden = true;
  selectedCaptionWord = undefined;
  recordEdit();
  refreshTracks();
}

function followCaptionWord(word) {
  if (!wordPane.clientHeight) return;
  const activeTop = word.getBoundingClientRect().top;
  let previous = word.previousElementSibling;
  while (previous && (previous.tagName === "BR" || Math.abs(previous.getBoundingClientRect().top - activeTop) < 1)) {
    previous = previous.previousElementSibling;
  }
  previous ||= word.parentElement.previousElementSibling?.lastElementChild;
  previous ||= word.closest(".transcript-prose")?.previousElementSibling
    ?.querySelector(".caption-line:last-child .transcript-word:last-child");
  const top = (previous || word).getBoundingClientRect().top;
  const max = wordPane.scrollHeight - wordPane.clientHeight;
  const target = Math.max(0, Math.min(max,
    wordPane.scrollTop + top - wordPane.getBoundingClientRect().top - 4));
  if (Math.abs(wordPane.scrollTop - target) >= 1) {
    wordPane.scrollTop = target;
    wordPaneScrollTop = wordPane.scrollTop;
  }
}

function updatePosition(syncWords = false, frameTime = video.currentTime) {
  const time = Math.min(duration, Math.round(video.currentTime * 1000));
  updateTimelinePosition(time);
  syncCamera(Math.round(frameTime * 1000));
  byId("position").textContent = `${seconds(time)} с`;
  let active;
  let activeRow;
  for (const row of rows.children) {
    const cue = readCue(row);
    if (cue.start <= time && time < cue.end) {
      active = cue;
      activeRow = row;
      break;
    }
  }
  showCaption(active, time);
  highlightCueWord(activeRow, active, time);
  const playing = captionWordButtons.find(({ start, end }) => start <= time && time < end)?.button;
  const wordChanged = markedCaptionWord !== playing;
  if (wordChanged) {
    markedCaptionWord?.classList.remove("speaking");
    playing?.classList.add("speaking");
    markedCaptionWord = playing;
  }
  if (playing && followCaptionWords && (syncWords || (wordChanged && !video.paused))) followCaptionWord(playing);
}

function highlightCueWord(row, cue, time) {
  const tokens = !rows.hidden && cue ? [...cue.text.matchAll(/\S+/g)] : [];
  const index = tokens.length
    ? timingsFor(cue, tokens.length).findIndex(range => range && range[0] <= time && time < range[1])
    : -1;
  if (index < 0) {
    highlightedCue?.overlay.replaceChildren();
    highlightedCue = undefined;
    return;
  }
  if (highlightedCue?.row === row && highlightedCue.text === cue.text && highlightedCue.index === index) return;
  highlightedCue?.overlay.replaceChildren();
  const overlay = row.querySelector(".cue-word-highlight");
  const token = tokens[index];
  const mark = document.createElement("mark");
  mark.textContent = token[0];
  overlay.replaceChildren(cue.text.slice(0, token.index), mark, cue.text.slice(token.index + token[0].length));
  overlay.scrollTop = row.querySelector("textarea").scrollTop;
  highlightedCue = { row, text: cue.text, index, overlay };
}

function moveCaptionBoundary(source, target, index) {
  const forward = source.nextElementSibling === target;
  if (!forward && source.previousElementSibling !== target) return;

  const leftRow = forward ? source : target;
  const rightRow = forward ? target : source;
  const left = readCue(leftRow);
  const right = readCue(rightRow);
  const leftWords = [...left.text.matchAll(/\S+/g)];
  const rightWords = [...right.text.matchAll(/\S+/g)];
  if (!leftWords.length || !rightWords.length ||
      !(left.start < left.end && left.end <= right.start && right.start < right.end)) {
    notice("Проверьте время соседних реплик.", true);
    return;
  }

  const sourceCue = forward ? left : right;
  const sourceWords = forward ? leftWords : rightWords;
  const split = forward ? index : index + 1;
  const sourceTiming = timingsFor(sourceCue, sourceWords.length);
  const leftTiming = timingsFor(left, leftWords.length);
  const rightTiming = timingsFor(right, rightWords.length);
  const at = sourceWords[split]?.index ?? sourceCue.text.length;
  const before = sourceCue.text.slice(0, at).trim();
  const after = sourceCue.text.slice(at).trim();
  const leftText = forward ? before : `${left.text.trim()} ${before}`;
  const rightText = forward ? `${after} ${right.text.trim()}` : after;
  const newLeftTiming = forward ? sourceTiming.slice(0, split) : leftTiming.concat(sourceTiming.slice(0, split));
  const newRightTiming = forward ? sourceTiming.slice(split).concat(rightTiming) : sourceTiming.slice(split);
  const earliest = Math.max(left.start + 1, ...newLeftTiming.filter(Boolean).map(range => range[1]));
  const latest = Math.min(right.end - 1, ...newRightTiming.filter(Boolean).map(range => range[0]));
  if (leftText.length > 1000 || rightText.length > 1000 || (leftText && rightText && earliest > latest)) {
    notice("Не удалось перенести границу без пересечения таймкодов или превышения длины реплики.", true);
    return;
  }

  const estimated = Math.round(sourceCue.start + (sourceCue.end - sourceCue.start) * split / sourceWords.length);
  const boundary = Math.max(earliest, Math.min(latest,
    sourceTiming[split]?.[0] ?? sourceTiming[split - 1]?.[1] ?? estimated));
  for (const [row, text, timing, start, end] of [
    [leftRow, leftText, newLeftTiming, left.start, rightText ? boundary : right.end],
    [rightRow, rightText, newRightTiming, leftText ? boundary : left.start, right.end],
  ]) {
    if (!text) {
      row.remove();
      continue;
    }
    row.querySelector("textarea").value = text;
    row.querySelector(".cue-start").value = seconds(start);
    row.querySelector(".cue-end").value = seconds(end);
    cueWordRanges.set(row, timing);
  }
  selectedCaptionWord = undefined;
  wordEditor.hidden = wordMenu.hidden = true;
  recordEdit();
  notice("");
  refreshTracks();
}

function clearCaptionDrag() {
  captionDropTarget?.classList.remove("caption-drop-target");
  draggedCaption?.button.classList.remove("caption-dragging");
  captionDropTarget = draggedCaption = undefined;
}

function removedRanges() {
  let previous = 0;
  const gaps = [];
  for (const [lo, hi] of ranges) {
    if (lo > previous) gaps.push([previous, lo]);
    previous = hi;
  }
  if (previous < duration) gaps.push([previous, duration]);
  return gaps;
}

function createCutMarker(gap) {
  const [lo, hi] = gap;
  const marker = document.createElement("button");
  marker.type = "button";
  marker.className = "caption-cut-marker";
  marker.textContent = `Удалённый фрагмент · ${seconds(hi - lo)} с`;
  const text = removedCues.filter(cue => cue.start >= lo && cue.end <= hi).map(cue => cue.text).join(" ");
  if (text) marker.title = text;
  const open = (event) => {
    event.preventDefault();
    selectedCut = gap;
    wordMenu.hidden = true;
    removedMenu.hidden = false;
    const box = marker.getBoundingClientRect();
    const x = event.clientX || box.left;
    const y = event.clientY || box.bottom;
    removedMenu.style.left = `${Math.max(0, Math.min(x, innerWidth - removedMenu.offsetWidth - 8))}px`;
    removedMenu.style.top = `${Math.max(0, Math.min(y, innerHeight - removedMenu.offsetHeight - 8))}px`;
    byId("restore-cut").focus({ preventScroll: true });
  };
  marker.onclick = marker.oncontextmenu = open;
  return marker;
}

function showCueCutMarkers() {
  rows.querySelectorAll(".caption-cut-marker").forEach(marker => marker.remove());
  const cueRows = [...rows.children];
  for (const gap of removedRanges()) {
    const next = cueRows.find(row => readCue(row).start >= gap[1]);
    if (next) next.prepend(createCutMarker(gap));
    else cueRows.at(-1)?.append(createCutMarker(gap));
  }
}

byId("restore-cut").onclick = () => {
  removedMenu.hidden = true;
  const [lo, hi] = selectedCut || [];
  if (!removedRanges().some(([start, end]) => start === lo && end === hi)) return;
  const restored = removedCues.filter(cue => cue.start >= lo && cue.end <= hi);
  const current = [...rows.children];
  if (restored.some(cue => current.some(row => {
    const existing = readCue(row);
    return existing.start < cue.end && cue.start < existing.end;
  }))) {
    notice("Реплики пересекаются с удалённым фрагментом. Проверьте их таймкоды.", true);
    return;
  }
  ranges.push([lo, hi]);
  ranges.sort((a, b) => a[0] - b[0]);
  selected = ranges.findIndex(([start]) => start === lo);
  if (ranges.length > 30) {
    if (selected > 0) {
      const [previous] = ranges[selected - 1];
      ranges.splice(--selected, 2, [previous, hi]);
    } else {
      ranges.splice(0, 2, [lo, ranges[1][1]]);
    }
  }
  removedCues = removedCues.filter(cue => !restored.includes(cue));
  for (const cue of restored) {
    addCue(cue, false, current.find(row => readCue(row).start >= cue.end) || null);
  }
  recordEdit();
  notice("");
  refreshTracks();
};

function captionDropLine(event, block) {
  const target = event.target.closest(".transcript-word") ||
    [...block.querySelectorAll(".transcript-word")].find(word => {
      const bounds = word.getBoundingClientRect();
      return bounds.top <= event.clientY && event.clientY <= bounds.bottom;
    });
  if (!target) return null;
  const top = target.getBoundingClientRect().top;
  const difference = top - draggedCaption.button.getBoundingClientRect().top;
  if (Math.abs(difference) < 1) return null;
  let first = target;
  while (first.previousElementSibling?.matches(".transcript-word")
    && Math.abs(first.previousElementSibling.getBoundingClientRect().top - top) < 1) {
    first = first.previousElementSibling;
  }
  return { direction: Math.sign(difference), index: Number(first.dataset.wordIndex) };
}

function moveCaptionLine(row, index, target) {
  const cue = readCue(row);
  const tokens = [...cue.text.matchAll(/\S+/g)];
  if (!index || !tokens[index]) return;
  const split = tokens[index].index;
  const before = cue.text.slice(0, split);
  let text;
  if (target.direction > 0) {
    const destination = tokens[target.index].index;
    const moved = cue.text.slice(split, destination).trim().replace(/\s*\n\s*/g, " ");
    text = `${before.trimEnd()}\n${moved} ${cue.text.slice(destination)}`;
  } else {
    const previousBreak = before.lastIndexOf("\n");
    if (previousBreak < 0) return;
    const end = tokens[index + 1]?.index ?? cue.text.length;
    text = `${before.slice(0, previousBreak).trimEnd()} ${cue.text.slice(previousBreak + 1, end).trim()}`;
    if (end < cue.text.length) text += `\n${cue.text.slice(end)}`;
  }
  if (text === cue.text) return;
  row.querySelector("textarea").value = text;
  recordEdit();
  refreshTracks();
}

function editCaptionWordInline(button, row, index) {
  if (!button.isConnected) return;
  video.pause();
  wordMenu.hidden = wordEditor.hidden = true;
  const wrapper = document.createElement("span");
  wrapper.className = "inline-caption-edit";
  const field = document.createElement("input");
  field.type = "text";
  field.maxLength = 120;
  field.setAttribute("aria-label", "Изменить слово");
  field.value = button.querySelector("span").textContent;
  wrapper.append(button.querySelector("time").cloneNode(true), field);
  button.replaceWith(wrapper);
  field.focus({ preventScroll: true });
  field.select();
  function finish(save, focus) {
    if (!wrapper.isConnected) return;
    wrapper.replaceWith(button);
    const text = field.value.trim();
    if (save && text && text !== button.querySelector("span").textContent) {
      applyCaptionText(row, index, text, false);
    }
    if (focus && button.isConnected) button.focus({ preventScroll: true });
  }
  field.onkeydown = (event) => {
    if (event.key !== "Enter" && event.key !== "Escape") return;
    event.preventDefault();
    finish(event.key === "Enter", true);
  };
  field.onblur = () => finish(true, false);
}

function previewLineStarts(entries) {
  const width = captionPreview.clientWidth;
  if (!width) return entries.map(() => new Set());
  const computed = getComputedStyle(captionPreview);
  const mirror = document.createElement("div");
  Object.assign(mirror.style, {
    position: "fixed", left: "0", top: "0", width: `${width}px`, visibility: "hidden",
    pointerEvents: "none", whiteSpace: computed.whiteSpace, overflowWrap: computed.overflowWrap,
    fontFamily: computed.fontFamily, fontWeight: computed.fontWeight, fontSize: computed.fontSize,
    lineHeight: computed.lineHeight, letterSpacing: computed.letterSpacing, textAlign: computed.textAlign,
  });
  mirror.ariaHidden = "true";
  const paragraphs = entries.map(({ cue }) => {
    const paragraph = document.createElement("div");
    paragraph.textContent = cue.text;
    return paragraph;
  });
  mirror.append(...paragraphs);
  document.body.append(mirror);
  const range = document.createRange();
  try {
    return entries.map(({ tokens }, index) => {
      let priorTop;
      const starts = new Set();
      const text = paragraphs[index].firstChild;
      tokens.forEach((token, number) => {
        range.setStart(text, token.index);
        range.setEnd(text, token.index + token[0].length);
        const top = range.getClientRects()[0]?.top;
        if (number && top !== priorTop) starts.add(number);
        priorTop = top;
      });
      return starts;
    });
  } finally {
    mirror.remove();
  }
}

function clearCaptionWordPair() {
  captionWordPair?.forEach(({ button }) => button.classList.remove("merge-selected"));
  captionWordPair = undefined;
}

mergeCaptionWords.onclick = () => {
  const selection = selectedCaptionWord;
  if (!selection?.row.isConnected) return;
  const firstSelected = captionWordPair?.some(({ button }) => button === selection.button)
    ? captionWordPair[0] : selection;
  const { row, index } = firstSelected;
  const cue = readCue(row);
  const tokens = [...cue.text.matchAll(/\S+/g)];
  const first = tokens[index];
  const second = tokens[index + 1];
  if (!first || !second) return;
  const timings = timingsFor(cue, tokens.length).slice();
  const ranges = timings.slice(index, index + 2).filter(Boolean);
  timings.splice(index, 2, ranges.length
    ? [Math.min(...ranges.map(range => range[0])), Math.max(...ranges.map(range => range[1]))]
    : null);
  row.querySelector("textarea").value = cue.text.slice(0, first.index) + first[0] + second[0]
    + cue.text.slice(second.index + second[0].length);
  cueWordRanges.set(row, timings);
  wordMenu.hidden = wordEditor.hidden = true;
  selectedCaptionWord = undefined;
  recordEdit();
  refreshTracks();
};

function renderClipWords() {
  if (captionMode !== "words") return;
  clearCaptionWordPair();
  captionWordAnchor = undefined;
  captionWordButtons = [];
  const paragraphs = [];
  const gaps = removedRanges();
  let nextGap = 0;
  const entries = [...rows.children].map(row => {
    const cue = readCue(row);
    return { row, cue, tokens: [...cue.text.matchAll(/\S+/g)] };
  });
  const lineStarts = previewLineStarts(entries);
  for (const [cueIndex, { row, cue, tokens }] of entries.entries()) {
    while (nextGap < gaps.length && gaps[nextGap][1] <= cue.start) {
      paragraphs.push(createCutMarker(gaps[nextGap++]));
    }
    if (!tokens.length) continue;
    const timings = timingsFor(cue, tokens.length);
    const block = document.createElement("p");
    block.className = "transcript-prose";
    block.ondragover = (event) => {
      const source = draggedCaption?.row;
      if (!source || (source === row ? !captionDropLine(event, block)
        : source.nextElementSibling !== row && source.previousElementSibling !== row)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      captionDropTarget?.classList.remove("caption-drop-target");
      captionDropTarget = block;
      block.classList.add("caption-drop-target");
    };
    block.ondragleave = (event) => {
      if (!block.contains(event.relatedTarget)) block.classList.remove("caption-drop-target");
    };
    block.ondrop = (event) => {
      if (!draggedCaption) return;
      event.preventDefault();
      const { row: source, index } = draggedCaption;
      const target = source === row ? captionDropLine(event, block) : null;
      clearCaptionDrag();
      if (target) moveCaptionLine(row, index, target);
      else if (source !== row) moveCaptionBoundary(source, row, index);
    };
    let line;
    tokens.forEach((token, index) => {
      const [text] = token;
      const explicitBreak = index > 0 && cue.text.slice(tokens[index - 1].index + tokens[index - 1][0].length, token.index).includes("\n");
      if (!line || explicitBreak || lineStarts[cueIndex].has(index)) {
        line = document.createElement("span");
        line.className = "caption-line";
        block.append(line);
      }
      const [lo, hi] = timings[index] || [];
      const button = document.createElement("button");
      button.type = "button";
      button.className = "transcript-word";
      button.dataset.wordIndex = index;
      button.draggable = true;
      const time = document.createElement("time");
      time.textContent = lo === undefined ? "—" : seconds(lo);
      const label = document.createElement("span");
      label.textContent = text;
      button.append(time, label);
      button.ondragstart = (event) => {
        draggedCaption = { row, index, button };
        button.classList.add("caption-dragging");
        followCaptionWords = false;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", text);
      };
      button.ondragend = clearCaptionDrag;
      const word = { row, index, button };
      button.onclick = (event) => {
        if (event.detail > 1) return;
        clearCaptionWordPair();
        if (event.shiftKey && captionWordAnchor?.row === row
            && Math.abs(captionWordAnchor.index - index) === 1) {
          captionWordPair = [captionWordAnchor, word].sort((a, b) => a.index - b.index);
          captionWordPair.forEach(({ button }) => button.classList.add("merge-selected"));
          wordMenu.hidden = wordEditor.hidden = true;
          return;
        }
        captionWordAnchor = word;
        lastCaptionRow = row;
        jump(lo ?? cue.start, false, true);
      };
      button.ondblclick = () => {
        lastCaptionRow = row;
        editCaptionWordInline(button, row, index);
      };
      button.oncontextmenu = (event) => {
        event.preventDefault();
        selectCaptionWord(row, index, text, lo);
        selectedCaptionWord.button = button;
        wordEditor.hidden = true;
        const selectedPair = captionWordPair?.some(item => item.button === button);
        if (!selectedPair) clearCaptionWordPair();
        mergeCaptionWords.disabled = !selectedPair && index === tokens.length - 1;
        mergeCaptionWords.textContent = selectedPair ? "Объединить слова" : "Объединить со следующим словом";
        byId("clip-word-menu-block").disabled = index === 0;
        wordMenu.hidden = false;
        wordMenu.style.left = `${Math.max(0, Math.min(event.clientX, innerWidth - wordMenu.offsetWidth - 8))}px`;
        wordMenu.style.top = `${Math.max(0, Math.min(event.clientY, innerHeight - wordMenu.offsetHeight - 8))}px`;
        byId("clip-word-menu-edit").focus();
      };
      button.onkeydown = (event) => {
        if (event.key !== "Delete") return;
        event.preventDefault();
        selectCaptionWord(row, index, text, lo);
        deleteCaptionWord();
      };
      captionWordButtons.push({ start: lo, end: hi, button, cueStart: cue.start, cueEnd: cue.end });
      line.append(button);
    });
    paragraphs.push(block);
  }
  while (nextGap < gaps.length) paragraphs.push(createCutMarker(gaps[nextGap++]));
  wordPane.replaceChildren(...paragraphs);
  if (!paragraphs.length) wordPane.textContent = "Субтитров пока нет.";
  markExcludedCaptions();
  updatePosition();
}

function changeCaptionMode(mode) {
  captionMode = mode;
  const words = mode === "words";
  byId("view-words").setAttribute("aria-pressed", String(words));
  byId("view-cues").setAttribute("aria-pressed", String(!words));
  rows.hidden = byId("add").hidden = words;
  wordPane.hidden = !words;
  clearCaptionWordPair();
  wordEditor.hidden = true;
  wordMenu.hidden = true;
  if (words) {
    renderClipWords();
    return;
  }
  showCueCutMarkers();
  const time = Math.round(video.currentTime * 1000);
  const target = lastCaptionRow?.parentElement === rows ? lastCaptionRow : [...rows.children].find(row => {
    const cue = readCue(row);
    return cue.start <= time && time < cue.end;
  });
  if (target) {
    const box = target.getBoundingClientRect();
    rows.scrollTop += box.top - rows.getBoundingClientRect().top - (rows.clientHeight - box.height) / 2;
  }
  updatePosition();
}

wordsView.onclick = () => changeCaptionMode("words");
wordsView.oncontextmenu = event => {
  event.preventDefault();
  wordMenu.hidden = cameraMenu.hidden = removedMenu.hidden = true;
  captionLayoutMenu.hidden = false;
  const bounds = wordsView.getBoundingClientRect();
  captionLayoutMenu.style.left = `${Math.max(0, Math.min(event.clientX || bounds.left,
    innerWidth - captionLayoutMenu.offsetWidth - 8))}px`;
  captionLayoutMenu.style.top = `${Math.max(0, Math.min(event.clientY || bounds.bottom,
    innerHeight - captionLayoutMenu.offsetHeight - 8))}px`;
  captionLayoutMenu.querySelector("button").focus({ preventScroll: true });
};
captionLayoutMenu.onclick = event => {
  const button = event.target.closest("button[data-lines]");
  if (!button) return;
  captionLayoutMenu.hidden = true;
  applyCaptionLineLayout(Number(button.dataset.lines));
  wordsView.focus({ preventScroll: true });
};
byId("view-cues").onclick = () => changeCaptionMode("cues");
byId("clip-word-delete").onclick = deleteCaptionWord;
byId("clip-word-menu-delete").onclick = deleteCaptionWord;
byId("clip-word-menu-edit").onclick = () => {
  const { button, row, index } = selectedCaptionWord;
  editCaptionWordInline(button, row, index);
};
byId("clip-word-menu-line").onclick = () => {
  const { row, index } = selectedCaptionWord;
  const input = row.querySelector("textarea");
  const token = [...input.value.matchAll(/\S+/g)][index];
  wordMenu.hidden = wordEditor.hidden = true;
  if (!index || !token) return;
  const text = `${input.value.slice(0, token.index).trimEnd()}\n${input.value.slice(token.index)}`;
  if (text === input.value) return;
  input.value = text;
  recordEdit();
  refreshTracks();
};
byId("clip-word-menu-block").onclick = () => {
  const { row, index } = selectedCaptionWord;
  wordMenu.hidden = wordEditor.hidden = true;
  const cue = readCue(row);
  const words = [...cue.text.matchAll(/\S+/g)];
  if (index > 0 && index < words.length) {
    splitCaptionAtWords(row, cue, words, [0, index, words.length]);
  }
};
byId("clip-word-menu-text").onclick = () => {
  wordMenu.hidden = true;
  addingCaptionText = true;
  wordEditor.hidden = false;
  byId("clip-word-label").textContent = "Текст после слова с";
  byId("clip-word-delete").hidden = true;
  const field = byId("clip-word-text");
  field.value = "";
  field.focus();
};
document.addEventListener("pointerdown", (event) => {
  if (!wordMenu.contains(event.target)) wordMenu.hidden = true;
  if (!removedMenu.contains(event.target)) removedMenu.hidden = true;
  if (!cameraMenu.contains(event.target)) cameraMenu.hidden = true;
  if (!captionLayoutMenu.contains(event.target)) captionLayoutMenu.hidden = true;
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (!cameraMenu.hidden) (cameraMenuMarker || cameraTrack).focus();
    if (!captionLayoutMenu.hidden) wordsView.focus({ preventScroll: true });
    wordMenu.hidden = removedMenu.hidden = cameraMenu.hidden = captionLayoutMenu.hidden = true;
    clearCaptionWordPair();
    captionWordAnchor = undefined;
  }
});
wordEditor.onsubmit = (event) => {
  event.preventDefault();
  const text = byId("clip-word-text").value.trim();
  if (!text || !selectedCaptionWord?.row.isConnected) return;
  const { row, index } = selectedCaptionWord;
  applyCaptionText(row, index, text, addingCaptionText);
};

function applyCaptionText(row, index, text, insert) {
  const input = row.querySelector("textarea");
  const tokens = [...input.value.matchAll(/\S+/g)];
  const token = tokens[index];
  if (!token) return;
  const end = token.index + token[0].length;
  const next = insert
    ? `${input.value.slice(0, end)} ${text}${input.value.slice(end)}`
    : input.value.slice(0, token.index) + text + input.value.slice(end);
  if (next.length > input.maxLength) {
    notice("В реплике должно быть не более 1000 символов.", true);
    return;
  }
  if (insert) {
    const timing = timingsFor(readCue(row), tokens.length).slice();
    timing.splice(index + 1, 0, ...text.split(/\s+/).map(() => null));
    cueWordRanges.set(row, timing);
  } else if (/\s/.test(text)) cueWordRanges.delete(row);
  input.value = next;
  wordEditor.hidden = true;
  recordEdit();
  refreshTracks();
}

function showCaption(cue, time) {
  const text = cue?.text || "";
  if (yearReview) {
    const plain = text.trim();
    if (captionPreview.childElementCount || captionPreview.textContent !== plain) {
      captionPreview.textContent = plain;
    }
    return;
  }
  const tokens = text.split(/(\s+)/);
  const parts = tokens.map((token, index) => token.trim() ? index : -1).filter((index) => index >= 0);
  let active = -1;
  if (highlight.checked && cue && parts.length) {
    const index = timingsFor(cue, parts.length).findIndex((range) => range && range[0] <= time && time < range[1]);
    if (index >= 0) active = parts[index];
  }
  if (lastCaption?.text === text && lastCaption.active === active) return;
  lastCaption = { text, active };
  captionPreview.replaceChildren(...tokens.map((token, index) => {
    if (index !== active) return document.createTextNode(token);
    const mark = document.createElement("mark");
    mark.textContent = token;
    return mark;
  }));
}

function playbackRanges() {
  return ranges.map(([lo, hi]) => [Math.max(lo, millis(start)), Math.min(hi, millis(end))])
    .filter(([lo, hi]) => lo < hi);
}

function sourceTimeAt(position) {
  const segment = timelineSegments.find(({ hi }) => position < hi) || timelineSegments.at(-1);
  return segment ? Math.min(segment.sourceEnd, segment.sourceStart + Math.max(0, position - segment.lo)) : 0;
}

function updateTimelinePosition(sourceTime) {
  const segment = timelineSegments.find(({ sourceEnd }) => sourceTime < sourceEnd);
  const position = segment ? segment.lo + Math.max(0, sourceTime - segment.sourceStart) : timelineDuration;
  seek.value = position;
  const percent = `${timelineDuration ? position / timelineDuration * 100 : 0}%`;
  for (const track of [byId("video-track"), byId("caption-track"), cameraTrack, ruler]) {
    track.style.setProperty("--playhead", percent);
  }
}

function markExcludedCaptions(ranges = playbackRanges()) {
  const excluded = (start, end) => start < end && !ranges.some(([lo, hi]) => start < hi && end > lo);
  for (const { button, start, end, cueStart, cueEnd } of captionWordButtons) {
    button.classList.toggle("outside-edit", excluded(start ?? cueStart, end ?? cueEnd));
  }
  for (const row of rows.children) {
    const { start, end } = readCue(row);
    row.classList.toggle("outside-edit", excluded(start, end));
  }
}

function refreshTracks(updateWords = true) {
  timelineDuration = 0;
  const visible = ranges.flatMap(([lo, hi], index) => {
    const sourceStart = Math.max(lo, millis(start));
    const sourceEnd = Math.min(hi, millis(end));
    if (!(sourceStart < sourceEnd)) return [];
    return [{ sourceStart, sourceEnd, index, text: `Отрезок ${index + 1}` }];
  });
  const first = visible[0];
  const last = visible.at(-1);
  timelineSegments = first ? [
    { sourceStart: ranges[first.index][0], sourceEnd: first.sourceStart, context: true },
    ...visible,
    { sourceStart: last.sourceEnd, sourceEnd: ranges[last.index][1], context: true },
  ].filter(({ sourceStart, sourceEnd }) => sourceStart < sourceEnd).map(segment => {
    const lo = timelineDuration;
    timelineDuration += segment.sourceEnd - segment.sourceStart;
    return { ...segment, lo, hi: timelineDuration };
  }) : [];
  const clips = timelineSegments.filter(segment => !segment.context);
  seek.max = timelineDuration;
  drawRuler();
  drawCameraTrack();
  updateTimelinePosition(Math.round(video.currentTime * 1000));
  const draw = (track, entries, callback) => {
    track.replaceChildren();
    entries.forEach(({ lo, hi, text, index, sourceStart, sourceEnd, context }) => {
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return;
      const block = document.createElement("button");
      block.type = "button";
      if (context) block.classList.add("timeline-context");
      block.style.left = `${lo / timelineDuration * 100}%`;
      block.style.width = `${(hi - lo) / timelineDuration * 100}%`;
      const label = document.createElement("span");
      label.textContent = text;
      block.append(label);
      block.title = `${text} · ${seconds(lo)}–${seconds(hi)} с`;
      block.onclick = () => callback(index, sourceStart);
      if (track.id === "video-track") {
        block.setAttribute("aria-pressed", index === selected);
        if (storyboard) {
          const span = sourceEnd - sourceStart;
          block.classList.add("storyboard");
          block.style.backgroundImage = `linear-gradient(#101a281c, #101a2866), url("${storyboard}")`;
          block.style.backgroundSize = `100% 100%, ${duration / span * 100}% 100%`;
          block.style.backgroundPosition = `center, ${duration === span ? 0 : sourceStart / (duration - span) * 100}% center`;
        }
      }
      track.append(block);
    });
  };
  draw(byId("video-track"), clips,
    (index, time) => { selected = index; video.pause(); jump(time); refreshTracks(); });
  draw(byId("caption-track"), cues().flatMap((cue, index) => timelineSegments.flatMap(segment => {
    const sourceStart = Math.max(cue.start, segment.sourceStart);
    const sourceEnd = Math.min(cue.end, segment.sourceEnd);
    if (!(sourceStart < sourceEnd)) return [];
    return [{ lo: segment.lo + sourceStart - segment.sourceStart,
      hi: segment.lo + sourceEnd - segment.sourceStart, index, sourceStart, context: segment.context,
      text: cue.text || "Реплика" }];
  })),
    (index, time) => { video.pause(); jump(time); rows.children[index].querySelector("textarea").focus(); });
  if (clips.length) {
    const track = byId("video-track");
    for (const [edge, position] of [["start", clips[0].lo], ["end", clips.at(-1).hi]]) {
      const handle = document.createElement("span");
      handle.className = "trim-handle";
      handle.dataset.trimEdge = edge;
      handle.style.left = `${position / timelineDuration * 100}%`;
      handle.title = edge === "start" ? "Перетащить начало клипа" : "Перетащить конец клипа";
      track.append(handle);
    }
  }
  const length = visible.reduce((total, clip) => total + clip.sourceEnd - clip.sourceStart, 0);
  byId("cut-duration").textContent = `Монтаж ${seconds(length)} с`;
  byId("remove-range").disabled = ranges.length < 2;
  updateHistoryButtons();
  if (updateWords && captionMode === "words") renderClipWords();
  else {
    markExcludedCaptions();
    if (updateWords) showCueCutMarkers();
  }
}

for (const surface of [ruler, byId("video-track"), byId("caption-track"), cameraTrack]) {
  let drag;
  surface.addEventListener("pointerdown", (event) => {
    if (!duration || !event.isPrimary || event.button !== 0 || event.target.closest("button")) return;
    const edge = event.target.dataset.trimEdge;
    const bounds = surface.getBoundingClientRect();
    const control = edge === "start" ? start : end;
    const visible = playbackRanges();
    const point = edge === "start" ? visible[0]?.[0] : visible.at(-1)?.[1];
    const segment = edge && ranges.find(([lo, hi]) => edge === "start" ? lo <= point && point < hi : lo < point && point <= hi);
    if (edge && !segment) return;
    if (surface === cameraTrack) cameraTrack.focus({ preventScroll: true });
    drag = { pointer: event.pointerId, edge, bounds, control, segment, length: timelineDuration,
      initial: event.clientX, value: point };
    video.pause();
    surface.setPointerCapture(event.pointerId);
    event.preventDefault();
    if (!edge) jump(sourceTimeAt((event.clientX - bounds.left) / bounds.width * timelineDuration));
  });
  surface.addEventListener("pointermove", (event) => {
    if (event.pointerId !== drag?.pointer) return;
    const { edge, bounds, control, segment, initial, value } = drag;
    if (!edge) {
      jump(sourceTimeAt((event.clientX - bounds.left) / bounds.width * timelineDuration));
      return;
    }
    const [lo, hi] = segment;
    const minLength = Math.min(100, hi - lo);
    const min = edge === "start" ? lo : Math.max(lo, millis(start)) + minLength;
    const max = edge === "start" ? Math.min(hi, millis(end)) - minLength : hi;
    if (max < min) return;
    const time = Math.round(Math.max(min, Math.min(max, value + (event.clientX - initial) / bounds.width * drag.length)));
    control.value = seconds(time);
    jump(time);
    refreshTracks(false);
  });
  surface.addEventListener("lostpointercapture", () => {
    if (drag?.edge) recordEdit();
    drag = undefined;
  });
}

function drawRuler() {
  const count = Math.ceil(4 * timelineZoom);
  ruler.replaceChildren(...Array.from({ length: count + 1 }, (_, index) => {
    const tick = document.createElement("span");
    tick.textContent = `${(timelineDuration * index / (count * 1000)).toFixed(1)} с`;
    tick.style.left = `${index / count * 100}%`;
    return tick;
  }));
}

timeline.addEventListener("wheel", (event) => {
  if (!duration) return;
  const delta = (event.deltaY || event.deltaX) * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? timeline.clientWidth : 1);
  if (!event.ctrlKey && timeline.scrollWidth <= timeline.clientWidth) return;
  event.preventDefault();
  if (!event.ctrlKey) {
    timeline.scrollLeft += delta;
    return;
  }
  const bounds = ruler.getBoundingClientRect();
  const fraction = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
  const anchor = bounds.left + fraction * bounds.width;
  timelineZoom = Math.max(1, Math.min(12, timelineZoom * Math.exp(-delta / 500)));
  timeline.style.setProperty("--timeline-width", `${timelineZoom * 100}%`);
  const resized = ruler.getBoundingClientRect();
  timeline.scrollLeft += resized.left + fraction * resized.width - anchor;
  drawRuler();
}, { passive: false });

function loadStoryboard() {
  const frames = new Image();
  frames.onload = () => {
    storyboard = frames.src;
    refreshTracks(false);
  };
  frames.src = api + "/files/storyboard.jpg";
}

function cameraAt(time) {
  return cameraPoints.findLast(point => point[0] <= time) || baseCamera;
}

function updateCameraControls() {
  const enabled = !panX.disabled;
  const hasPoint = activeCamera && activeCamera !== baseCamera;
  removeCameraPoint.hidden = !enabled || !hasPoint;
  removeCameraPoint.textContent = hasPoint
    ? `Удалить смену кадра · ${seconds(activeCamera[0])} с` : "Удалить смену кадра";
  for (const marker of cameraTrack.children) {
    marker.setAttribute("aria-pressed", Boolean(hasPoint && marker.dataset.time === String(activeCamera[0])));
  }
}

function syncCamera(time) {
  const camera = cameraAt(time);
  if (camera === activeCamera) return;
  activeCamera = camera;
  [, panX.value, panY.value, zoom.value] = camera;
  refreshFraming();
}

function drawCameraTrack() {
  cameraMenu.hidden = true;
  cameraTrack.replaceChildren();
  if (panX.disabled) return;
  for (const [time] of cameraPoints) {
    const segment = timelineSegments.find(item => item.sourceStart <= time && time < item.sourceEnd);
    if (!segment) continue;
    const position = segment.lo + time - segment.sourceStart;
    const marker = document.createElement("button");
    marker.type = "button";
    marker.className = "camera-marker";
    marker.dataset.time = time;
    marker.style.left = `${position / timelineDuration * 100}%`;
    marker.textContent = "◆";
    marker.title = `Смена кадра · ${seconds(position)} с`;
    marker.setAttribute("aria-label", marker.title);
    marker.onclick = () => {
      marker.focus({ preventScroll: true });
      video.pause();
      jump(time);
    };
    cameraTrack.append(marker);
  }
  updateCameraControls();
}

function saveCameraPosition(time) {
  const position = [Number(panX.value), Number(panY.value), Number(zoom.value)];
  const current = cameraAt(time);
  if (position.every((value, index) => value === current[index + 1])) return;
  if (!time && current === baseCamera) {
    baseCamera = [time, ...position];
    syncCamera(time);
    recordEdit();
  } else {
    setCameraPoint(time, position);
  }
}

function setCameraPoint(time, position) {
  const exists = cameraPoints.some(point => point[0] === time);
  if (!exists && cameraPoints.length >= 60) {
    activeCamera = undefined;
    syncCamera(cameraTime());
    notice("Можно добавить до 60 смен кадра.", true);
    return;
  }
  cameraPoints = cameraPoints.filter(point => point[0] !== time).concat([[time, ...position]])
    .sort((a, b) => a[0] - b[0]);
  syncCamera(cameraTime());
  drawCameraTrack();
  recordEdit();
}

function cameraTime() {
  return Math.max(0, Math.min(duration - 1, Math.round(video.currentTime * 1000)));
}

function deleteCameraPoint(time) {
  if (!cameraPoints.some(point => point[0] === time)) return;
  video.pause();
  cameraPoints = cameraPoints.filter(point => point[0] !== time);
  syncCamera(cameraTime());
  drawCameraTrack();
  recordEdit();
}

function copyCameraPoint(time) {
  const point = cameraPoints.find(item => item[0] === time);
  if (!point) return;
  copiedCamera = point.slice(1);
  notice("Точка камеры скопирована.");
}

function pasteCameraPoint(time) {
  if (!copiedCamera) return;
  video.pause();
  setCameraPoint(time, copiedCamera);
  jump(time);
}

cameraTrack.oncontextmenu = event => {
  if (panX.disabled || !timelineDuration) return;
  event.preventDefault();
  cameraMenuMarker = event.target.closest(".camera-marker");
  const track = cameraTrack.getBoundingClientRect();
  const x = event.clientX;
  cameraMenuTime = cameraMenuMarker ? Number(cameraMenuMarker.dataset.time)
    : x ? Math.min(duration - 1, Math.round(sourceTimeAt(
      Math.min(timelineDuration - 1, Math.max(0, (x - track.left) / track.width * timelineDuration)))))
    : cameraTime();
  const exists = cameraPoints.some(point => point[0] === cameraMenuTime);
  createCameraPointButton.hidden = exists;
  copyCameraPointButton.hidden = deleteCameraPointButton.hidden = !exists;
  pasteCameraPointButton.disabled = !copiedCamera;
  wordMenu.hidden = removedMenu.hidden = true;
  cameraMenu.hidden = false;
  const rect = (cameraMenuMarker || cameraTrack).getBoundingClientRect();
  cameraMenu.style.left = `${Math.max(0, Math.min(x || rect.left, innerWidth - cameraMenu.offsetWidth - 8))}px`;
  cameraMenu.style.top = `${Math.max(0, Math.min(event.clientY || rect.bottom, innerHeight - cameraMenu.offsetHeight - 8))}px`;
  (exists ? copyCameraPointButton : createCameraPointButton).focus({ preventScroll: true });
};

function closeCameraMenu() {
  cameraMenu.hidden = true;
  (cameraMenuMarker?.isConnected ? cameraMenuMarker : cameraTrack).focus({ preventScroll: true });
}

createCameraPointButton.onclick = () => {
  video.pause();
  setCameraPoint(cameraMenuTime, cameraAt(cameraMenuTime).slice(1));
  jump(cameraMenuTime);
  closeCameraMenu();
};
copyCameraPointButton.onclick = () => {
  copyCameraPoint(cameraMenuTime);
  closeCameraMenu();
};
pasteCameraPointButton.onclick = () => {
  pasteCameraPoint(cameraMenuTime);
  closeCameraMenu();
};
deleteCameraPointButton.onclick = () => {
  deleteCameraPoint(cameraMenuTime);
  closeCameraMenu();
};
removeCameraPoint.onclick = () => {
  if (activeCamera !== baseCamera) deleteCameraPoint(activeCamera?.[0]);
};

cameraTrack.addEventListener("keydown", event => {
  const marker = event.target.closest(".camera-marker");
  const command = event.ctrlKey || event.metaKey;
  if (event.altKey || event.shiftKey) return;
  if (marker && !command && ["Delete", "Backspace"].includes(event.key)) {
    event.preventDefault();
    if (event.repeat) return;
    deleteCameraPoint(Number(marker.dataset.time));
    cameraTrack.focus({ preventScroll: true });
  } else if (command && event.code === "KeyC" && marker) {
    event.preventDefault();
    copyCameraPoint(Number(marker.dataset.time));
  } else if (command && event.code === "KeyV" && copiedCamera && !panX.disabled) {
    event.preventDefault();
    pasteCameraPoint(cameraTime());
    cameraTrack.focus({ preventScroll: true });
  }
});

function refreshProperties() {
  byId("caption-preview").dataset.style = highlight.checked && style.value === "yellow" ? "white" : style.value;
  captionPreview.style.setProperty("--word-color", highlightColor.value);
  highlightColor.disabled = yearReview || !highlight.checked;
  const timingStatus = byId("word-timing-status");
  timingStatus.hidden = yearReview || spokenWords.length > 0 || !highlight.checked;
  timingStatus.textContent = "Готовим таймкоды слов для подсветки.";
  video.volume = Number(volume.value) / 100;
  byId("volume-label").textContent = `${volume.value}%`;
  refreshFraming();
  updatePosition();
}

function refreshFraming() {
  const mode = yearReview ? "vertical" : aspect.value === "source" ? sourceAspect : aspect.value;
  frame.dataset.aspect = mode;
  const fill = !yearReview && mode !== "original" && framing.value === "fill";
  frame.dataset.framing = fill ? "fill" : "fit";
  frame.style.setProperty("--original-ratio", video.videoWidth / (video.videoHeight || 1) || 16 / 9);
  framing.disabled = yearReview || mode === "original";
  panX.disabled = panY.disabled = zoom.disabled = !fill;
  byId("zoom-label").textContent = `${zoom.value}%`;
  overflow = [0, 0];
  if (fill && video.videoWidth && frame.clientWidth && frame.clientHeight) {
    const scale = Math.max(frame.clientWidth / video.videoWidth, frame.clientHeight / video.videoHeight)
      * Number(zoom.value) / 100;
    const width = video.videoWidth * scale;
    const height = video.videoHeight * scale;
    overflow = [Math.max(0, width - frame.clientWidth), Math.max(0, height - frame.clientHeight)];
    Object.assign(video.style, { width: `${width}px`, height: `${height}px`,
      left: `${-overflow[0] * (100 - Number(panX.value)) / 200}px`,
      top: `${-overflow[1] * (100 - Number(panY.value)) / 200}px` });
  } else {
    video.removeAttribute("style");
  }
  updateCameraControls();
}

async function prepareWordTimings() {
  if (yearReview || recognizingWords || spokenWords.length || !highlight.checked || !cues().some((cue) => cue.text.trim())) return;
  recognizingWords = true;
  exportButton.disabled = true;
  notice("Распознаём слова в этом клипе…");
  try {
    await request(null, "/words");
    const state = await waitForTask();
    spokenWords = state.words || [];
    if (!spokenWords.length) throw new Error("В клипе не удалось распознать речь для подсветки.");
    refreshProperties();
    renderClipWords();
    notice("Подсветка готова. Экспортируйте клип, чтобы встроить её в MP4.");
  } catch (error) {
    notice(error.message, true);
  } finally {
    recognizingWords = false;
    exportButton.disabled = false;
  }
}

function split() {
  const time = Math.round(video.currentTime * 1000);
  const index = ranges.findIndex(([lo, hi]) => time - lo >= 100 && hi - time >= 100);
  if (index < 0 || ranges.length >= 30) {
    notice("Поставьте курсор внутри отрезка, оставив с обеих сторон хотя бы 0,1 с. Лимит — 30 отрезков.", true);
    return;
  }
  const [lo, hi] = ranges[index];
  ranges.splice(index, 1, [lo, time], [time, hi]);
  selected = index + 1;
  recordEdit();
  notice("");
  refreshTracks();
}

function captionFragment(cue, from, to) {
  const lo = Math.max(cue.start, from);
  const hi = Math.min(cue.end, to);
  if (lo >= hi) return null;
  if (lo === cue.start && hi === cue.end) return cue;
  const words = [...cue.text.matchAll(/\S+/g)];
  const timings = timingsFor(cue, words.length);
  const kept = [];
  const wordRanges = [];
  let previousIndex = -1;
  words.forEach((word, index) => {
    const timing = timings[index];
    const middle = timing ? (timing[0] + timing[1]) / 2
      : cue.start + (cue.end - cue.start) * (index + 0.5) / words.length;
    if (middle < lo || middle >= hi) return;
    if (kept.length) {
      const previous = words[previousIndex];
      kept.push(previousIndex === index - 1
        ? cue.text.slice(previous.index + previous[0].length, word.index)
        : " ");
    }
    kept.push(word[0]);
    wordRanges.push(timing ? [Math.max(lo, timing[0]), Math.min(hi, timing[1])] : null);
    previousIndex = index;
  });
  return kept.length ? { start: lo, end: hi, text: kept.join(""), word_ranges: wordRanges } : null;
}

function removeCaptionsInRange(removedStart, removedEnd) {
  const removed = [];
  for (const row of [...rows.children]) {
    const cue = readCue(row);
    if (cue.end <= removedStart || cue.start >= removedEnd) continue;
    const fragment = captionFragment(cue, removedStart, removedEnd);
    if (fragment?.text.trim()) removed.push(fragment);
    for (const [lo, hi] of [[cue.start, removedStart], [removedEnd, cue.end]]) {
      const remainder = captionFragment(cue, lo, hi);
      if (remainder) addCue(remainder, false, row);
    }
    row.remove();
  }
  return removed;
}

function removeRange() {
  if (ranges.length < 2) return;
  const [[lo, hi]] = ranges.splice(selected, 1);
  removedCues.push(...removeCaptionsInRange(lo, hi));
  removedCues.sort((a, b) => a.start - b.start);
  selected = Math.min(selected, ranges.length - 1);
  wordEditor.hidden = wordMenu.hidden = true;
  const time = Math.round(video.currentTime * 1000);
  if (lo <= time && time < hi) {
    video.pause();
    jump(ranges[selected][0] >= hi ? ranges[selected][0] : ranges[selected][1]);
  }
  recordEdit();
  notice("");
  refreshTracks();
}

function updateHistoryButtons() {
  byId("undo").disabled = !undoStack.length;
  byId("redo").disabled = !redoStack.length;
}

function recordEdit() {
  if (!lastEdit) return;
  const next = structuredClone(editSnapshot());
  if (JSON.stringify(next) === JSON.stringify(lastEdit)) return;
  undoStack.push(lastEdit);
  if (undoStack.length > 50) undoStack.shift();
  redoStack.length = 0;
  lastEdit = next;
  updateHistoryButtons();
  updateExportNotice();
  queueDraftSave();
}

function stepHistory(from, to) {
  const next = from.pop();
  if (!next) return;
  to.push(lastEdit);
  lastEdit = next;
  selectedCaptionWord = undefined;
  wordEditor.hidden = wordMenu.hidden = true;
  applyEdit(structuredClone(next));
  updateExportNotice();
  queueDraftSave();
  selected = Math.min(selected, ranges.length - 1);
  refreshProperties();
  updatePosition();
  refreshTracks();
}

function jump(time, audition = false, keepCaptionScroll = false) {
  if (!Number.isFinite(time)) return;
  auditioningCue = audition && !playbackRanges().some(([lo, hi]) => lo <= time && time < hi);
  keepCaptionScrollOnSeek = keepCaptionScroll;
  video.currentTime = Math.max(0, Math.min(duration, time)) / 1000;
}

function stepFrame(direction) {
  video.pause();
  if (!frameTimes.length || !video.readyState) return;
  const target = video.currentTime + .001;
  let lo = 0;
  let hi = frameTimes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (frameTimes[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  const index = Math.max(0, Math.min(frameTimes.length - 1, lo - 1 + direction));
  jump(frameTimes[index] * 1000 + .25);
}

function splitCue(row) {
  const cue = readCue(row);
  const time = Math.round(video.currentTime * 1000);
  const text = row.querySelector("textarea");
  const words = [...cue.text.matchAll(/\S+/g)];
  if (text.selectionStart !== text.selectionEnd) {
    splitSelectedCue(row, cue, words, text);
    return;
  }
  if (!Number.isFinite(cue.start) || !Number.isFinite(cue.end)
      || time - cue.start < 100 || cue.end - time < 100 || words.length < 2) {
    notice("Поставьте курсор видео внутри реплики из двух или более слов.", true);
    return;
  }
  const timed = spokenWords.filter(([lo, hi]) => lo < cue.end && hi > cue.start);
  const fraction = timed.length
    ? timed.filter(([lo, hi]) => (lo + hi) / 2 < time).length / timed.length
    : (time - cue.start) / (cue.end - cue.start);
  const index = words[Math.min(words.length - 1, Math.max(1, Math.round(words.length * fraction)))].index;
  row.querySelector(".cue-end").value = seconds(time);
  cueWordRanges.delete(row);
  text.value = cue.text.slice(0, index).trimEnd();
  addCue({ start: time, end: cue.end, text: cue.text.slice(index).trimStart() }, true, row.nextElementSibling);
  recordEdit();
  notice("");
  updatePosition();
  refreshTracks();
}

function splitSelectedCue(row, cue, words, text) {
  const first = words.findIndex((word) => word.index + word[0].length > text.selectionStart);
  const after = words.findIndex((word) => word.index >= text.selectionEnd);
  const last = after === -1 ? words.length : after;
  const cuts = [0, first, last, words.length].filter((index, i, all) => index >= 0 && index !== all[i - 1]);
  if (first < 0 || first >= last || cuts.length < 3) {
    notice("Выделите часть слов в реплике.", true);
    return;
  }
  splitCaptionAtWords(row, cue, words, cuts, first);
}

function captionSegments(cue, words, cuts) {
  const timing = timingsFor(cue, words.length);
  const boundaries = cuts.map(index => {
    if (index === 0) return cue.start;
    if (index === words.length) return cue.end;
    return timing[index]?.[0] ?? timing[index - 1]?.[1]
      ?? Math.round(cue.start + (cue.end - cue.start) * index / words.length);
  });
  if (boundaries.some((boundary, i) => !Number.isFinite(boundary) || (i > 0 && boundary <= boundaries[i - 1]))) {
    return null;
  }
  return cuts.slice(0, -1).map((index, i) => {
    const start = boundaries[i];
    const end = boundaries[i + 1];
    const stop = cuts[i + 1];
    const wordRanges = timing.slice(index, stop).map(range => {
      if (!range) return null;
      const lo = Math.max(start, range[0]);
      const hi = Math.min(end, range[1]);
      return lo < hi ? [lo, hi] : null;
    });
    return { start, end, text: cue.text.slice(words[index].index, words[stop]?.index).trim(),
      ...(wordRanges.some(Boolean) ? { word_ranges: wordRanges } : {}) };
  });
}

function splitCaptionAtWords(row, cue, words, cuts, focusIndex) {
  const segments = captionSegments(cue, words, cuts);
  if (!segments) {
    notice("Не удалось найти границы выделенных слов.", true);
    return;
  }
  const next = row.nextElementSibling;
  row.remove();
  segments.forEach((segment, index) => addCue(segment, cuts[index] === focusIndex, next));
  recordEdit();
  notice("");
  updatePosition();
  refreshTracks();
}

const captionPrepositions = new Set(
  "в во на к ко с со за по о об обо от ото до из изо у для над под при про без перед через между после около вокруг против ради".split(" ")
);
const captionConnectors = new Set("и а но или либо да что чтоб чтобы если когда как не ни".split(" "));
const captionUnits = /^(?:км|м|см|мм|га|л|мл|кг|г|мг|с|сек|мин|ч|руб|коп|тыс|млн|млрд|₽|%)(?:\.|[,!?:;])?$/iu;

function captionBreakCost(previous, next) {
  const clean = word => word.replace(/^[«“"'(]+|[»”"')]+$/g, "");
  const left = clean(previous);
  const right = clean(next);
  if (captionPrepositions.has(left.toLowerCase()) || /^(?:(?:\p{Lu}\.){1,2}|[-–—])$/u.test(left)
      || (/\d$/.test(left) && captionUnits.test(right))
      || /^[,.;:!?%)»]+$/u.test(next) || /^[«“"(]+$/u.test(previous)) return 350;
  if (captionConnectors.has(left.toLowerCase()) || /^(?:бы|же|ли)$/iu.test(right)) return 100;
  if (/[.!?…]$/u.test(left)) return -12;
  if (/[,;:]$/u.test(left) || /^[-–—]$/.test(right)) return -8;
  if (/^\p{Lu}\p{Ll}+$/u.test(left) && /^\p{Lu}\p{Ll}+$/u.test(right)) return 65;
  return 0;
}

function captionLineStarts(tokens, measure, width) {
  const words = tokens.map(token => token[0]);
  const count = words.length;
  const costs = new Array(count + 1).fill(Infinity);
  const next = new Array(count);
  costs[count] = 0;
  for (let first = count - 1; first >= 0; first--) {
    let line = "";
    for (let last = first + 1; last <= count; last++) {
      line += (last === first + 1 ? "" : " ") + words[last - 1];
      const used = measure(line) / width;
      if (used > 1 && last > first + 1) break;
      const shape = Math.max(0, 1 - used) ** 2 * 22;
      const boundary = last === count ? 0 : captionBreakCost(words[last - 1], words[last]);
      const cost = costs[last] + 45 + shape + boundary;
      if (cost < costs[first]) {
        costs[first] = cost;
        next[first] = last;
      }
    }
  }
  const starts = [0];
  for (let index = 0; index < count;) {
    index = next[index];
    starts.push(index);
  }
  return starts;
}

function captionSentenceGroups(cues, cutPoints) {
  const groups = [];
  let combined;
  function flush() {
    if (!combined) return;
    const tokens = [...combined.text.matchAll(/\S+/g)];
    const cuts = [0];
    for (let i = 1; i < tokens.length; i++) {
      const previous = tokens[i - 1][0].replace(/[»”"')\]]+$/u, "");
      if (/[.!?…]$/u.test(previous) && !/^(?:\p{L}\.){1,3}$/u.test(previous)) cuts.push(i);
    }
    cuts.push(tokens.length);
    groups.push(...(captionSegments(combined, tokens, cuts) || [combined]));
    combined = undefined;
  }
  for (const cue of cues) {
    const text = cue.text.trim().replace(/\s+/g, " ");
    if (!text) continue;
    const wordRanges = timingsFor(cue, text.split(" ").length);
    if (combined && (cue.start < combined.end || cue.start - combined.end > 700
        || cutPoints.some(point => combined.end <= point && point <= cue.start))) flush();
    if (!combined) {
      combined = { ...cue, text, word_ranges: [...wordRanges] };
    } else {
      combined.text += " " + text;
      combined.end = cue.end;
      combined.word_ranges.push(...wordRanges);
    }
  }
  flush();
  return groups;
}

function applyCaptionLineLayout(maxLines) {
  const width = captionPreview.clientWidth;
  if (!width) {
    notice("Дождитесь загрузки предпросмотра.", true);
    return;
  }
  const current = cues();
  const original = lastCaptionLayout?.result === JSON.stringify(current) ? lastCaptionLayout.original : current;
  const entries = captionSentenceGroups(original, playbackRanges().flat()).map(cue =>
    ({ cue, tokens: [...cue.text.matchAll(/\S+/g)] }));
  const font = getComputedStyle(captionPreview);
  const canvas = document.createElement("canvas").getContext("2d");
  canvas.font = `${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
  const measure = text => canvas.measureText(text).width;
  const layout = [];
  for (const { cue, tokens } of entries) {
    if (!tokens.length) continue;
    const starts = captionLineStarts(tokens, measure, width);
    const lineCount = starts.length - 1;
    const blockCount = Math.ceil(lineCount / maxLines);
    const blockStarts = Array.from({ length: blockCount + 1 }, (_, index) =>
      Math.floor(index * lineCount / blockCount));
    const cuts = blockStarts.map(index => starts[index]);
    const segments = captionSegments(cue, tokens, cuts);
    if (!segments) {
      notice("Не удалось разложить субтитры: проверьте таймкоды слов.", true);
      return;
    }
    segments.forEach((segment, i) => {
      const firstLine = blockStarts[i];
      const lineTexts = starts.slice(firstLine, blockStarts[i + 1]).map((start, line) =>
        cue.text.slice(tokens[start].index, tokens[starts[firstLine + line + 1]]?.index).trim());
      layout.push({ ...segment, text: lineTexts.join("\n") });
    });
  }
  if (layout.length > 500) {
    notice("Получилось больше 500 реплик. Выберите больше строк.", true);
    return;
  }
  rows.replaceChildren();
  for (const cue of layout) addCue(cue);
  lastCaptionLayout = { original, result: JSON.stringify(cues()) };
  changeCaptionMode("words");
  recordEdit();
  notice("");
  refreshTracks(false);
}

function mergeCue(row) {
  const next = row.nextElementSibling;
  if (!next) {
    notice("После этой реплики ничего нет.", true);
    return;
  }
  const first = readCue(row);
  const second = readCue(next);
  const text = [first.text.trim(), second.text.trim()].filter(Boolean).join(" ");
  if (!(first.start < first.end && first.end <= second.start && second.start < second.end) || text.length > 1000) {
    notice("Проверьте порядок и время соседних реплик. Общий текст должен быть не длиннее 1000 символов.", true);
    return;
  }
  row.querySelector(".cue-end").value = seconds(second.end);
  cueWordRanges.delete(row);
  row.querySelector("textarea").value = text;
  next.remove();
  recordEdit();
  notice("");
  updatePosition();
  refreshTracks();
}

function addCue(cue, focus = false, before = null) {
  const row = byId("cue-template").content.firstElementChild.cloneNode(true);
  const lo = row.querySelector(".cue-start");
  const hi = row.querySelector(".cue-end");
  const text = row.querySelector("textarea");
  const overlay = row.querySelector(".cue-word-highlight");
  text.addEventListener("scroll", () => { overlay.scrollTop = text.scrollTop; });
  lo.max = hi.max = seconds(duration);
  lo.value = seconds(cue.start);
  hi.value = seconds(cue.end);
  text.value = cue.text;
  if (cue.word_ranges) cueWordRanges.set(row, cue.word_ranges);
  row.querySelector(".jump").onclick = () => { video.pause(); jump(millis(lo), true); };
  row.querySelector(".remove").onclick = () => { row.remove(); recordEdit(); updatePosition(); refreshTracks(); };
  const splitButton = row.querySelector(".split-cue");
  const updateSplitLabel = () => {
    splitButton.textContent = text.selectionStart === text.selectionEnd
      ? "Разделить по курсору видео" : "Разделить по выделению";
  };
  text.addEventListener("select", updateSplitLabel);
  text.addEventListener("input", updateSplitLabel);
  text.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey
        || event.altKey || event.isComposing || text.selectionStart !== text.selectionEnd) return;
    const cursor = text.selectionStart;
    const nextBreak = text.value.indexOf("\n", cursor);
    if (nextBreak === -1 || !text.value.slice(cursor, nextBreak).trim()
        || !text.value.slice(nextBreak + 1).trim()) return;
    const left = text.value.slice(0, cursor).trimEnd();
    const tail = text.value.slice(cursor, nextBreak).trim();
    const nextLine = text.value.slice(nextBreak + 1).replace(/^[ \t]+/, "");
    if (!left || !nextLine || nextLine.startsWith("\n")) return;
    event.preventDefault();
    const next = `${left}\n${tail} ${nextLine}`;
    const originalWords = text.value.match(/\S+/g);
    if (JSON.stringify(originalWords) !== JSON.stringify(next.match(/\S+/g))) cueWordRanges.delete(row);
    text.value = next;
    text.setSelectionRange(left.length + 1, left.length + 1);
    updateSplitLabel();
    recordEdit();
    updatePosition();
    refreshTracks();
  });
  splitButton.onclick = () => splitCue(row);
  row.querySelector(".merge-cue").onclick = () => mergeCue(row);
  rows.insertBefore(row, before);
  if (focus) text.focus();
}

function hasCurrentExport() {
  if (latestExport?.caption_layout !== 1) return false;
  if (yearReview && (latestExport.preset_layout !== 7 || latestExport.preset_title !== clipTitle.textContent)) return false;
  const { window_coordinates, ...exported } = latestExport.edit;
  const edit = editSnapshot();
  if (edit.camera_points?.length && latestExport.camera_timing !== 2) return false;
  exported.preset ??= sourcePreset;
  edit.cues = sortedExportCues(edit.cues);
  edit.removed_cues = sortedExportCues(edit.removed_cues);
  const serialize = value => JSON.stringify(value, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
  return serialize(edit) === serialize(exported);
}

function updateExportNotice() {
  const current = hasCurrentExport();
  byId("older-export").hidden = current;
  const base = `${api}/files/${latestExport?.revision}/`;
  byId("mp4").href = current ? base + latestExport.video : "#";
  byId("srt").href = current ? base + "captions.srt" : "#";
}

function downloads(latest) {
  latestExport = latest;
  byId("exports").hidden = false;
  updateExportNotice();
  const base = `${api}/files/${latest?.revision || "original"}/`;
  byId("download-cover").href = base + "cover.jpg";
}

function sortedExportCues(cues) {
  return cues.map(cue => ({ ...cue, text: cue.text.split(/\r?\n/)
    .map(line => line.trim()).filter(Boolean).join("\n") }))
    .filter(cue => cue.text).sort((a, b) => a.start - b.start);
}

function captionLinesForExport(edit) {
  if (!captionPreview.clientWidth) return undefined;
  const entries = edit.cues.map(cue => ({ cue, tokens: [...cue.text.matchAll(/\S+/g)] }));
  return previewLineStarts(entries).map(starts => [...starts]);
}

function followEdit(frameTime) {
  if (!auditioningCue && !video.paused && !video.seeking) {
    const time = Math.round(video.currentTime * 1000);
    const playable = playbackRanges();
    if (!playable.some(([lo, hi]) => lo <= time && time < hi)) {
      const next = playable.find(([lo]) => lo > time);
      if (next) jump(next[0]);
      else {
        video.pause();
        if (playable.length) jump(playable.at(-1)[1]);
      }
    }
  }
  updatePosition(false, frameTime);
}

video.addEventListener("timeupdate", () => {
  if (video.paused || !video.requestVideoFrameCallback) followEdit();
});
wordPane.addEventListener("scroll", () => {
  if (wordPane.scrollTop !== wordPaneScrollTop) {
    followCaptionWords = false;
    wordPaneScrollTop = wordPane.scrollTop;
  }
});
for (const event of ["wheel", "touchmove"]) {
  wordPane.addEventListener(event, () => { followCaptionWords = false; }, { passive: true });
}
video.addEventListener("seeked", () => {
  const keepPosition = keepCaptionScrollOnSeek;
  keepCaptionScrollOnSeek = false;
  if (keepPosition) {
    updatePosition();
    return;
  }
  followCaptionWords = true;
  updatePosition(true);
});
function followFrame(_, metadata) {
  if (video.paused) return;
  followEdit(metadata.mediaTime);
  if (!video.paused) frameRequest = video.requestVideoFrameCallback(followFrame);
}
video.addEventListener("play", () => {
  followCaptionWords = true;
  const playable = playbackRanges();
  const time = video.currentTime * 1000;
  if (!auditioningCue && playable.length && !playable.some(([lo, hi]) => lo <= time && time < hi)) {
    jump((playable.find(([lo]) => lo > time) || playable[0])[0]);
  }
  if (video.requestVideoFrameCallback) frameRequest = video.requestVideoFrameCallback(followFrame);
  updatePosition(true);
  byId("play").textContent = "Пауза";
});
video.addEventListener("pause", () => {
  if (frameRequest !== undefined) video.cancelVideoFrameCallback(frameRequest);
  byId("play").textContent = "Воспроизвести";
});
byId("play").onclick = async () => {
  if (!video.paused) {
    video.pause();
    return;
  }
  try {
    await video.play();
  } catch (error) {
    if (error.name !== "AbortError") notice("Не удалось воспроизвести видео.", true);
  }
};
seek.addEventListener("input", () => jump(sourceTimeAt(Number(seek.value))));
rows.addEventListener("input", (event) => {
  cueWordRanges.delete(event.target.closest(".cue"));
  if (event.target.matches("textarea")) queueDraftSave();
  updatePosition();
  refreshTracks();
});
rows.addEventListener("change", recordEdit);
[start, end].forEach((control) => control.addEventListener("input", refreshTracks));
[start, end].forEach((control) => control.addEventListener("change", recordEdit));
for (const control of [aspect, framing, volume, style, highlight, highlightColor]) {
  control.addEventListener("input", refreshProperties);
  control.addEventListener("change", recordEdit);
}
for (const control of [panX, panY, zoom]) {
  control.addEventListener("input", () => { video.pause(); refreshFraming(); });
  control.addEventListener("change", () => saveCameraPosition(cameraTime()));
}
for (const control of [aspect, framing]) control.addEventListener("change", drawCameraTrack);
highlight.addEventListener("change", prepareWordTimings);
style.addEventListener("change", renderClipWords);
let lastCaptionWidth = 0;
const captionResize = new ResizeObserver(() => {
  const width = captionPreview.clientWidth;
  if (!duration || !width || width === lastCaptionWidth || wordPane.querySelector(".inline-caption-edit")) return;
  lastCaptionWidth = width;
  renderClipWords();
});
captionResize.observe(frame);
document.fonts.addEventListener("loadingdone", () => {
  if (duration && !wordPane.querySelector(".inline-caption-edit")) renderClipWords();
});
window.addEventListener("resize", () => { if (duration) refreshProperties(); });
let drag;
frame.onpointerdown = (event) => {
  if (frame.dataset.framing !== "fill" || event.button !== 0) return;
  video.pause();
  frame.setPointerCapture(event.pointerId);
  drag = { time: cameraTime(), x: event.clientX, y: event.clientY, panX: Number(panX.value), panY: Number(panY.value) };
};
frame.onpointermove = (event) => {
  if (!drag) return;
  const clamp = (value) => Math.round(Math.max(-100, Math.min(100, value)));
  if (overflow[0] > 1) panX.value = clamp(drag.panX + (event.clientX - drag.x) / overflow[0] * 200);
  if (overflow[1] > 1) panY.value = clamp(drag.panY + (event.clientY - drag.y) / overflow[1] * 200);
  refreshFraming();
};
frame.onlostpointercapture = () => {
  if (!drag) return;
  const { time } = drag;
  drag = undefined;
  saveCameraPosition(time);
};
byId("mark-start").onclick = () => { start.value = seconds(Math.round(video.currentTime * 1000)); recordEdit(); refreshTracks(); };
byId("mark-end").onclick = () => { end.value = seconds(Math.round(video.currentTime * 1000)); recordEdit(); refreshTracks(); };
byId("split").onclick = split;
byId("remove-range").onclick = removeRange;
const undo = () => stepHistory(undoStack, redoStack);
const redo = () => stepHistory(redoStack, undoStack);
byId("undo").onclick = undo;
byId("redo").onclick = redo;
document.addEventListener("keydown", (event) => {
  if (!duration || event.defaultPrevented || event.altKey || byId("cover-dialog").open) return;
  const command = event.ctrlKey || event.metaKey;
  if (command && (event.code === "KeyZ" || event.code === "KeyY")) {
    if (event.target.closest("textarea, input:not([type=range]):not([type=checkbox]):not([type=color]), [contenteditable]")) return;
    event.preventDefault();
    if (event.code === "KeyY" || event.shiftKey) redo();
    else undo();
    return;
  }
  if (!command && event.code === "Space" && event.target.closest("#cues .jump, #clip-words .transcript-word")) {
    event.preventDefault();
    if (!event.repeat) byId("play").click();
    return;
  }
  if (!command && !event.shiftKey && (event.code === "ArrowLeft" || event.code === "ArrowRight")
      && !event.target.closest("input, textarea, select, [contenteditable]")) {
    event.preventDefault();
    stepFrame(event.code === "ArrowLeft" ? -1 : 1);
    return;
  }
  if (command || event.target.closest("input, textarea, select, button, a, [contenteditable]")) return;
  if (event.key.toLowerCase() === "s") {
    split();
  } else if (event.key === "Delete" && !event.repeat && event.target !== cameraTrack) {
    removeRange();
  } else if (event.code === "Space") {
    event.preventDefault();
    if (!event.repeat) byId("play").click();
  }
});
byId("add").onclick = () => {
  const time = Math.min(duration - 1, Math.round(video.currentTime * 1000));
  addCue({ start: time, end: Math.min(time + 1500, duration), text: "" }, true);
  recordEdit();
  refreshTracks();
};
byId("replace-all").onclick = () => {
  const find = byId("find-text").value;
  if (!find) return;
  let count = 0;
  for (const field of rows.querySelectorAll("textarea")) {
    const parts = field.value.split(find);
    count += parts.length - 1;
    if (parts.length > 1) {
      field.value = parts.join(byId("replace-text").value);
      cueWordRanges.delete(field.closest(".cue"));
    }
  }
  notice(count ? `Заменено совпадений: ${count}` : "Совпадений нет.");
  recordEdit();
  updatePosition();
  refreshTracks();
};

byId("clean-caption-punctuation").onclick = () => {
  for (const row of [...rows.children]) {
    const cue = readCue(row);
    const tokens = [...cue.text.matchAll(/\S+/g)];
    const timings = timingsFor(cue, tokens.length);
    const kept = [];
    let index = 0;
    const cleaned = cue.text.replace(/\S+/g, (word, offset) => {
      let text = word.replace(/(?<!\d),|,(?!\d)/g, "");
      const following = cue.text.slice(offset + word.length).trimStart();
      if (!following || /^[«“"'(\[]*[\p{Lu}\p{N}]/u.test(following)) {
        text = text.replace(/(?<!\.)\.(?=[»”"'’)\]]*$)/u, "");
      }
      if (text) kept.push(timings[index]);
      index += 1;
      return text;
    });
    if (cleaned === cue.text) continue;
    if (!cleaned.trim()) {
      row.remove();
      continue;
    }
    row.querySelector("textarea").value = cleaned.replace(/[^\S\n]+/g, " ").replace(/^ | $/gm, "").trim();
    if (kept.length !== tokens.length && (cue.word_ranges || spokenWords.length)) {
      cueWordRanges.set(row, kept);
    }
  }
  wordMenu.hidden = wordEditor.hidden = true;
  selectedCaptionWord = undefined;
  recordEdit();
  refreshTracks();
  updatePosition();
};

function normalizeCaptionHyphens() {
  const particles = /^([«“"(']*(?:кто|что|кого|чего|кому|чему|кем|чем|ком|где|куда|откуда|когда|как|зачем|почему|сколько|как(?:ой|ая|ое|ие|ого|ому|им|ую|ом|их|ими)|чей|чья|чьё|чьи|чьего))\s*[-‐‑]\s*(то|либо|нибудь)([^\p{L}\p{N}_\s-]*)$/iu;
  const taki = /^([«“"(']*(?:вс[её]|так|опять))\s*[-‐‑]\s*(таки)([^\p{L}\p{N}_\s-]*)$/iu;
  for (const row of rows.children) {
    const cue = readCue(row);
    const tokens = [...cue.text.matchAll(/\S+/g)];
    const timings = timingsFor(cue, tokens.length);
    let text = "";
    let cursor = 0;
    const kept = [];
    for (let index = 0; index < tokens.length;) {
      const first = tokens[index];
      text += cue.text.slice(cursor, first.index);
      let count = Math.min(3, tokens.length - index);
      for (; count > 0; count--) {
        const last = tokens[index + count - 1];
        const ranges = timings.slice(index, index + count).filter(Boolean);
        if (ranges.some((range, i) => i > 0 && range[0] - ranges[i - 1][1] > 450)) continue;
        const stop = last.index + last[0].length;
        const fragment = cue.text.slice(first.index, stop);
        const match = fragment.match(particles) || fragment.match(taki);
        if (match || count === 1) {
          text += match ? `${match[1]}-${match[2]}${match[3]}` : fragment;
          kept.push(ranges.length ? [Math.min(...ranges.map(range => range[0])),
            Math.max(...ranges.map(range => range[1]))] : null);
          cursor = stop;
          index += count;
          break;
        }
      }
    }
    text += cue.text.slice(cursor);
    if (text === cue.text) continue;
    row.querySelector("textarea").value = text;
    if (cue.word_ranges || spokenWords.length) cueWordRanges.set(row, kept);
  }
}

function editSnapshot() {
  return { start: millis(start), end: millis(end), cues: cues(), removed_cues: removedCues, ranges,
    preset: clipPreset.value, aspect: aspect.value, framing: framing.value, style: style.value, volume: Number(volume.value),
    pan_x: baseCamera[1], pan_y: baseCamera[2], zoom: baseCamera[3],
    ...(cameraPoints.length ? { camera_points: cameraPoints } : {}),
    highlight: highlight.checked, highlight_color: highlightColor.value };
}

function applyPreset(preset) {
  clipPreset.value = preset;
  yearReview = preset === "year-review" || preset === "year-review-2026";
  frame.dataset.preset = preset;
  presetArtwork.hidden = !yearReview;
  aspect.disabled = style.disabled = highlight.disabled = yearReview;
  const singleLine = byId("clip-name-input");
  const multiLine = byId("clip-name-lines");
  singleLine.hidden = singleLine.disabled = yearReview;
  multiLine.hidden = multiLine.disabled = !yearReview;
  multiLine.required = yearReview;
  nameInput = yearReview ? multiLine : singleLine;
  lastCaption = undefined;
  refreshPresetArtwork();
}

clipPreset.onchange = () => {
  applyPreset(clipPreset.value);
  refreshProperties();
  refreshTracks();
  recordEdit();
  prepareWordTimings();
};

function applyEdit(edit) {
  applyPreset(edit.preset ?? sourcePreset);
  ranges = edit.ranges || [[0, duration]];
  aspect.value = Array.from(aspect.options).some((option) => option.value === edit.aspect)
    ? edit.aspect : "source";
  framing.value = edit.framing || "fit";
  style.value = edit.style || "white";
  volume.value = edit.volume ?? 100;
  baseCamera = [0, edit.pan_x ?? 0, edit.pan_y ?? 0, edit.zoom ?? 100];
  cameraPoints = edit.camera_points || [];
  activeCamera = undefined;
  syncCamera(Math.round(video.currentTime * 1000));
  highlight.checked = edit.highlight ?? true;
  highlightColor.value = edit.highlight_color || "#ffe700";
  start.value = seconds(edit.start);
  end.value = seconds(edit.end);
  rows.replaceChildren();
  edit.cues.forEach((cue) => addCue(cue));
  removedCues = edit.removed_cues || [];
  for (const [lo, hi] of removedRanges()) {
    const removed = removeCaptionsInRange(lo, hi);
    if (edit.removed_cues) continue;
    const original = originalCues.map(cue => captionFragment(cue, lo, hi)).filter(Boolean);
    removedCues.push(...removed, ...original.filter(cue =>
      !removed.some(saved => saved.start < cue.end && cue.start < saved.end)));
  }
  removedCues.sort((a, b) => a.start - b.start);
}

const saveButton = byId("save-draft");
let draftTimer;
let draftDirty = false;
let draftSave;
let draftError;

function warnUnsavedDraft(event) {
  event.preventDefault();
  event.returnValue = "";
}

function queueDraftSave() {
  draftDirty = true;
  window.addEventListener("beforeunload", warnUnsavedDraft);
  saveButton.textContent = "Сохраняем…";
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraft, 350);
}

function saveDraft() {
  clearTimeout(draftTimer);
  if (draftSave || exporting || !draftDirty) return;
  draftDirty = false;
  saveButton.textContent = "Сохраняем…";
  saveButton.removeAttribute("title");
  let failed = false;
  draftSave = request(editSnapshot(), "/draft")
    .then(() => {
      if (draftDirty) return;
      window.removeEventListener("beforeunload", warnUnsavedDraft);
      saveButton.textContent = "Черновик сохранён";
      if (draftError && byId("edit-status").textContent === draftError) notice("");
      draftError = undefined;
    })
    .catch(error => {
      if (draftDirty) return;
      failed = true;
      draftDirty = true;
      draftError = error.message;
      saveButton.textContent = "Повторить сохранение";
      saveButton.title = error.message;
      notice(error.message, true);
    })
    .finally(() => {
      draftSave = undefined;
      if (draftDirty && !failed) saveDraft();
    });
}

saveButton.onclick = () => {
  if (!draftDirty && !draftSave) queueDraftSave();
  saveDraft();
};

document.addEventListener("visibilitychange", () => {
  if (document.hidden) saveDraft();
});

async function downloadCurrentExport(kind) {
  if (exporting) return;
  exporting = true;
  exportButton.disabled = true;
  exportButton.textContent = "Экспортируем…";
  notice("Экспортируем клип…");
  try {
    await draftSave;
    if (!hasCurrentExport()) {
      await document.fonts.ready;
      const edit = editSnapshot();
      edit.cues = sortedExportCues(edit.cues);
      await request({ ...edit, caption_lines: captionLinesForExport(edit) });
      const state = await waitForTask();
      if (!state.latest) throw new Error("Экспорт не создал файл.");
      downloads(state.latest);
    }
    const name = kind === "zip" ? "clip.zip" : kind === "srt" ? "captions.srt" : latestExport.video;
    const link = document.createElement("a");
    link.href = `${api}/files/${latestExport.revision}/${name}`;
    link.download = "";
    link.click();
    notice("");
  } catch (error) {
    notice(error.message, true);
  } finally {
    exporting = false;
    exportButton.disabled = false;
    exportButton.textContent = exportButtonLabel;
    if (draftDirty) saveDraft();
  }
}

exportButton.onclick = () => downloadCurrentExport("zip");
for (const kind of ["mp4", "srt"]) {
  byId(kind).onclick = event => {
    if (hasCurrentExport()) return;
    event.preventDefault();
    downloadCurrentExport(kind);
  };
}

async function openEditor() {
  try {
    let state = await request();
    if (!state.preview && state.stage) state = await waitForTask();
    if (!state.preview) {
      notice("Готовим чистый предпросмотр…");
      await request(null);
      state = await waitForTask();
    }
    const edit = state.draft || state.latest?.edit || state.original;
    duration = state.duration;
    sourceAspect = state.source_aspect;
    sourcePreset = state.preset || "standard";
    spokenWords = state.words || [];
    originalCues = state.original.cues;
    clipTitle.textContent = state.title;
    clipTitle.disabled = false;
    start.max = end.max = seconds(duration);
    applyEdit(edit);
    normalizeCaptionHyphens();
    lastEdit = structuredClone(editSnapshot());
    if (state.draft) saveButton.textContent = "Черновик сохранён";
    video.src = api + "/files/preview.mp4";
    request(undefined, "/files/frames.json").then(({ times }) => { frameTimes = times; })
      .catch((error) => console.warn("Frame timecodes unavailable", error));
    loadStoryboard();
    video.addEventListener("loadedmetadata", () => { refreshProperties(); jump(edit.start); }, { once: true });
    downloads(state.latest);
    notice("");
    byId("workspace").hidden = false;
    byId("editor-actions").hidden = false;
    refreshProperties();
    document.dispatchEvent(new Event("clip-editor-ready"));
    updatePosition();
    refreshTracks();
    if (state.stage === "export") {
      exportButton.disabled = true;
      exportButton.textContent = "Экспортируем…";
      notice("Экспортируем клип…");
      try {
        const finished = await waitForTask();
        downloads(finished.latest);
        notice("Экспорт готов.");
      } finally {
        exportButton.disabled = false;
        exportButton.textContent = exportButtonLabel;
      }
    }
    prepareWordTimings();
  } catch (error) {
    notice(error.message, true);
  }
}

openEditor();
