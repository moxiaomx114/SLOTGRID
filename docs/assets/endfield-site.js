(() => {
  "use strict";
  const root = document.documentElement;
  const get = (selector, scope = document) => scope.querySelector(selector);
  const all = (selector, scope = document) => [...scope.querySelectorAll(selector)];
  const storageKey = "slotgrid-docs-theme";
  const setTheme = (theme) => {
    root.dataset.theme = theme;
    try { localStorage.setItem(storageKey, theme); } catch {}
    const button = get("#theme");
    if (button) {
      const dark = theme === "dark";
      button.setAttribute("aria-label", dark ? "切换到日间模式" : "切换到夜间模式");
      const label = get("span", button);
      if (label) label.textContent = dark ? "日间" : "夜间";
    }
  };
  let savedTheme = "light";
  try { savedTheme = localStorage.getItem(storageKey) || "light"; } catch {}
  setTheme(savedTheme === "dark" ? "dark" : "light");
  get("#theme")?.addEventListener("click", () => setTheme(root.dataset.theme === "dark" ? "light" : "dark"));

  const page = document.body.dataset.page;
  all("[data-page-link]").forEach((link) => {
    const active = link.dataset.pageLink === page;
    if (active) link.setAttribute("aria-current", "true");
    else link.removeAttribute("aria-current");
  });
  const drawer = get("#drawer");
  const menu = get(".menu");
  const closeDrawer = () => {
    if (drawer?.open) drawer.close();
    menu?.setAttribute("aria-expanded", "false");
  };
  menu?.addEventListener("click", () => {
    if (!drawer) return;
    drawer.showModal();
    menu.setAttribute("aria-expanded", "true");
  });
  all("[data-close]", drawer || document).forEach((button) => button.addEventListener("click", closeDrawer));
  drawer?.addEventListener("close", () => menu?.setAttribute("aria-expanded", "false"));
  all("#drawer a").forEach((link) => link.addEventListener("click", closeDrawer));

  const gallery = all(".shot");
  const lightbox = get("#lightbox");
  let galleryIndex = 0;
  const visibleShots = () => gallery.filter((shot) => !shot.classList.contains("is-hidden"));
  const showShot = (index, open = true) => {
    const items = visibleShots();
    if (!items.length || !lightbox) return;
    galleryIndex = (index + items.length) % items.length;
    const shot = items[galleryIndex];
    const image = get("img", shot);
    const target = get(".full-image img", lightbox);
    const caption = get(".viewer-head span", lightbox);
    const current = get(".viewer-foot strong", lightbox);
    if (!image || !target) return;
    target.src = image.src;
    target.alt = image.alt;
    if (caption) caption.textContent = image.alt;
    if (current) current.textContent = String(galleryIndex + 1).padStart(2, "0") + " / " + String(items.length).padStart(2, "0");
    if (open && !lightbox.open) lightbox.showModal();
  };
  gallery.forEach((shot) => get("[data-zoom]", shot)?.addEventListener("click", () => showShot(visibleShots().indexOf(shot))));
  all("[data-step]", lightbox || document).forEach((button) => button.addEventListener("click", () => showShot(galleryIndex + Number(button.dataset.step))));
  all("[data-close]", lightbox || document).forEach((button) => button.addEventListener("click", () => lightbox?.close()));
  lightbox?.addEventListener("keydown", (event) => {
    if (event.key === "ArrowRight") showShot(galleryIndex + 1);
    if (event.key === "ArrowLeft") showShot(galleryIndex - 1);
  });
  all(".filter").forEach((button) => button.addEventListener("click", () => {
    const category = button.dataset.filter;
    all(".filter").forEach((item) => item.setAttribute("aria-pressed", String(item === button)));
    gallery.forEach((shot) => shot.classList.toggle("is-hidden", category !== "all" && shot.dataset.category !== category));
  }));

  const stages = [
    { title: "意图路由", code: "01 ROUTER", time: "917ms", text: "把“写实验报告 60 分再去取快递”识别为一个有先后关系的安排请求。", audit: "确定任务边界，保留用户原话。", source: "DeepSeek-flash" },
    { title: "结构化", code: "02 STRUCT", time: "828ms", text: "拆出写报告和取快递两个任务，并保留 60 分钟时长。", audit: "生成原生任务字段，准备进入可行性检查。", source: "DeepSeek-flash" },
    { title: "排程", code: "03 PLAN", time: "9401ms", text: "寻找课程、通勤和休息规则共同允许的空窗，写入 afterEventRef 顺序。", audit: "只使用输入中真实存在的可用空窗。", source: "DeepSeek-flash" },
    { title: "零记忆审计", code: "04 AUDIT", time: "0ms", text: "检查硬截止、静默时段、午休、通勤余量和任务拆分结果。", audit: "硬约束审计通过，等待用户确认落盘。", source: "deterministic" }
  ];
  const stageButtons = all("[data-stage]");
  const stageTitle = get("[data-stage-title]");
  const stageText = get("[data-stage-copy]");
  const stageTime = get("[data-stage-time]");
  const stageAudit = get("[data-stage-audit]");
  const stageSource = get("[data-stage-source]");
  const renderStage = (index) => {
    const stage = stages[index];
    stageButtons.forEach((button, buttonIndex) => button.setAttribute("aria-pressed", String(buttonIndex === index)));
    if (stageTitle) stageTitle.textContent = stage.title;
    if (stageText) stageText.textContent = stage.text;
    if (stageTime) stageTime.textContent = stage.time;
    if (stageAudit) stageAudit.textContent = stage.audit;
    if (stageSource) stageSource.textContent = stage.source;
  };
  stageButtons.forEach((button) => button.addEventListener("click", () => renderStage(Number(button.dataset.stage))));
  get("[data-replay]")?.addEventListener("click", () => {
    stageButtons.forEach((button, index) => window.setTimeout(() => renderStage(index), index * 500));
  });
  renderStage(0);

  const benchmark = {
    real: { bars: [55.56, 41.18, 100], stats: ["18 例固定样例", "48 次模型调用", "$0.016024 估算费用", "4 次返工"] },
    offline: { bars: [55.56, null, 100], stats: ["18 例固定样例", "48 次工具调用", "128.088 ms", "3 次返工"] }
  };
  const barLabels = ["脚本", "单智能体", "多级智能体"];
  const barNodes = all("[data-benchmark-bar]");
  const statNodes = all("[data-benchmark-stat]");
  const renderBenchmark = (mode) => {
    const data = benchmark[mode];
    barNodes.forEach((bar, index) => {
      const value = data.bars[index];
      bar.style.height = (value === null ? 8 : Math.max(8, value * 1.3)) + "px";
      bar.setAttribute("aria-label", barLabels[index] + " " + (value === null ? "不可用" : value + "%"));
      const label = get("span", bar.parentElement);
      if (label) label.textContent = barLabels[index] + " " + (value === null ? "不可用" : value + "%");
    });
    statNodes.forEach((node, index) => { node.textContent = data.stats[index] || ""; });
    all("[data-benchmark-mode]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.benchmarkMode === mode)));
    const note = get("[data-benchmark-note]");
    if (note) note.textContent = mode === "real" ? "真实 DeepSeek API 臂，费用为源码 Token 估算。" : "纯离线臂，调用本地工具链。";
  };
  all("[data-benchmark-mode]").forEach((button) => button.addEventListener("click", () => renderBenchmark(button.dataset.benchmarkMode)));
  renderBenchmark("real");

  all(".copy").forEach((button) => button.addEventListener("click", async () => {
    const source = button.closest("[data-copy-source]") || button.previousElementSibling;
    const code = source?.querySelector("code");
    const text = (code ? code.textContent : [...(source?.childNodes || [])].filter((node) => node !== button).map((node) => node.textContent).join(" ")).trim();
    try { await navigator.clipboard.writeText(text); } catch {
      const area = document.createElement("textarea");
      area.value = text;
      document.body.append(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    const original = button.textContent;
    button.textContent = "已复制";
    button.classList.add("copied");
    window.setTimeout(() => { button.textContent = original; button.classList.remove("copied"); }, 1400);
  }));

  if (page === "guide") {
    const sections = all(".guide section[id]");
    const links = all(".toc a");
    const filters = all("[data-scene-filter]");
    const activate = (id) => links.forEach((link) => link.setAttribute("aria-current", String(link.getAttribute("href") === "#" + id)));
    const observer = new IntersectionObserver((entries) => entries.forEach((entry) => { if (entry.isIntersecting) activate(entry.target.id); }), { rootMargin: "-20% 0px -65% 0px" });
    sections.forEach((section) => observer.observe(section));
    filters.forEach((button) => button.addEventListener("click", () => {
      const category = button.dataset.sceneFilter;
      filters.forEach((item) => item.setAttribute("aria-pressed", String(item === button)));
      sections.forEach((section) => section.classList.toggle("is-filtered", Boolean(section.dataset.scene && category !== "all" && section.dataset.scene !== category)));
      links.forEach((link) => {
        const id = link.getAttribute("href").slice(1);
        const section = document.getElementById(id);
        link.classList.toggle("is-filtered", Boolean(section?.classList.contains("is-filtered")));
      });
      const firstVisible = sections.find((section) => !section.classList.contains("is-filtered"));
      if (firstVisible) activate(firstVisible.id);
    }));
    activate(sections[0]?.id || "");
  }
  const githubLinks = all("[data-github]");
  const hostedOnGithubPages = location.hostname.endsWith(".github.io") || location.hostname === "github.io";
  if (hostedOnGithubPages) {
    const owner = location.hostname.split(".")[0];
    const repo = location.pathname.split("/").filter(Boolean)[0] || owner + ".github.io";
    if (owner && repo) githubLinks.forEach((link) => {
      link.href = "https://github.com/" + owner + "/" + repo;
      link.target = "_blank";
      link.rel = "noreferrer";
    });
  }
  githubLinks.forEach((link) => link.addEventListener("click", (event) => {
    if (link.getAttribute("href") === "#repository") {
      const target = get("#repository");
      if (target) { event.preventDefault(); target.scrollIntoView({ behavior: "smooth" }); }
    }
  }));
})();
