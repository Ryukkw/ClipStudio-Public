const get = (id) => document.getElementById(id);
const grid = get("queue-grid");
const cards = new Map();
let projects = [];
let loading = false;
const stage = {
  queued: "В очереди", downloading: "Скачивание", transcribing: "Распознавание",
  selecting: "Отбор клипов", topics: "Поиск тем", rendering: "Экспорт",
  complete: "Готово", failed: "Ошибка",
};

function projectUrl(id) {
  return `/?project=${id}#${id}`;
}

function previewUrl(project) {
  const base = `/api/jobs/${project.id}`;
  const count = Array.isArray(project.clips) ? project.clips.length : project.clips;
  if (count) {
    const first = Array.isArray(project.clips) ? project.clips[0].video : "clip-01.mp4";
    return `${base}/files/${first}`;
  }
  if (project.stage === "complete" || project.has_transcript || project.record_only) return base + "/source";
  return "";
}

async function read(url) {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error("Не удалось загрузить данные.");
  return response.json();
}

const observer = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    const video = entry.target.querySelector("video");
    if (entry.isIntersecting && video.dataset.src && !video.getAttribute("src")) {
      video.src = video.dataset.src + "#t=0.08";
    }
  }
}, { rootMargin: "120px" });

function card(id) {
  const root = document.createElement("a");
  root.href = projectUrl(id);
  root.className = "queue-card";
  const poster = document.createElement("div");
  poster.className = "queue-poster";
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "metadata";
  video.hidden = true;
  video.addEventListener("loadeddata", () => { video.hidden = false; });
  video.addEventListener("error", () => { video.hidden = true; });
  poster.append(video);
  const badge = document.createElement("span");
  badge.className = "queue-badge";
  poster.append(badge);
  const title = document.createElement("strong");
  const detail = document.createElement("span");
  detail.className = "queue-card-detail";
  const progress = document.createElement("progress");
  progress.setAttribute("aria-label", "Скачивание");
  root.append(poster, title, detail, progress);
  grid.append(root);
  observer.observe(poster);
  return { root, poster, video, badge, title, detail, progress };
}

function draw() {
  const query = get("queue-search").value.trim().toLocaleLowerCase();
  const filter = get("queue-filter").value;
  let visible = 0;
  for (const job of projects) {
    const ui = cards.get(job.id) || card(job.id);
    cards.set(job.id, ui);
    const name = job.name || "Видео";
    const active = job.stage !== "complete" && job.stage !== "failed";
    ui.root.hidden = !name.toLocaleLowerCase().includes(query) ||
      !(filter === "all" || (filter === "active" ? active : filter === job.stage));
    if (!ui.root.hidden) visible++;
    ui.title.textContent = name;
    ui.badge.textContent = stage[job.stage] || job.stage;
    ui.badge.dataset.state = job.stage;
    const count = Array.isArray(job.clips) ? job.clips.length : job.clips;
    ui.detail.textContent = job.message || (count ? `Готовых клипов: ${count}` : ui.badge.textContent);
    ui.progress.hidden = job.stage !== "downloading";
    if (job.download_total > 0 && job.download_bytes >= 0) {
      ui.progress.max = job.download_total;
      ui.progress.value = Math.min(job.download_bytes, job.download_total);
    } else ui.progress.removeAttribute("value");
    const preview = previewUrl(job);
    if ((ui.video.dataset.src || "") !== preview) {
      ui.video.dataset.src = preview;
      ui.video.removeAttribute("src");
      ui.video.hidden = true;
      if (preview) {
        observer.unobserve(ui.poster);
        observer.observe(ui.poster);
      }
    }
  }
  get("queue-page-status").textContent = visible
    ? `Показано: ${visible} из ${projects.length}` : (projects.length ? "Ничего не найдено." : "Видео пока нет.");
}

async function update() {
  if (loading) return;
  loading = true;
  try {
    const list = await read("/api/projects?all=1");
    projects = await Promise.all(list.map(async (job) => {
      if (job.message !== undefined || job.stage === "complete") return job;
      try { return { ...job, ...await read(`/api/jobs/${job.id}`) }; }
      catch { return job; }
    }));
    const current = new Set(projects.map(({ id }) => id));
    for (const [id, ui] of cards) {
      if (!current.has(id)) { observer.unobserve(ui.poster); ui.root.remove(); cards.delete(id); }
    }
    draw();
  } catch (error) {
    get("queue-page-status").textContent = error.message;
  } finally {
    loading = false;
  }
}

get("queue-search").oninput = draw;
get("queue-filter").onchange = draw;
update();
setInterval(update, 3000);
