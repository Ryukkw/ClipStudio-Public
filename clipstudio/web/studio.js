const byId = (id) => document.getElementById(id);
const form = byId("settings");
const input = byId("video");
const videoUrl = byId("video-url");
const assemblyUrlKey = "clipstudio.assembly.videoUrl";
const liveMode = new URLSearchParams(location.search).get("mode") === "live";
const projectId = new URLSearchParams(location.search).get("project") || location.hash.slice(1);
const projectMode = !liveMode && /^[a-f0-9-]{36}$/.test(projectId);
const intakeProject = projectMode && document.documentElement.classList.contains("intake-project");
const transcriptPageSize = 70;
videoUrl.value = sessionStorage.getItem(assemblyUrlKey) || "";
const preview = byId("preview");
const drop = byId("drop");
const provider = byId("provider");
const key = form.elements.key;
const submit = byId("submit");
let config = {};
let previewUrl;
let displayed = 0;
let activeJob;
let transcriptOffset = 0;
let transcriptRequest;
let sourceShown;
let watcher = 0;
let broadcastState;
let broadcastVideoRevision = 0;
let broadcastTranscriptRevision;
const manualForm = byId("manual-clip");
const transcriptText = byId("transcript-parts");
const selectionTools = byId("transcript-selection");
const selectionButton = byId("transcript-create-clip");
const wordForm = byId("transcript-word-editor");
const wordInput = byId("transcript-word-text");
const wordStatus = byId("transcript-word-status");
const transcriptMenu = byId("transcript-word-menu");
const menuStart = byId("transcript-menu-start");
const menuEnd = byId("transcript-menu-end");
let selectedWord;
let menuWord;
let shownWords = [];
let shownTokens = [];
let searchMatches = [];
let searchIndex = -1;
let playingWord;
let transcriptFrame;
let clipSelection;
let followTranscript = true;
byId(liveMode ? "mode-live" : "mode-video").setAttribute("aria-current", "page");
if (liveMode) {
  document.querySelector(".assembly").classList.add("assembly-live");
  drop.hidden = form.hidden = byId("source-monitor").hidden = true;
  byId("live-form").hidden = byId("live-workspace").hidden = false;
  videoUrl.setAttribute("form", "live-form");
  videoUrl.name = "url";
  byId("source-link-label").textContent = "Ссылка на эфир";
  byId("link-sources").textContent = "Публичный эфир VK Видео, YouTube, Rutube, Twitch, Kick или прямая ссылка HLS (.m3u8).";
}
if (projectMode) {
  document.querySelector(".assembly").classList.add("project-page");
  byId("import-heading").hidden = byId("import-layout").hidden = true;
  byId("project-heading").hidden = false;
  byId("assembly-nav").classList.remove("active");
  byId("queue-nav").classList.add("active");
  byId("source-monitor-title").textContent = "Исходное видео";
  byId("preview-empty").textContent = "Исходное видео появится после загрузки.";
  const project = byId("project-layout");
  project.hidden = byId("results").hidden = false;
  const transcript = byId("transcript-workspace");
  transcript.querySelector("h2").textContent = byId("transcript-subtitle").textContent;
  byId("transcript-subtitle").hidden = true;
  const source = byId("source-monitor");
  if (intakeProject) {
    document.querySelector(".top").hidden = true;
    document.querySelector(".intake-header").hidden = false;
    const back = byId("project-heading").querySelector("a");
    back.href = "/#tasks";
    back.textContent = "Все задачи";
    enableTitleRename(byId("project-title"), `/api/jobs/${projectId}/title`, "Название проекта", 300);
    byId("topics-title").textContent = "Идеи для клипов";
    preview.poster = `/api/tasks/${projectId}/preview`;
    const left = document.createElement("div");
    left.className = "project-left";
    source.append(manualForm);
    left.append(source, transcript);
    project.append(left, byId("results"));
    const transcriptHeading = document.createElement("div");
    transcriptHeading.className = "transcript-heading";
    const transcriptTools = document.createElement("div");
    transcriptTools.className = "transcript-heading-tools";
    const search = byId("transcript-query");
    search.hidden = true;
    transcriptTools.append(search, byId("transcript-find-controls"), byId("transcript-follow"));
    transcriptHeading.append(transcript.querySelector("h2"), transcriptTools);
    transcript.prepend(transcriptHeading);
    byId("transcript-hint").hidden = true;
    byId("transcript-prev").closest(".page-controls").hidden = true;
  } else {
    project.append(transcript, source, byId("results"));
    source.append(manualForm);
  }
  byId("project-topics").hidden = manualForm.hidden = true;
  byId("results").append(byId("project-topics"));
}

function notice(message, error = false) {
  const status = byId("status");
  status.hidden = false;
  status.textContent = message;
  status.classList.toggle("error", error);
}

function providerChanged() {
  const local = provider.value === "ollama";
  const needsKey = !local || config.cloud_transcription;
  byId("key-row").hidden = !needsKey;
  key.disabled = !needsKey;
  key.required = needsKey && !config.has_key;
  key.placeholder = config.has_key ? "Используется ключ из настроек сервера" : "Введите ключ";
  byId("provider-note").textContent = config.cloud_transcription
    ? "Звук передаётся в OpenRouter для распознавания. Видео обрабатывается на сервере."
    : local
    ? "Для отбора нужна запущенная Ollama с загруженной моделью. Обработка целиком локальная."
    : "OpenRouter получает текст расшифровки. Видео и звук обрабатываются локально.";
}

function showFile() {
  const file = input.files[0];
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = file ? URL.createObjectURL(file) : null;
  byId("filename").textContent = file ? file.name : "Выберите видео или перетащите сюда";
  if (file) {
    videoUrl.value = "";
    sessionStorage.removeItem(assemblyUrlKey);
    preview.src = previewUrl;
  } else {
    preview.removeAttribute("src");
    preview.load();
  }
  preview.hidden = !file;
  byId("preview-empty").hidden = Boolean(file);
}

input.addEventListener("change", showFile);
videoUrl.addEventListener("input", () => {
  sessionStorage.setItem(assemblyUrlKey, videoUrl.value);
  if (videoUrl.value.trim() && input.files.length) {
    input.value = "";
    showFile();
  }
});
preview.addEventListener("error", () => {
  preview.hidden = true;
  byId("preview-empty").hidden = false;
  byId("preview-empty").textContent = "Предпросмотр этого формата недоступен в браузере";
});
provider.addEventListener("change", providerChanged);
drop.addEventListener("dragover", (event) => {
  event.preventDefault();
  drop.classList.add("drag");
});
drop.addEventListener("dragleave", () => drop.classList.remove("drag"));
drop.addEventListener("drop", (event) => {
  event.preventDefault();
  drop.classList.remove("drag");
  if (!event.dataTransfer.files.length) return;
  const transfer = new DataTransfer();
  transfer.items.add(event.dataTransfer.files[0]);
  input.files = transfer.files;
  showFile();
});

async function read(response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Ошибка сервера (${response.status})`);
  return data;
}

async function readProject(url, options) {
  for (const delay of [250, 750, 0]) {
    let response;
    try {
      response = await fetch(url, options);
    } catch (error) {
      if (!(error instanceof TypeError) || options?.signal?.aborted) throw error;
      if (!delay) throw new Error("Связь с ClipStudio прервалась. Обновите страницу.");
      await new Promise(resolve => setTimeout(resolve, delay));
      continue;
    }
    return read(response);
  }
}

function stamp(seconds) {
  const ms = Math.round(seconds * 1000);
  const parts = [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60];
  return parts.map((part) => String(part).padStart(2, "0")).join(":")
    + "." + String(ms % 1000).padStart(3, "0");
}

function enableTitleRename(heading, endpoint, label, maxLength = 120) {
  heading.tabIndex = 0;
  heading.title = "Двойной клик — изменить название";
  function rename() {
    if (heading.querySelector("input")) return;
    const original = heading.textContent;
    const input = document.createElement("input");
    input.type = "text";
    input.maxLength = maxLength;
    input.value = original;
    input.setAttribute("aria-label", label);
    heading.replaceChildren(input);
    input.focus({ preventScroll: true });
    input.select();
    let closed = false;
    function close(title, focus) {
      if (closed) return;
      closed = true;
      heading.textContent = title;
      if (focus) heading.focus({ preventScroll: true });
    }
    input.addEventListener("blur", () => {
      if (!input.disabled && input.isConnected) close(original, false);
    });
    input.addEventListener("keydown", async (event) => {
      event.stopPropagation();
      if (event.key === "Escape") {
        event.preventDefault();
        close(original, true);
      }
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      const title = input.value.trim();
      if (!title || title === original) {
        close(original, true);
        return;
      }
      input.disabled = true;
      try {
        const result = await read(await fetch(endpoint, {
          method: "POST", headers: { "X-Clip-Studio": "1", "Content-Type": "application/json" },
          body: JSON.stringify({ title }),
        }));
        close(result.title, true);
      } catch (error) {
        notice(error.message, true);
        input.disabled = false;
        input.focus({ preventScroll: true });
      }
    });
  }
  heading.addEventListener("dblclick", rename);
  heading.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.target === heading) {
      event.preventDefault();
      rename();
    }
  });
}

function showClipQueue(queue) {
  const list = byId("clips");
  list.querySelectorAll(".clip-pending").forEach(card => card.remove());
  for (const item of queue) {
    const card = document.createElement("article");
    card.className = "clip-pending";
    const timestamp = document.createElement("div");
    timestamp.className = "time";
    timestamp.textContent = `${stamp(item.start)} – ${stamp(item.end)}`;
    const title = document.createElement("h3");
    title.textContent = item.title;
    const stage = document.createElement("p");
    stage.className = "clip-pending-status";
    stage.dataset.stage = item.stage;
    stage.textContent = item.stage === "failed" ? item.error : item.stage === "rendering" ? "Подготавливается" : "В очереди";
    card.append(timestamp, title, stage);
    list.prepend(card);
  }
}

function showClips(job) {
  for (const [offset, clip] of job.clips.slice(displayed).entries()) {
    const card = byId("clip-template").content.cloneNode(true);
    const url = `/api/jobs/${job.id}/files/`;
    card.querySelector("video").src = url + clip.video;
    card.querySelector(".time").textContent = `${stamp(clip.start)} – ${stamp(clip.end)}`;
    const heading = card.querySelector("h3");
    heading.textContent = clip.title;
    card.querySelector("p").textContent = clip.reason;
    const [mp4, srt] = card.querySelectorAll("a");
    mp4.href = url + clip.video + "?download=1";
    srt.href = url + clip.subtitles + "?download=1";
    const number = displayed + offset + 1;
    const editorUrl = `/editor/${job.id}/${number}`;
    if (intakeProject) enableTitleRename(heading, `/api/jobs/${job.id}/clips/${number}/edit/title`, "Название клипа");
    card.querySelector(".edit-link").href = editorUrl;
    card.querySelector(".cover-link").href = editorUrl + "?cover=1";
    if (intakeProject) byId("clips").prepend(card);
    else byId("clips").append(card);
  }
  displayed = job.clips.length;
  const queue = job.clip_queue || [];
  showClipQueue(queue);
  byId("results").hidden = !projectMode && !displayed && !queue.length;
  byId("clips-empty").hidden = Boolean(displayed || queue.length);
  if (!displayed && (job.stage === "complete" || job.stage === "failed")) {
    byId("clips-empty").textContent = job.broadcast
      ? "Выберите фрагмент в стенограмме или укажите границы вручную."
      : "Готовых клипов пока нет. Выберите момент в темах или стенограмме.";
  }
}

async function watch(id) {
  const run = ++watcher;
  let loadedWorkspace = false;
  try {
    while (run === watcher) {
      const job = await readProject(`/api/jobs/${id}`);
      if (run !== watcher) return;
      if (intakeProject && job.broadcast) {
        const pending = await updateBroadcast(job);
        if (!pending || run !== watcher) return;
        await new Promise(resolve => setTimeout(resolve, 1800));
        continue;
      }
      if (job.editorial_progress) {
        notice(job.editorial_progress);
      } else if ((projectMode && job.stage === "complete") || (job.stage === "rendering" && job.clip_queue?.length)) {
        byId("status").hidden = true;
      }
      else notice(job.message, job.stage === "failed");
      if (projectMode) {
        const title = byId("project-title");
        if (!title.querySelector("input")) title.textContent = job.name || "Проект";
        if (!intakeProject) title.title = title.textContent;
      }
      if (projectMode && !["queued", "downloading"].includes(job.stage) && sourceShown !== job.id) {
        sourceShown = job.id;
        preview.src = `/api/jobs/${job.id}/source`;
        preview.hidden = false;
        byId("preview-empty").hidden = true;
      }
      showClips(job);
      const finished = job.stage === "complete" || job.stage === "failed";
      const ready = finished || (job.stage === "rendering" && job.clip_queue?.length);
      byId("analyze-topics").disabled = byId("reselect").disabled = Boolean(job.editorial_progress);
      if (ready) {
        activeJob = job;
        if (!input.files.length && (job.has_transcript || job.record_only) && sourceShown !== job.id) {
          sourceShown = job.id;
          preview.src = `/api/jobs/${job.id}/source`;
          preview.hidden = false;
          byId("preview-empty").hidden = true;
        }
        byId("transcript-workspace").hidden = false;
        byId("prepare-transcript").hidden = Boolean(job.has_transcript);
        byId("reselect").closest(".reselect-tools").hidden = !job.has_transcript;
        const done = finished && !job.editorial_progress;
        if ((done || (!loadedWorkspace && manualForm.hidden)) && (job.has_transcript || job.record_only)) {
          await showTranscript();
        }
        loadedWorkspace = true;
        if (done) return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  } catch (error) {
    if (run === watcher) notice(error.message, true);
  }
}

function loadBroadcastVideo(position, resume = false) {
  if (!broadcastState?.revision) return;
  broadcastVideoRevision = broadcastState.revision;
  const source = `/api/broadcasts/${broadcastState.id}/media/${broadcastVideoRevision}`;
  if (preview.getAttribute("src") === source) {
    preview.currentTime = Math.min(position, preview.duration || position);
    if (resume) preview.play().catch(() => {});
    return;
  }
  preview.onloadedmetadata = () => {
    preview.currentTime = Math.max(0, Math.min(position, preview.duration));
    if (resume) preview.play().catch(() => {});
  };
  preview.src = source;
  preview.hidden = false;
  byId("preview-empty").hidden = true;
}

function setBroadcastView(split) {
  const project = byId("project-layout");
  const left = project.querySelector(".project-left");
  const transcript = byId("transcript-workspace");
  const results = byId("results");
  project.classList.toggle("broadcast-split", split);
  if (split) {
    project.append(transcript, results);
  } else {
    left.append(transcript);
    project.append(results);
  }
  byId("broadcast-view-transcript").setAttribute("aria-pressed", String(split));
  byId("broadcast-view-clips").setAttribute("aria-pressed", String(!split));
  localStorage.setItem("clipstudio.broadcast.view", split ? "transcript" : "clips");
}

byId("broadcast-view-transcript").onclick = () => {
  if (!byId("project-layout").classList.contains("broadcast-split")) setBroadcastView(true);
};
byId("broadcast-view-clips").onclick = () => {
  if (byId("project-layout").classList.contains("broadcast-split")) setBroadcastView(false);
};

async function updateBroadcast(job) {
  broadcastState = await readProject(`/api/broadcasts/${job.id}`, { cache: "no-store" });
  const state = broadcastState;
  activeJob = job;
  const title = byId("project-title");
  if (!title.querySelector("input")) title.textContent = job.name || state.title;
  const back = byId("project-heading").querySelector("a");
  back.href = "/#broadcasts";
  back.textContent = "Все трансляции";
  document.querySelectorAll(".intake-header nav a").forEach(link => {
    if (link.hash === "#broadcasts") link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
  if (byId("broadcast-view").hidden) {
    byId("broadcast-view").hidden = false;
    setBroadcastView(localStorage.getItem("clipstudio.broadcast.view") !== "clips");
  }
  const clipPreset = byId("broadcast-clip-preset");
  if (clipPreset.dataset.project !== job.id) {
    clipPreset.dataset.project = job.id;
    const presetKey = `clipstudio.broadcast.preset.${job.id}`;
    const savedPreset = localStorage.getItem(presetKey);
    clipPreset.value = [...clipPreset.options].some(option => option.value === savedPreset) ? savedPreset : "";
    clipPreset.onchange = () => localStorage.setItem(presetKey, clipPreset.value);
  }
  byId("broadcast-tools").hidden = false;
  const running = ["connecting", "recording", "stopping"].includes(state.stage);
  const pending = running || state.transcribed + state.transcription_failed < state.chunks
    || job.clip_queue?.some(item => item.stage === "queued" || item.stage === "rendering");
  byId("broadcast-stop").hidden = !running;
  byId("broadcast-latest").hidden = !state.revision;
  const counts = state.chunks ? ` Распознано ${state.transcribed} из ${state.chunks}.` : "";
  const failed = state.transcription_failed ? ` Не распознано: ${state.transcription_failed}.` : "";
  byId("broadcast-progress").textContent = [state.message + counts + failed, state.preview_error].filter(Boolean).join(" ");
  byId("preview-empty").textContent = "Видео появится после записи первого интервала.";
  byId("generate-clip-title").hidden = byId("prepare-transcript").hidden = byId("project-topics").hidden = true;
  if (job.stage === "failed" && job.message) {
    notice(job.message, job.stage === "failed");
  } else if (job.clip_queue?.length) {
    byId("status").hidden = true;
  }
  showClips(job);
  if (!state.revision) return pending;
  if (state.revision !== broadcastVideoRevision) {
    loadBroadcastVideo(preview.currentTime, !preview.paused || preview.ended);
  }
  byId("transcript-workspace").hidden = false;
  const revision = `${state.revision}/${state.transcribed}/${state.transcription_failed}`;
  const selection = getSelection();
  const selectingText = selection && !selection.isCollapsed && transcriptText.contains(selection.anchorNode);
  if (broadcastTranscriptRevision !== revision && !selectingText) {
    if (await showTranscript()) broadcastTranscriptRevision = revision;
    else return pending;
  }
  return pending || (selectingText && broadcastTranscriptRevision !== revision);
}

byId("broadcast-stop").onclick = async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await read(await fetch(`/api/broadcasts/${broadcastState.id}/stop`, {
      method: "POST", headers: { "X-Clip-Studio": "1" },
    }));
    byId("broadcast-progress").textContent = "Останавливаем запись…";
  } catch (error) {
    notice(error.message, true);
  } finally {
    button.disabled = false;
  }
};

byId("broadcast-latest").onclick = () => {
  const openLatest = () => { preview.currentTime = Math.max(0, preview.duration - 0.25); };
  if (broadcastState.revision !== broadcastVideoRevision) {
    preview.addEventListener("loadedmetadata", openLatest, { once: true });
    loadBroadcastVideo(0);
  } else if (Number.isFinite(preview.duration)) openLatest();
};

preview.addEventListener("ended", () => {
  if (broadcastState && broadcastState.revision > broadcastVideoRevision) loadBroadcastVideo(preview.duration, true);
});

function setRange(start, end, title) {
  manualForm.elements.start.value = start.toFixed(3);
  manualForm.elements.end.value = end.toFixed(3);
  if (title) manualForm.elements.title.value = title;
  if (!preview.hidden && preview.readyState >= 1) {
    preview.pause();
    preview.currentTime = start;
  }
}

function transcriptButton(label, action) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary";
  button.textContent = label;
  button.onclick = action;
  return button;
}

function startSpeech(time) {
  if (preview.hidden || !preview.src) return;
  if (broadcastState && time > preview.duration && broadcastState.revision > broadcastVideoRevision) {
    loadBroadcastVideo(time, true);
    return;
  }
  preview.currentTime = time;
  preview.play().catch(() => notice("Не удалось воспроизвести исходное видео.", true));
}

document.addEventListener("keydown", (event) => {
  if (event.code !== "Space" || event.repeat || event.defaultPrevented || !activeJob || preview.hidden
      || !preview.src || event.target.closest("input, textarea, select, button, summary, a, video, [contenteditable]")) return;
  event.preventDefault();
  if (preview.paused) {
    preview.play().catch(() => notice("Не удалось воспроизвести исходное видео.", true));
  } else {
    preview.pause();
  }
});

function scrollTranscriptTo(top) {
  transcriptText.scrollTop = top;
}

function revealTranscriptWord(word) {
  if (!transcriptText.clientHeight) return;
  const area = transcriptText.getBoundingClientRect();
  const position = word.getBoundingClientRect();
  const secondLine = position.height + 4;
  const maxScroll = transcriptText.scrollHeight - transcriptText.clientHeight;
  const top = Math.max(0, Math.min(maxScroll,
    transcriptText.scrollTop + position.top - area.top - secondLine));
  if (Math.abs(top - transcriptText.scrollTop) >= 1) {
    scrollTranscriptTo(top);
  }
}

function markSpokenWord(sync = false) {
  const time = preview.currentTime;
  let lo = 0;
  let hi = shownWords.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (shownWords[mid].start <= time) lo = mid + 1;
    else hi = mid;
  }
  const word = shownWords[lo - 1];
  const active = word && time < word.end ? word.button : undefined;
  const changed = active !== playingWord;
  if (changed) {
    playingWord?.classList.remove("speaking");
    active?.classList.add("speaking");
    playingWord = active;
  }
  if (!intakeProject || !followTranscript || (!sync && (preview.paused || !changed))) return;
  const nearest = sync && !transcriptText.dataset.query ? (word || shownWords[0])?.button : undefined;
  const target = active || nearest;
  if (target) revealTranscriptWord(target);
  return target;
}

function resumeTranscriptFollow() {
  followTranscript = true;
  return markSpokenWord(true);
}

byId("transcript-follow").onclick = async () => {
  selectedWord?.button.classList.remove("selected-word");
  selectedWord = undefined;
  wordForm.hidden = true;
  const selection = getSelection();
  if (selection && transcriptText.contains(selection.anchorNode)) {
    selection.removeAllRanges();
    updateClipSelection();
  }
  resumeTranscriptFollow();
};
preview.addEventListener("timeupdate", () => markSpokenWord());
preview.addEventListener("seeked", resumeTranscriptFollow);
preview.addEventListener("play", () => {
  resumeTranscriptFollow();
  if (!preview.requestVideoFrameCallback || transcriptFrame !== undefined) return;
  const followFrame = () => {
    transcriptFrame = undefined;
    if (preview.paused) return;
    markSpokenWord();
    transcriptFrame = preview.requestVideoFrameCallback(followFrame);
  };
  transcriptFrame = preview.requestVideoFrameCallback(followFrame);
});
preview.addEventListener("pause", () => {
  if (transcriptFrame === undefined) return;
  preview.cancelVideoFrameCallback(transcriptFrame);
  transcriptFrame = undefined;
});

if (intakeProject) {
  const suspend = () => {
    if (transcriptText.scrollHeight > transcriptText.clientHeight) followTranscript = false;
  };
  transcriptText.addEventListener("wheel", suspend, { passive: true });
  transcriptText.addEventListener("touchmove", suspend, { passive: true });
  transcriptText.addEventListener("keydown", (event) => {
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) suspend();
  });
  transcriptText.addEventListener("pointerdown", (event) => {
    const bounds = transcriptText.getBoundingClientRect();
    if (event.clientX >= bounds.left + transcriptText.clientLeft + transcriptText.clientWidth) suspend();
  });
}

function selectTranscriptWord(word) {
  selectedWord?.button.classList.remove("selected-word");
  selectedWord = word;
  word.button.classList.add("selected-word");
  byId("transcript-word-time").textContent = stamp(word.start);
  wordInput.value = word.text;
  wordStatus.textContent = "";
  wordForm.hidden = false;
}

function setWordBoundary(word, boundary) {
  if (word) manualForm.elements[boundary].value = word[boundary].toFixed(3);
}

function openTranscriptMenu(event, word) {
  event.preventDefault();
  menuWord = word;
  const bounds = word.button.getBoundingClientRect();
  const x = event.clientX || bounds.left;
  const y = event.clientY || bounds.bottom;
  if (!transcriptMenu.matches(":popover-open")) transcriptMenu.showPopover();
  transcriptMenu.style.left = `${Math.max(0, Math.min(x, innerWidth - transcriptMenu.offsetWidth - 8))}px`;
  transcriptMenu.style.top = `${Math.max(0, Math.min(y, innerHeight - transcriptMenu.offsetHeight - 8))}px`;
  menuStart.focus();
}

for (const [button, boundary] of [[menuStart, "start"], [menuEnd, "end"]]) {
  button.onclick = () => {
    setWordBoundary(menuWord, boundary);
    transcriptMenu.hidePopover();
    menuWord?.button.focus({ preventScroll: true });
  };
}

function renderTranscriptPart(part, words, tokens) {
  const text = document.createDocumentFragment();
  const hasWords = Boolean(part.words?.length);
  for (const word of hasWords ? part.words : [part]) {
    const button = document.createElement("span");
    button.className = "transcript-word";
    button.tabIndex = 0;
    button.textContent = word.text;
    const millis = Math.round(word.start * 1000);
    button.dataset.startTime = `${Math.floor(millis / 60000)}:${((millis % 60000) / 1000).toFixed(3).padStart(6, "0")}`;
    button.title = `${stamp(word.start)} – ${stamp(word.end)}`;
    const entry = { ...word, button, label: button };
    button.oncontextmenu = (event) => openTranscriptMenu(event, entry);
    button.onclick = () => {
      if (!getSelection().isCollapsed) return;
      if (hasWords) selectTranscriptWord(entry);
      startSpeech(word.start);
    };
    button.onkeydown = (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      button.click();
    };
    if (hasWords) words.push(entry);
    tokens.push(entry);
    text.append(button, " ");
  }
  return text;
}

function updateClipSelection() {
  const selection = getSelection();
  const previous = clipSelection;
  clipSelection = undefined;
  if (selection.rangeCount && !selection.isCollapsed) {
    const range = selection.getRangeAt(0);
    if (transcriptText.contains(range.startContainer) && transcriptText.contains(range.endContainer)) {
      const tokens = shownTokens.filter(({ button }) => range.intersectsNode(button));
      const text = selection.toString().trim();
      if (tokens.length && text) {
        const start = tokens[0].start;
        const end = tokens.at(-1).end;
        if (end - start >= .1 && end - start <= 600) {
          clipSelection = { start, end, title: "" };
          if (previous?.start !== start || previous?.end !== end) {
            manualForm.elements.start.value = start.toFixed(3);
            manualForm.elements.end.value = end.toFixed(3);
          }
          byId("transcript-selection-time").textContent = `${stamp(start)} – ${stamp(end)}`;
        }
      }
    }
  }
  selectionTools.hidden = !clipSelection;
}

document.addEventListener("selectionchange", updateClipSelection);
selectionButton.addEventListener("mousedown", (event) => event.preventDefault());
selectionButton.onclick = () => {
  if (clipSelection) queueManual("clips", clipSelection, selectionButton);
};

wordForm.onsubmit = async (event) => {
  event.preventDefault();
  if (!selectedWord) return;
  const word = selectedWord;
  const id = activeJob.id;
  const button = event.submitter;
  button.disabled = true;
  try {
    const result = await read(await fetch(`/api/jobs/${id}/transcript/words/${word.id}`, {
      method: "POST", headers: { "X-Clip-Studio": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ text: wordInput.value, previous: word.text }),
    }));
    word.text = result.text;
    word.label.textContent = result.text;
    if (intakeProject && byId("transcript-query").value) refreshTranscriptSearch(false);
    if (selectedWord === word) {
      wordInput.value = result.text;
      wordStatus.textContent = "Слово сохранено.";
    }
  } catch (error) {
    wordStatus.textContent = error.message;
  } finally {
    button.disabled = false;
  }
};
byId("word-in").onclick = () => setWordBoundary(selectedWord, "start");
byId("word-out").onclick = () => setWordBoundary(selectedWord, "end");

async function showTranscript() {
  transcriptRequest?.abort();
  const current = new AbortController();
  transcriptRequest = current;
  const id = activeJob.id;
  const query = intakeProject ? "" : byId("transcript-query").value;
  const loadPage = async offset => {
    const params = new URLSearchParams({ offset, q: query });
    return readProject(`/api/jobs/${id}/transcript?${params}`, { signal: current.signal });
  };
  try {
    const data = await loadPage(intakeProject ? 0 : transcriptOffset);
    if (intakeProject) {
      const batchSize = 4 * transcriptPageSize;
      for (let offset = transcriptPageSize; offset < data.count; offset += batchSize) {
        const offsets = [];
        for (let next = offset; next < Math.min(data.count, offset + batchSize); next += transcriptPageSize) {
          offsets.push(next);
        }
        const pages = await Promise.all(offsets.map(loadPage));
        for (const page of pages) data.parts.push(...page.parts);
      }
    }
    if (current !== transcriptRequest) return;
    byId("transcript-content").hidden = false;
    if (intakeProject) byId("transcript-query").hidden = false;
    if (intakeProject) byId("transcript-follow").hidden = false;
    if (projectMode) {
      byId("project-topics").hidden = Boolean(broadcastState);
      manualForm.hidden = false;
    }
    byId("topics-note").textContent = activeJob.has_transcript
      ? activeJob.topics_error || (data.topics.length ? "" : data.topics_analyzed
        ? "ИИ не нашёл дополнительных тем." : "Запустите анализ стенограммы, чтобы получить темы.")
      : "Подготовьте стенограмму для поиска по речи или задайте границы клипа вручную.";
    byId("topics").replaceChildren(...data.topics.map((topic) => {
      const button = transcriptButton(topic.title, () => {
        setRange(topic.start, topic.end, topic.title);
        manualForm.elements.title.focus();
      });
      const time = document.createElement("time");
      time.textContent = `${stamp(topic.start)} – ${stamp(topic.end)}`;
      button.prepend(time);
      if (topic.reason) {
        const reason = document.createElement("small");
        reason.className = "topic-reason";
        reason.textContent = topic.reason;
        button.append(reason);
      }
      return button;
    }));
    const words = [];
    const tokens = [];
    const content = document.createDocumentFragment();
    for (const part of data.parts) content.append(renderTranscriptPart(part, words, tokens));
    const scroll = transcriptText.dataset.query === query ? transcriptText.scrollTop : 0;
    transcriptText.replaceChildren(content);
    transcriptText.dataset.query = query;
    scrollTranscriptTo(intakeProject ? scroll : 0);
    if (intakeProject) {
      const empty = byId("transcript-empty");
      const hasText = data.parts.length > 0;
      transcriptText.hidden = !hasText;
      empty.hidden = hasText;
      empty.textContent = query ? "Совпадений нет." : "Стенограмма пуста.";
    }
    shownTokens = tokens;
    if (intakeProject) refreshTranscriptSearch(false);
    updateClipSelection();
    shownWords = words.sort((a, b) => a.start - b.start);
    const keep = selectedWord && shownWords.find((word) => word.id === selectedWord.id);
    if (keep) selectTranscriptWord(keep);
    else {
      selectedWord = undefined;
      wordForm.hidden = true;
    }
    markSpokenWord(Boolean(broadcastState));
    byId("transcript-prev").disabled = transcriptOffset === 0;
    byId("transcript-next").disabled = transcriptOffset + transcriptPageSize >= data.count;
    byId("transcript-position").textContent = data.count
      ? `${transcriptOffset + 1}–${Math.min(transcriptOffset + transcriptPageSize, data.count)} из ${data.count}`
      : "Совпадений нет";
    manualForm.elements.start.max = manualForm.elements.end.max = data.duration;
    return true;
  } catch (error) {
    if (current === transcriptRequest && !current.signal.aborted) notice(error.message, true);
  }
}

function navigateTranscriptSearch(direction, scroll = true) {
  searchMatches[searchIndex]?.forEach(word => word.classList.remove("search-current"));
  if (searchMatches.length) {
    searchIndex = (searchIndex + direction + searchMatches.length) % searchMatches.length;
    const match = searchMatches[searchIndex];
    match.forEach(word => word.classList.add("search-current"));
    if (scroll) {
      followTranscript = false;
      revealTranscriptWord(match[0]);
    }
  }
  byId("transcript-find-count").textContent = searchMatches.length ? `${searchIndex + 1} из ${searchMatches.length}` : "0 совпадений";
}

function refreshTranscriptSearch(jumpToMatch) {
  for (const { button } of shownTokens) button.classList.remove("search-match", "search-current");
  const query = byId("transcript-query").value.trim().toLocaleLowerCase().replace(/\s+/g, " ");
  const previousIndex = searchIndex;
  searchMatches = [];
  searchIndex = -1;
  byId("transcript-find-controls").hidden = !query;
  if (!query) return;
  const pieces = shownTokens.map(({ button }) => button.textContent.toLocaleLowerCase());
  const text = pieces.join(" ");
  let token = 0;
  let tokenStart = 0;
  for (let start = text.indexOf(query); start !== -1; start = text.indexOf(query, start + query.length)) {
    while (token < pieces.length && tokenStart + pieces[token].length <= start) {
      tokenStart += pieces[token].length + 1;
      token++;
    }
    const match = [];
    for (let index = token, point = tokenStart; index < pieces.length && point < start + query.length; index++) {
      const word = shownTokens[index].button;
      match.push(word);
      word.classList.add("search-match");
      point += pieces[index].length + 1;
    }
    if (match.length) searchMatches.push(match);
  }
  byId("transcript-find-prev").disabled = byId("transcript-find-next").disabled = !searchMatches.length;
  navigateTranscriptSearch(jumpToMatch ? 1 : Math.max(1, Math.min(previousIndex + 1, searchMatches.length)), jumpToMatch);
}

byId("transcript-query").oninput = () => {
  if (intakeProject) refreshTranscriptSearch(true);
  else { transcriptOffset = 0; showTranscript(); }
};
byId("transcript-query").addEventListener("keydown", event => {
  if (!intakeProject || event.key !== "Enter" || !searchMatches.length) return;
  event.preventDefault();
  navigateTranscriptSearch(event.shiftKey ? -1 : 1);
});
byId("transcript-find-prev").onclick = () => navigateTranscriptSearch(-1);
byId("transcript-find-next").onclick = () => navigateTranscriptSearch(1);
byId("transcript-prev").onclick = () => { transcriptOffset -= transcriptPageSize; showTranscript(); };
byId("transcript-next").onclick = () => { transcriptOffset += transcriptPageSize; showTranscript(); };

async function queueManual(action, data, button) {
  const id = activeJob.id;
  button.disabled = true;
  try {
    const result = await read(await fetch(`/api/jobs/${id}/${action}`, {
      method: "POST", headers: { "X-Clip-Studio": "1", "Content-Type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data),
    }));
    if (activeJob?.id !== id) return;
    if (result.pending) {
      activeJob.clip_queue = [...(activeJob.clip_queue || []), result.pending];
      showClips(activeJob);
      byId("status").hidden = true;
      watch(id);
    } else if (!broadcastState) await watch(id);
  } catch (error) {
    notice(error.message, true);
  } finally {
    button.disabled = false;
  }
}

byId("prepare-transcript").onclick = (event) => queueManual("transcript",
  config.cloud_transcription ? { key: key.value } : undefined, event.currentTarget);
byId("reselect").onclick = (event) => queueManual("reselect", {
  provider: activeJob.provider === "ollama" ? "ollama" : "openrouter", limit: activeJob.limit ?? 0, key: key.value,
}, event.currentTarget);
byId("analyze-topics").onclick = (event) => queueManual("topics", { key: key.value }, event.currentTarget);
byId("generate-clip-title").onclick = async (event) => {
  const button = event.currentTarget;
  const feedback = byId("clip-title-status");
  const { start, end, title } = manualForm.elements;
  const range = { start: start.valueAsNumber, end: end.valueAsNumber };
  const previousTitle = title.value;
  const id = activeJob?.id;
  if (!id) return;
  feedback.hidden = false;
  if (!Number.isFinite(range.start) || !Number.isFinite(range.end) || range.end <= range.start) {
    feedback.textContent = "Выделите текст или укажите начало и конец клипа.";
    return;
  }
  button.disabled = true;
  feedback.textContent = "Генерируем название…";
  try {
    const result = await read(await fetch(`/api/jobs/${id}/clips/title`, {
      method: "POST", headers: { "X-Clip-Studio": "1", "Content-Type": "application/json" },
      body: JSON.stringify(range),
    }));
    if (activeJob?.id !== id || start.valueAsNumber !== range.start || end.valueAsNumber !== range.end
        || title.value !== previousTitle) {
      feedback.textContent = "Фрагмент или название изменились. Можно запустить генерацию ещё раз.";
      return;
    }
    title.value = result.title;
    feedback.hidden = true;
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    button.disabled = false;
  }
};
manualForm.onsubmit = (event) => {
  event.preventDefault();
  const values = manualForm.elements;
  queueManual("clips", { start: values.start.valueAsNumber, end: values.end.valueAsNumber,
    title: values.title.value, preset: broadcastState ? byId("broadcast-clip-preset").value : "" }, event.submitter || manualForm.querySelector('[type="submit"]'));
};

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!input.files.length && !videoUrl.value.trim()) {
    notice("Выберите видеофайл или вставьте ссылку.", true);
    return;
  }
  const data = new FormData(form);
  submit.disabled = true;
  notice(videoUrl.value.trim() ? "Добавляем видео по ссылке…" : "Загружаем видео…");
  try {
    const { id } = await read(await fetch("/api/jobs", {
      method: "POST", headers: { "X-Clip-Studio": "1" }, body: data,
    }));
    location.assign(`/?project=${id}#${id}`);
  } catch (error) {
    notice(error.message, true);
  } finally {
    submit.disabled = false;
  }
});

providerChanged();
fetch("/api/config").then(read).then((data) => {
  config = data;
  providerChanged();
}).catch(() => {});
if (projectMode) watch(projectId);
