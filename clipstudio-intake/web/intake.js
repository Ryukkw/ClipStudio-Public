const projectHash = location.hash.slice(1);
if (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(projectHash)) {
  location.replace(`/studio?project=${projectHash}`);
}

const form = document.querySelector("#intake");
const video = document.querySelector("#video");
const url = document.querySelector("#url");
const drop = document.querySelector("#drop");
const linkField = document.querySelector("#link-field");
const broadcastStreamField = document.querySelector("#broadcast-stream-field");
const broadcastStream = document.querySelector("#broadcast-stream");
let discoveredStreams = [];
const fileName = document.querySelector("#file-name");
const status = document.querySelector("#status");
const submit = form.querySelector("button");
const modes = [...form.querySelectorAll("[name=kind]")];
const list = document.querySelector("#task-list");
const empty = document.querySelector("#empty");
const panels = [...document.querySelectorAll("[data-tab]")];
const queue = document.querySelector('[data-tab="queue"]');
const tasksPanel = document.querySelector('[data-tab="tasks"]');
const settingsPanel = document.querySelector('[data-tab="settings"]');
const clipsPanel = document.querySelector('[data-tab="clips"]');
const broadcastsPanel = document.querySelector('[data-tab="broadcasts"]');
const broadcastList = document.querySelector("#broadcast-list");
const broadcastListStatus = document.querySelector("#broadcast-list-status");
const broadcastSettings = document.querySelector("#broadcast-settings");
const broadcastInterval = document.querySelector("#broadcast-interval");
const broadcastContext = document.querySelector("#broadcast-context");
const broadcastSettingsStatus = document.querySelector("#broadcast-settings-status");
const clipList = document.querySelector("#clip-feed-list");
const clipStatus = document.querySelector("#clip-feed-status");
const navigation = [...document.querySelectorAll("nav a")];
const keyForm = document.querySelector("#key-form");
const keyInput = document.querySelector("#openrouter-key");
const keyState = document.querySelector("#key-state");
const keyStatus = document.querySelector("#key-status");
const keySave = keyForm.querySelector("button");
const usageToday = document.querySelector("#usage-today");
const usageTotal = document.querySelector("#usage-total");
const usageRefresh = document.querySelector("#usage-refresh");
const usageStatus = document.querySelector("#usage-status");
const usd = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "USD", maximumFractionDigits: 6 });
let usageRequest;
const stages = {
  queued: "В очереди",
  downloading: "Скачивание",
  transcribing: "Распознавание речи",
  selecting: "Отбор клипов",
  topics: "Анализ тем",
  rendering: "Создание клипов",
  complete: "Готово",
  failed: "Ошибка",
};
let uploading = false;
let tasksSnapshot = "";
let refreshing = false;
let refreshingClips = false;
let broadcastSnapshot = "";
const clipCards = new Map();
const clipDate = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" });
const clipObserver = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (isIntersecting) {
      target.preload = "metadata";
      clipObserver.unobserve(target);
    }
  }
}, { rootMargin: "240px" });

function showPanel() {
  const panel = panels.find(item => "#" + item.dataset.tab === location.hash) || queue;
  panels.forEach(item => { item.hidden = item !== panel; });
  navigation.forEach(link => {
    if (link.hash === "#" + panel.dataset.tab) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
  if (panel === tasksPanel) refreshTasks();
  if (panel === clipsPanel) refreshClips();
  if (panel === broadcastsPanel) refreshBroadcasts();
  if (panel === settingsPanel) {
    loadKeyState();
    updateLanAccess();
    refreshUsage();
    loadBroadcastSettings();
  }
}

async function refreshBroadcasts() {
  try {
    const response = await fetch("/api/broadcasts", { cache: "no-store" });
    if (!response.ok) throw new Error();
    const broadcasts = await response.json();
    const snapshot = JSON.stringify(broadcasts);
    if (snapshot !== broadcastSnapshot) {
      broadcastList.replaceChildren(...broadcasts.map(item => {
        const row = document.createElement("li");
        const poster = document.createElement("div");
        poster.className = "poster";
        if (item.preview) {
          const image = document.createElement("img");
          image.src = `/api/broadcasts/${item.id}/preview`;
          image.alt = "";
          image.loading = "lazy";
          poster.append(image);
        } else poster.textContent = "Прямой эфир";
        const title = document.createElement("a");
        title.className = "task-title";
        title.href = `/studio?project=${item.id}`;
        title.textContent = item.title;
        const progress = document.createElement("p");
        progress.textContent = `${item.message} Распознано ${item.transcribed} из ${item.chunks}.`;
        row.append(poster, title, progress);
        return row;
      }));
      broadcastSnapshot = snapshot;
    }
    broadcastListStatus.hidden = broadcasts.length > 0;
    broadcastListStatus.textContent = "Запустите запись трансляции во вкладке «Очередь».";
  } catch {
    broadcastListStatus.hidden = false;
    broadcastListStatus.textContent = "Не удалось загрузить список трансляций.";
  }
}

async function loadBroadcastSettings() {
  try {
    const response = await fetch("/api/settings/broadcast", { cache: "no-store" });
    if (!response.ok) throw new Error();
    const data = await response.json();
    broadcastInterval.value = data.interval;
    broadcastContext.value = data.context;
  } catch {
    broadcastSettingsStatus.textContent = "Не удалось загрузить настройки трансляций.";
  }
}

broadcastSettings.addEventListener("submit", async event => {
  event.preventDefault();
  const button = broadcastSettings.querySelector("button");
  button.disabled = true;
  try {
    const response = await fetch("/api/settings/broadcast", {
      method: "POST",
      headers: { "X-Clip-Studio": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ interval: broadcastInterval.valueAsNumber, context: broadcastContext.valueAsNumber }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    broadcastSettingsStatus.textContent = "Настройки эфира сохранены.";
  } catch (error) {
    broadcastSettingsStatus.textContent = error.message || "Не удалось сохранить настройки эфира.";
  } finally {
    button.disabled = false;
  }
});

async function refreshUsage() {
  usageRequest?.abort();
  const request = new AbortController();
  usageRequest = request;
  usageRefresh.disabled = true;
  usageStatus.textContent = "Запрашиваем расходы…";
  usageStatus.removeAttribute("data-error");
  usageToday.textContent = usageTotal.textContent = "—";
  try {
    const response = await fetch("/api/settings/openrouter-usage", { signal: request.signal, cache: "no-store" });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    if (request !== usageRequest) return;
    if (data.has_key) {
      usageToday.textContent = usd.format(data.today_usd);
      usageTotal.textContent = usd.format(data.total_usd);
    }
    usageStatus.textContent = data.has_key ? "" : "Сохраните ключ OpenRouter, чтобы увидеть расходы.";
  } catch (error) {
    if (request !== usageRequest) return;
    usageStatus.textContent = error.message || "Не удалось загрузить расходы.";
    usageStatus.setAttribute("data-error", "");
  } finally {
    if (request === usageRequest) usageRefresh.disabled = false;
  }
}

usageRefresh.addEventListener("click", refreshUsage);

function createClipCard(clip) {
  const row = document.createElement("li");
  const player = document.createElement("video");
  player.controls = true;
  player.playsInline = true;
  player.preload = "none";
  player.src = clip.video;
  player.setAttribute("aria-label", clip.title);
  clipObserver.observe(player);
  const title = document.createElement("a");
  title.className = "task-title";
  title.href = `/editor/${clip.id}`;
  title.textContent = clip.title;
  title.setAttribute("aria-label", `Редактировать клип «${clip.title}»`);
  const meta = document.createElement("p");
  meta.className = "clip-meta";
  const date = document.createElement("time");
  date.dateTime = new Date(clip.created_at).toISOString();
  date.textContent = clipDate.format(clip.created_at);
  const project = document.createElement("span");
  project.textContent = clip.project_name;
  meta.append(date, project);
  row.append(player, title, meta);
  return row;
}

async function refreshClips() {
  if (refreshingClips) return;
  refreshingClips = true;
  try {
    const response = await fetch("/api/clips", { cache: "no-store" });
    if (!response.ok) throw new Error();
    const clips = await response.json();
    const ids = new Set(clips.map(clip => clip.id));
    for (const [id, row] of clipCards) {
      if (!ids.has(id)) {
        clipObserver.unobserve(row.querySelector("video"));
        row.remove();
        clipCards.delete(id);
      }
    }
    clips.forEach((clip, index) => {
      if (!clipCards.has(clip.id)) clipCards.set(clip.id, createClipCard(clip));
      const row = clipCards.get(clip.id);
      const player = row.querySelector("video");
      const title = row.querySelector(".task-title");
      if (title.textContent !== clip.title) {
        title.textContent = clip.title;
        title.setAttribute("aria-label", `Редактировать клип «${clip.title}»`);
        player.setAttribute("aria-label", clip.title);
      }
      const project = row.querySelector(".clip-meta span");
      if (project.textContent !== clip.project_name) project.textContent = clip.project_name;
      const poster = clip.cover || "";
      if ((player.getAttribute("poster") || "") !== poster) {
        if (poster) player.poster = poster;
        else player.removeAttribute("poster");
      }
      const atPosition = clipList.children[index] || null;
      if (row !== atPosition) clipList.insertBefore(row, atPosition);
    });
    clipStatus.hidden = clips.length > 0;
    clipStatus.textContent = "Готовые клипы появятся здесь.";
  } catch {
    clipStatus.hidden = false;
    clipStatus.textContent = "Не удалось загрузить клипы.";
  } finally {
    refreshingClips = false;
  }
}

const lanSettings = document.querySelector("#lan-settings");
const lanToggle = document.querySelector("#lan-toggle");
const lanAddress = document.querySelector("#lan-address");
const lanStatus = document.querySelector("#lan-status");

async function updateLanAccess(enabled) {
  if (!["127.0.0.1", "localhost"].includes(location.hostname)) return;
  lanSettings.hidden = false;
  lanToggle.disabled = true;
  try {
    const options = enabled === undefined ? { cache: "no-store" } : {
      method: "POST",
      headers: { "X-Clip-Studio": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    };
    const response = await fetch("/api/settings/lan", options);
    const config = await response.json();
    if (!response.ok) throw new Error(config.error);
    lanAddress.hidden = !config.address;
    lanAddress.textContent = config.address || "";
    lanAddress.href = config.address || "#";
    lanStatus.textContent = config.address ? "Доступ включён. Адрес для устройств в этой сети" : "Доступ выключен.";
    lanToggle.textContent = config.address ? "Выключить доступ" : "Включить доступ";
  } catch (error) {
    lanStatus.textContent = error.message || "Не удалось изменить доступ.";
  } finally {
    lanToggle.disabled = false;
  }
}
lanToggle.onclick = () => updateLanAccess(lanAddress.hidden);

function renderKeyState(config) {
  keyState.textContent = config.has_key ? "Ключ настроен." : "Ключ пока не настроен.";
  keyInput.placeholder = config.has_key ? "Введите новый ключ для замены" : "Введите API-ключ";
}

async function loadKeyState() {
  try {
    const response = await fetch("/api/settings", { cache: "no-store" });
    if (!response.ok) throw new Error();
    renderKeyState(await response.json());
  } catch {
    keyState.textContent = "Не удалось проверить, настроен ли ключ.";
  }
}

keyForm.addEventListener("submit", async event => {
  event.preventDefault();
  keySave.disabled = keyInput.disabled = true;
  keyStatus.textContent = "Сохраняем ключ…";
  keyStatus.removeAttribute("data-error");
  try {
    const response = await fetch("/api/settings", {
      method: "PATCH",
      headers: { "X-Clip-Studio": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ OPENROUTER_API_KEY: keyInput.value.trim() }),
    });
    const config = await response.json();
    if (!response.ok) throw new Error(config.error || "Не удалось сохранить ключ.");
    keyInput.value = "";
    renderKeyState(config);
    keyStatus.textContent = "Ключ сохранён.";
    refreshUsage();
  } catch (error) {
    keyStatus.textContent = error.message || "Не удалось сохранить ключ.";
    keyStatus.setAttribute("data-error", "");
  } finally {
    keySave.disabled = keyInput.disabled = false;
  }
});

function showStatus(message, error = false) {
  status.textContent = message;
  status.toggleAttribute("data-error", error);
}

function updateMode() {
  const fromFile = modes[0].checked;
  const broadcast = modes[2].checked;
  drop.hidden = !fromFile;
  linkField.hidden = fromFile;
  video.disabled = !fromFile || uploading;
  url.disabled = fromFile || uploading;
  broadcastStreamField.hidden = !broadcast || !discoveredStreams.length;
  broadcastStream.disabled = broadcastStreamField.hidden || uploading;
  broadcastStream.required = discoveredStreams.length > 1;
  linkField.querySelector("label").textContent = broadcast ? "Ссылка на трансляцию" : "Ссылка на видео";
  linkField.querySelector("small").textContent = broadcast
    ? "Страница с эфиром, HLS (.m3u8) или DASH (.mpd)"
    : "Например, ссылка на VK Видео, YouTube или Rutube";
  submit.textContent = broadcast
    ? discoveredStreams.length ? "Запустить запись" : "Найти эфиры"
    : "Добавить задачу";
}

function setIntakeBusy(busy) {
  uploading = submit.disabled = busy;
  modes.forEach(mode => { mode.disabled = busy; });
  updateMode();
}

async function findBroadcasts() {
  const address = url.value.trim();
  setIntakeBusy(true);
  showStatus("Ищем прямые эфиры…");
  try {
    const response = await fetch("/api/broadcasts/discover", {
      method: "POST",
      headers: { "X-Clip-Studio": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ url: address }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    discoveredStreams = data.streams;
    broadcastStream.replaceChildren(...discoveredStreams.map((stream, index) =>
      new Option(`${stream.title} · ${stream.format}`, String(index))));
    if (discoveredStreams.length > 1) {
      broadcastStream.prepend(new Option("Выберите эфир", "", true, true));
    }
    showStatus(discoveredStreams.length ? "" : "На странице не найден доступный прямой эфир.", !discoveredStreams.length);
  } catch (error) {
    showStatus(error.message || "Не удалось найти эфиры.", true);
  } finally {
    setIntakeBusy(false);
    if (discoveredStreams.length > 1) broadcastStream.focus({ preventScroll: true });
  }
}

url.addEventListener("input", () => {
  discoveredStreams = [];
  broadcastStream.replaceChildren();
  updateMode();
});

function updateFilename() {
  fileName.textContent = video.files[0]?.name || "Выберите или перетащите файл";
}

modes.forEach(mode => mode.addEventListener("change", () => {
  updateMode();
  showStatus("");
}));
video.addEventListener("change", updateFilename);
for (const eventName of ["dragover", "dragleave", "drop"]) {
  drop.addEventListener(eventName, event => {
    event.preventDefault();
    drop.toggleAttribute("data-drag", eventName === "dragover" && !uploading);
    if (eventName !== "drop" || uploading) return;
    if (event.dataTransfer.files.length !== 1) {
      showStatus("Перетащите один видеофайл.", true);
      return;
    }
    video.files = event.dataTransfer.files;
    updateFilename();
    showStatus("");
  });
}

async function refreshTasks() {
  if (refreshing) return;
  refreshing = true;
  try {
    const response = await fetch("/api/tasks", { cache: "no-store" });
    if (!response.ok) throw new Error();
    const tasks = await response.json();
    const snapshot = JSON.stringify(tasks);
    if (tasks.length && snapshot === tasksSnapshot) {
      empty.hidden = true;
      return;
    }
    list.replaceChildren(...tasks.map(task => {
      const row = document.createElement("li");
      const poster = document.createElement("div");
      poster.className = "poster";
      if (task.preview) {
        const image = document.createElement("img");
        image.src = task.preview;
        image.alt = "";
        image.loading = "lazy";
        poster.append(image);
      } else {
        const placeholder = document.createElement("span");
        placeholder.textContent = "Нет превью";
        poster.append(placeholder);
      }
      const badge = document.createElement("span");
      badge.className = "stage";
      badge.dataset.stage = task.stage;
      badge.textContent = stages[task.stage] || task.stage;
      poster.append(badge);
      const title = document.createElement(task.project && task.stage !== "failed" ? "a" : "strong");
      title.className = "task-title";
      if (title.tagName === "A") title.href = `/studio?project=${task.project}`;
      title.textContent = task.name;
      const details = document.createElement("p");
      details.textContent = task.message;
      row.append(poster, title, details);
      return row;
    }));
    tasksSnapshot = snapshot;
    empty.hidden = tasks.length > 0;
    empty.textContent = "Добавленные видео появятся здесь.";
  } catch {
    empty.hidden = false;
    empty.textContent = "Не удалось загрузить список задач.";
  } finally {
    refreshing = false;
  }
}

form.addEventListener("submit", event => {
  event.preventDefault();
  if (uploading) return;
  const broadcast = modes[2].checked;
  if (broadcast && !discoveredStreams.length) {
    findBroadcasts();
    return;
  }
  const data = new FormData(form);
  if (broadcast) {
    const stream = discoveredStreams[broadcastStream.value];
    if (!stream) return;
    data.set("url", stream.url);
    data.set("title", stream.title);
  }
  const file = video.disabled ? null : video.files[0];

  setIntakeBusy(true);
  showStatus(file ? "Загрузка видео…" : broadcast ? "Запускаем запись…" : "Сохранение ссылки…");

  const request = new XMLHttpRequest();
  request.open("POST", broadcast ? "/api/broadcasts" : "/api/tasks");
  if (broadcast) request.setRequestHeader("X-Clip-Studio", "1");
  request.responseType = "json";
  request.upload.addEventListener("progress", progress => {
    if (file && progress.lengthComputable) {
      const percent = Math.round(100 * progress.loaded / progress.total);
      showStatus(percent === 100 ? "Сохранение видео…" : `Загрузка видео · ${percent}%`);
    }
  });
  request.addEventListener("load", () => {
    if (request.status !== (broadcast ? 202 : 201)) {
      showStatus(request.response?.error || "Не удалось добавить задачу.", true);
      return;
    }
    if (file) video.value = "";
    else url.value = "";
    if (broadcast) {
      discoveredStreams = [];
      broadcastStream.replaceChildren();
    }
    updateFilename();
    showStatus(broadcast ? "Запись запущена." : "Задача добавлена.");
    if (broadcast) location.hash = "broadcasts";
    else refreshTasks();
  });
  request.addEventListener("error", () => showStatus("Связь с приложением прервалась.", true));
  request.addEventListener("loadend", () => {
    setIntakeBusy(false);
  });
  request.send(data);
});

updateMode();
window.addEventListener("hashchange", () => {
  showPanel();
  window.scrollTo(0, 0);
});
showPanel();
setInterval(() => {
  if (!tasksPanel.hidden) refreshTasks();
  if (!clipsPanel.hidden) refreshClips();
  if (!broadcastsPanel.hidden) refreshBroadcasts();
}, 2000);
