(() => {
  const STORAGE_KEY = "us_west_2026_state_v1";
  const PASS_KEY = "us_west_2026_pass_v1";
  let DATA = null;
  let encPayload = null;
  let eventsBound = false;

  const defaultState = () => ({
    theme: "light",
    activeTab: "overview",
    selectedDay: 1,
    mapMode: "interactive",
    bookingFilter: "all",
    expenseFilter: "all",
    budgetTarget: DATA.meta.defaultBudget,
    expenses: JSON.parse(JSON.stringify(DATA.initialExpenses)),
    checkedStops: {},
    dayNotes: {},
    checklist: JSON.parse(JSON.stringify(DATA.defaultChecklist))
  });

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      return { ...defaultState(), ...parsed };
    } catch {
      return defaultState();
    }
  }

  let state = null;
  let leafletMap = null;
  let mapLayers = [];

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  async function decryptPayload(payload, passphrase) {
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error("SECURE_CONTEXT_REQUIRED");
    }
    const enc = new TextEncoder();
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      enc.encode(passphrase),
      "PBKDF2",
      false,
      ["deriveKey"]
    );
    const key = await crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: b64ToBytes(payload.salt),
        iterations: payload.iter,
        hash: "SHA-256"
      },
      keyMaterial,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"]
    );
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64ToBytes(payload.iv) },
      key,
      b64ToBytes(payload.ct)
    );
    return JSON.parse(new TextDecoder().decode(plainBuf));
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // ignore storage quota errors
    }
  }

  // Utils
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));
  const fmtUSD = (n) => "$" + Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2200);
  }

  async function copyText(val, label) {
    try {
      await navigator.clipboard.writeText(val);
      showToast(`已复制 ${label}：${val}`);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = val;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast(`已复制 ${label}：${val}`);
    }
  }

  function mapLinks(address, coords) {
    const q = encodeURIComponent(address || (coords ? `${coords[0]},${coords[1]}` : ""));
    const ll = coords ? `${coords[0]},${coords[1]}` : "";
    return {
      apple: ll ? `https://maps.apple.com/?q=${q}&ll=${ll}` : `https://maps.apple.com/?q=${q}`,
      google: `https://www.google.com/maps/search/?api=1&query=${q}`
    };
  }

  // Detect live trip status relative to today
  function getTripPhase() {
    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);
    const start = new Date(DATA.meta.startDate + "T00:00:00");
    const end = new Date(DATA.meta.endDate + "T23:59:59");
    const diffDays = Math.ceil((start - new Date(todayStr + "T00:00:00")) / 86400000);
    if (now < start) {
      return { phase: "before", pill: `距出发 ${diffDays} 天`, currentDay: 1, diffDays };
    }
    if (now <= end) {
      const dayIdx = Math.min(6, Math.max(1, Math.floor((new Date(todayStr + "T00:00:00") - start) / 86400000) + 1));
      return { phase: "during", pill: `旅途中 · Day ${dayIdx}/6`, currentDay: dayIdx, diffDays: 0 };
    }
    return { phase: "after", pill: "旅程已完成", currentDay: 1, diffDays: 0 };
  }

  // Theme
  function applyTheme() {
    document.documentElement.setAttribute("data-theme", state.theme);
    $("#themeIcon").textContent = state.theme === "dark" ? "☀️" : "🌙";
  }

  // Tabs
  function switchTab(tab) {
    state.activeTab = tab;
    saveState();
    $$(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tab}`));
    $$(".nav-btn, .mnav-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    if (tab === "itinerary") {
      setTimeout(() => {
        initOrUpdateMap();
        if (leafletMap) leafletMap.invalidateSize();
      }, 60);
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // ---------------- TAB 1: OVERVIEW ----------------
  function renderOverview() {
    const phase = getTripPhase();
    $("#tripStatusPill").textContent = phase.pill;

    const totals = computeTotals();
    const spotlightDay = DATA.days[phase.currentDay - 1];

    $("#overviewHero").innerHTML = `
      <div class="hero-top">
        <div>
          <span class="hero-tag">${phase.phase === "during" ? `今日行程 · Day ${spotlightDay.day}` : `2026 冬季自驾 · ${phase.pill}`}</span>
          <h2>${phase.phase === "during" ? `${spotlightDay.label} · ${spotlightDay.shortTitle}` : "波士顿 → 拉斯维加斯 · 美西国家公园六日环线"}</h2>
          <p>${phase.phase === "during"
            ? `${spotlightDay.driveDistance} · ${spotlightDay.driveTime} · 日出 ${spotlightDay.sunrise} / 日落 ${spotlightDay.sunset}`
            : escapeHtml(DATA.meta.heroSubtitle)}</p>
        </div>
      </div>
      <div class="hero-actions">
        <button class="hero-btn solid" type="button" data-jump="itinerary">🗺️ 打开路线与导航</button>
        <button class="hero-btn" type="button" data-jump="bookings">🎫 查确认号</button>
        <button class="hero-btn" type="button" data-jump="budget">💰 记一笔开销</button>
      </div>
    `;

    const checkedCount = state.checklist.filter((c) => c.done).length;
    $("#overviewStats").innerHTML = `
      <div class="stat-card">
        <div class="stat-label">行程与里程</div>
        <div class="stat-value">6 天 5 晚</div>
        <div class="stat-sub">约 ${DATA.meta.totalDistanceKm} km · 四驱 SUV</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">当前总花费</div>
        <div class="stat-value">${fmtUSD(totals.total)}</div>
        <div class="stat-sub">日均 ${fmtUSD(totals.total / 6)}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">已支付 / 现场待付</div>
        <div class="stat-value text-accent">${fmtUSD(totals.due)}</div>
        <div class="stat-sub">已付 ${fmtUSD(totals.paid)}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">行前清单进度</div>
        <div class="stat-value text-pine">${checkedCount} / ${state.checklist.length}</div>
        <div class="stat-sub">出发前记得全部打勾</div>
      </div>
    `;

    $("#overviewAlerts").innerHTML = DATA.alerts.map((a) => `
      <div class="alert-item ${a.level}">
        <div class="alert-title">${escapeHtml(a.title)}</div>
        <div class="alert-desc">${escapeHtml(a.desc)}</div>
      </div>
    `).join("");

    $("#overviewSchedule").innerHTML = DATA.days.map((d) => {
      const hotel = DATA.bookings.find((b) => b.id === d.hotelId);
      return `
        <div class="mini-day" data-open-day="${d.day}">
          <span class="mini-dot" style="background:${d.color}"></span>
          <div class="mini-day-body">
            <div class="mini-day-top">
              <span>D${d.day} · ${escapeHtml(d.label)}</span>
              <span class="muted-text">${escapeHtml(d.driveTime)}</span>
            </div>
            <div class="mini-day-sub">${escapeHtml(d.shortTitle)}${hotel ? ` · 住 ${escapeHtml(hotel.title.split("（")[0])}` : ""}</div>
          </div>
        </div>
      `;
    }).join("");

    const quickCodes = DATA.quickCodes || [];
    $("#overviewQuickCodes").innerHTML = quickCodes.map((c) => `
      <div class="code-tile" data-copy="${escapeHtml(c.val)}" data-label="${escapeHtml(c.label)}">
        <div>
          <div class="code-tile-label">${escapeHtml(c.label)}</div>
          <div class="code-tile-val">${escapeHtml(c.val)}</div>
        </div>
        <span class="copy-tag">复制</span>
      </div>
    `).join("");
  }

  // ---------------- TAB 2: ITINERARY & MAP ----------------
  function setMapMode(mode) {
    state.mapMode = mode;
    saveState();
    const isInt = mode === "interactive";
    $("#btnInteractiveMap").classList.toggle("active", isInt);
    $("#btnStaticMap").classList.toggle("active", !isInt);
    $("#interactiveMapWrap").classList.toggle("hidden", !isInt);
    $("#staticMapWrap").classList.toggle("hidden", isInt);
    if (isInt) {
      setTimeout(() => {
        initOrUpdateMap();
        if (leafletMap) leafletMap.invalidateSize();
      }, 50);
    }
  }

  function initOrUpdateMap() {
    if (state.mapMode !== "interactive") return;
    if (typeof window.L === "undefined") {
      // Offline without Leaflet CDN cached: automatically show static map
      $("#mapOfflineNotice").classList.remove("hidden");
      setMapMode("static");
      return;
    }

    if (!leafletMap) {
      leafletMap = L.map("leafletMap", { scrollWheelZoom: false }).setView([36.45, -113.2], 7);
      L.tileLayer("https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png", {
        maxZoom: 18,
        attribution: "&copy; OpenStreetMap &copy; CARTO"
      }).addTo(leafletMap);
    }

    mapLayers.forEach((l) => leafletMap.removeLayer(l));
    mapLayers = [];

    const allBounds = [];

    // Draw all 6 days' Southwest road segments (exclude Boston airport coordinate from map polyline)
    DATA.days.forEach((day) => {
      const roadStops = day.stops.filter((s) => s.coords && s.coords[1] < -100);
      if (roadStops.length === 0) return;

      const isSelected = day.day === state.selectedDay;
      const latlngs = roadStops.map((s) => s.coords);

      // Connect from previous day's last road stop for continuous loop
      if (day.day > 1) {
        const prevStops = DATA.days[day.day - 2].stops.filter((s) => s.coords && s.coords[1] < -100);
        if (prevStops.length) {
          latlngs.unshift(prevStops[prevStops.length - 1].coords);
        }
      }

      const poly = L.polyline(latlngs, {
        color: day.color,
        weight: isSelected ? 5 : 3,
        opacity: isSelected ? 0.95 : 0.45,
        dashArray: isSelected ? null : "6 6"
      }).addTo(leafletMap);
      mapLayers.push(poly);

      roadStops.forEach((stop, idx) => {
        allBounds.push(stop.coords);
        const marker = L.circleMarker(stop.coords, {
          radius: isSelected ? 8 : 5,
          color: "#ffffff",
          weight: 2,
          fillColor: day.color,
          fillOpacity: isSelected ? 1 : 0.65
        }).addTo(leafletMap);

        const links = mapLinks(stop.address, stop.coords);
        marker.bindPopup(`
          <div style="font-family:var(--font);min-width:180px;">
            <div style="font-size:11px;color:#666;font-weight:700;">D${day.day} · ${escapeHtml(stop.time)}</div>
            <div style="font-weight:700;margin:2px 0 4px;">${escapeHtml(stop.title)}</div>
            <div style="font-size:12px;color:#555;margin-bottom:8px;">${escapeHtml(stop.address)}</div>
            <div style="display:flex;gap:8px;">
              <a href="${links.apple}" target="_blank" rel="noopener" style="color:#B84A32;font-weight:700;">Apple 地图</a>
              <a href="${links.google}" target="_blank" rel="noopener" style="color:#2E7D6B;font-weight:700;">Google 地图</a>
            </div>
          </div>
        `);
        mapLayers.push(marker);
        if (isSelected && idx === 0) {
          // keep selected day visible
        }
      });
    });

    const selectedRoadCoords = DATA.days[state.selectedDay - 1].stops
      .filter((s) => s.coords && s.coords[1] < -100)
      .map((s) => s.coords);

    if (selectedRoadCoords.length >= 2) {
      leafletMap.fitBounds(selectedRoadCoords, { padding: [36, 36], maxZoom: 10 });
    } else if (allBounds.length) {
      leafletMap.fitBounds(allBounds, { padding: [26, 26] });
    }
  }

  function renderItinerary() {
    $("#dayPills").innerHTML = DATA.days.map((d) => `
      <button class="day-pill ${d.day === state.selectedDay ? "active" : ""}" data-day="${d.day}" type="button">
        <span class="day-pill-dot" style="background:${d.color}"></span>
        <span>D${d.day} · ${escapeHtml(d.label)}</span>
      </button>
    `).join("");

    const day = DATA.days[state.selectedDay - 1];
    const hotel = DATA.bookings.find((b) => b.id === day.hotelId);

    $("#dayDetailContainer").innerHTML = `
      <div class="card">
        <div class="card-header">
          <div>
            <h2>Day ${day.day} · ${escapeHtml(day.label)} — ${escapeHtml(day.shortTitle)}</h2>
            <p class="muted-text">${escapeHtml(day.from)} → ${escapeHtml(day.to)}</p>
          </div>
          <span class="badge" style="background:${day.color};color:#fff;">${escapeHtml(day.timezone)}</span>
        </div>

        <div class="day-meta-strip">
          <span class="meta-chip">🛣️ ${escapeHtml(day.driveDistance)}</span>
          <span class="meta-chip">⏱️ 车程 ${escapeHtml(day.driveTime)}</span>
          <span class="meta-chip">🌅 日出 ${escapeHtml(day.sunrise)}</span>
          <span class="meta-chip">🌇 日落 ${escapeHtml(day.sunset)}</span>
          ${hotel ? `<span class="meta-chip">🏨 宿 ${escapeHtml(hotel.title.split("（")[0])}</span>` : ""}
        </div>

        <div class="tz-banner">🕒 <strong>时区提醒：</strong>${escapeHtml(day.timezoneNote)}</div>

        <div class="timeline">
          ${day.stops.map((s) => {
            const done = !!state.checkedStops[s.id];
            const links = mapLinks(s.address, s.coords);
            return `
              <div class="stop-card ${done ? "done" : ""}">
                <input class="stop-check" type="checkbox" data-stop-id="${s.id}" ${done ? "checked" : ""} aria-label="标记已完成" />
                <div class="stop-body">
                  <div class="stop-top">
                    <span class="stop-time">${escapeHtml(s.time)}</span>
                    <span class="stop-title">${escapeHtml(s.title)}</span>
                  </div>
                  <div class="muted-text">📍 ${escapeHtml(s.address)}</div>
                  <p class="stop-note">${escapeHtml(s.note)}</p>
                  <div class="stop-actions">
                    <a class="action-link" href="${links.apple}" target="_blank" rel="noopener">🧭 Apple 地图</a>
                    <a class="action-link" href="${links.google}" target="_blank" rel="noopener">📍 Google 地图</a>
                    ${s.bookingId ? `<button class="action-link" type="button" data-open-booking="${s.bookingId}">🎫 查看凭证</button>` : ""}
                  </div>
                </div>
              </div>
            `;
          }).join("")}
        </div>

        <div class="day-notes-box">
          <label class="muted-text" for="dayNoteInput" style="display:block;margin-bottom:6px;font-weight:600;">📝 当天随手记（餐厅、停车位、临时调整，自动保存）</label>
          <textarea id="dayNoteInput" data-day="${day.day}" placeholder="例如：明天去布莱斯前记得在酒店装满热水…">${escapeHtml(state.dayNotes[day.day] || "")}</textarea>
        </div>
      </div>
    `;

    initOrUpdateMap();
  }

  // ---------------- TAB 3: BOOKINGS ----------------
  function renderBookings() {
    const f = state.bookingFilter;
    const filtered = DATA.bookings.filter((b) => f === "all" || b.category === f);
    const totalBooked = DATA.bookings.reduce((s, b) => s + b.totalCost, 0);
    const totalDue = DATA.bookings.reduce((s, b) => s + b.dueAmount, 0);

    $("#bookingSummaryPill").textContent = `全部预订总计 ${fmtUSD(totalBooked)} · 现场待付 ${fmtUSD(totalDue)}`;
    $$("#bookingFilters .chip").forEach((c) => c.classList.toggle("active", c.dataset.filter === f));

    $("#bookingsList").innerHTML = filtered.map((b) => {
      const links = mapLinks(b.address, b.coords);
      const statusBadge = b.dueAmount > 0 ? "badge-warn" : "badge-pine";
      return `
        <article class="booking-card" id="booking-${b.id}">
          <div class="booking-head">
            <div>
              <h3 class="booking-title">${escapeHtml(b.title)}</h3>
              <p class="booking-sub">${escapeHtml(b.subtitle)}</p>
              <p class="booking-sub">${escapeHtml(b.provider)}</p>
            </div>
            <span class="badge ${statusBadge}">${escapeHtml(b.status)}</span>
          </div>

          <div class="codes-strip">
            ${b.codes.map((c) => `
              <div class="code-pill" data-copy="${escapeHtml(c.value)}" data-label="${escapeHtml(c.label)}">
                <div>
                  <span class="code-pill-lbl">${escapeHtml(c.label)}</span>
                  <span class="code-pill-val">${escapeHtml(c.value)}</span>
                </div>
                <span class="copy-tag">复制</span>
              </div>
            `).join("")}
          </div>

          <ul class="booking-highlights">
            ${b.highlights.map((h) => `<li>${escapeHtml(h)}</li>`).join("")}
          </ul>

          <div class="booking-foot">
            <div class="booking-cost">
              ${b.totalCost > 0 ? `<strong>${fmtUSD(b.totalCost)}</strong> · ` : ""}${escapeHtml(b.costNote)}
            </div>
            <div class="stop-actions">
              <a class="action-link" href="${links.apple}" target="_blank" rel="noopener">🧭 导航</a>
              <a class="action-link" href="${links.google}" target="_blank" rel="noopener">Google</a>
              ${b.phone ? `<a class="action-link" href="tel:${escapeHtml(b.phone)}">📞 拨号</a>` : ""}
            </div>
          </div>
        </article>
      `;
    }).join("");
  }

  // ---------------- TAB 4: BUDGET ----------------
  function computeTotals() {
    let total = 0, paid = 0, due = 0, booked = 0, road = 0;
    const byCat = {};
    const byDate = {};

    Object.keys(DATA.expenseCategories).forEach((k) => (byCat[k] = 0));

    state.expenses.forEach((e) => {
      const amt = Number(e.amount) || 0;
      total += amt;
      if (e.paid) paid += amt;
      else due += amt;
      if (e.isBooked) booked += amt;
      else road += amt;
      byCat[e.category] = (byCat[e.category] || 0) + amt;
      byDate[e.date] = (byDate[e.date] || 0) + amt;
    });

    return { total, paid, due, booked, road, byCat, byDate };
  }

  function renderBudget() {
    const totals = computeTotals();
    const target = Number(state.budgetTarget) || 2500;
    const pct = Math.min(100, (totals.total / target) * 100);
    const remaining = target - totals.total;

    $("#budgetTotalSpent").textContent = fmtUSD(totals.total);
    $("#editBudgetBtn").textContent = fmtUSD(target).replace(".00", "");
    $("#budgetPerPerson").textContent = fmtUSD(totals.total / 6);
    $("#budgetPaidTotal").textContent = fmtUSD(totals.paid);
    $("#budgetDueTotal").textContent = fmtUSD(totals.due);
    $("#budgetProgressBar").style.width = `${pct.toFixed(1)}%`;

    $("#budgetRemainingText").textContent = remaining >= 0
      ? `距目标预算还剩 ${fmtUSD(remaining)}（已用 ${pct.toFixed(0)}%）`
      : `已超出目标预算 ${fmtUSD(Math.abs(remaining))}`;

    $("#roadSpendSummaryText").textContent = `行前预订 ${fmtUSD(totals.booked)} ｜ 路上新增 ${fmtUSD(totals.road)}`;

    // Presets & dynamic payer options
    const payerSel = $("#expPayer");
    if (payerSel && payerSel.options.length === 0) {
      const payers = [...(DATA.meta.travelers || []), "一起"];
      payerSel.innerHTML = payers.map((p) => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join("");
    }
    $("#quickPresets").innerHTML = DATA.quickExpensePresets.map((p, idx) => `
      <button class="preset-btn" type="button" data-preset="${idx}">+ ${escapeHtml(p.title)} ($${p.amount})</button>
    `).join("");

    // Category Breakdown
    $("#categoryBreakdown").innerHTML = Object.entries(DATA.expenseCategories).map(([key, info]) => {
      const val = totals.byCat[key] || 0;
      const share = totals.total > 0 ? (val / totals.total) * 100 : 0;
      return `
        <div class="cat-row">
          <div class="cat-row-top">
            <span>${info.icon} ${info.label}</span>
            <span><strong>${fmtUSD(val)}</strong> <span class="muted-text">(${share.toFixed(0)}%)</span></span>
          </div>
          <div class="cat-track">
            <div class="cat-fill" style="width:${share.toFixed(1)}%;background:${info.color}"></div>
          </div>
        </div>
      `;
    }).join("");

    const roadHint = Math.max(0, target - totals.booked);
    $("#aaBox").innerHTML = `
      <div><strong>🧳 共同账本小计：</strong></div>
      <div style="margin-top:4px;">行前固定预订 <strong>${fmtUSD(totals.booked)}</strong> ｜ 路上已记新增 <strong>${fmtUSD(totals.road)}</strong></div>
      <div style="margin-top:4px;color:var(--pine);font-weight:700;">留给路上吃喝加油玩的预算空间：${fmtUSD(Math.max(0, roadHint - totals.road))}（按总预算 ${fmtUSD(target)} 算）</div>
    `;

    // Expense list
    const ef = state.expenseFilter;
    $$("#expenseFilters .chip").forEach((c) => c.classList.toggle("active", c.dataset.efilter === ef));

    const list = state.expenses
      .filter((e) => {
        if (ef === "unpaid") return !e.paid;
        if (ef === "road") return !e.isBooked;
        if (ef === "booked") return !!e.isBooked;
        return true;
      })
      .sort((a, b) => a.date.localeCompare(b.date));

    if (list.length === 0) {
      $("#expensesList").innerHTML = `<p class="muted-text" style="padding:12px 0;">当前筛选下暂无账单记录。</p>`;
      return;
    }

    $("#expensesList").innerHTML = list.map((e) => {
      const cat = DATA.expenseCategories[e.category] || DATA.expenseCategories.other;
      return `
        <div class="expense-row">
          <div class="expense-left">
            <div class="expense-ico">${cat.icon}</div>
            <div>
              <div class="expense-title">${escapeHtml(e.title)}</div>
              <div class="expense-meta">${escapeHtml(e.date)} · ${escapeHtml(cat.label)} · 付款: ${escapeHtml(e.payer)}${e.note ? ` · ${escapeHtml(e.note)}` : ""}</div>
            </div>
          </div>
          <div class="expense-right">
            <span class="expense-amt">${fmtUSD(e.amount)}</span>
            <button class="paid-toggle ${e.paid ? "is-paid" : "is-due"}" type="button" data-toggle-paid="${e.id}">
              ${e.paid ? "已付" : "现场付"}
            </button>
            <button class="del-btn" type="button" data-del-exp="${e.id}" title="删除此条">✕</button>
          </div>
        </div>
      `;
    }).join("");
  }

  // ---------------- TAB 5: CHECKLIST & TOOLS ----------------
  function renderTools() {
    const doneCount = state.checklist.filter((c) => c.done).length;
    $("#checklistProgress").textContent = `${doneCount} / ${state.checklist.length}`;

    const groups = {};
    state.checklist.forEach((item) => {
      const g = item.group || "自定义清单";
      if (!groups[g]) groups[g] = [];
      groups[g].push(item);
    });

    $("#checklistGroups").innerHTML = Object.entries(groups).map(([g, items]) => `
      <div>
        <div class="chk-group-title">${escapeHtml(g)}</div>
        ${items.map((item) => `
          <label class="chk-item ${item.done ? "done" : ""}">
            <input type="checkbox" data-chk-id="${item.id}" ${item.done ? "checked" : ""} />
            <span>${escapeHtml(item.text)}</span>
            <button class="del-btn" type="button" data-del-chk="${item.id}" title="删除">✕</button>
          </label>
        `).join("")}
      </div>
    `).join("");

    $("#timezoneTable").innerHTML = DATA.referenceInfo.timezones.map((t) => `
      <div class="info-row">
        <div>
          <strong>${escapeHtml(t.region)}</strong>
          <span class="muted-text">${escapeHtml(t.note)}</span>
        </div>
        <div class="info-row-right">
          <strong>${escapeHtml(t.zone)}</strong>
          <span class="muted-text">${escapeHtml(t.diffVsVegas)}</span>
        </div>
      </div>
    `).join("");

    $("#weatherTable").innerHTML = DATA.referenceInfo.weather.map((w) => `
      <div class="info-row">
        <div>
          <strong>${escapeHtml(w.place)}</strong>
          <span class="muted-text">${escapeHtml(w.tip)}</span>
        </div>
        <div class="info-row-right">
          <strong>${escapeHtml(w.temp)}</strong>
          <span class="muted-text">海拔 ${escapeHtml(w.elev)}</span>
        </div>
      </div>
    `).join("");

    $("#contactsList").innerHTML = DATA.referenceInfo.contacts.map((c) => `
      <a class="contact-link" href="tel:${escapeHtml(c.phone)}">
        <span>${escapeHtml(c.name)}</span>
        <span class="contact-phone">📞 ${escapeHtml(c.phone)}</span>
      </a>
    `).join("");
  }

  // ---------------- EVENTS ----------------
  function bindEvents() {
    if (eventsBound) return;
    eventsBound = true;

    $("#lockBtn").addEventListener("click", () => {
      try { localStorage.removeItem(PASS_KEY); } catch {}
      DATA = null;
      $("#appShell").classList.add("hidden");
      $("#lockScreen").classList.remove("hidden");
      $("#passphraseInput").value = "";
      $("#lockError").classList.add("hidden");
      $("#passphraseInput").focus();
    });

    $("#themeToggle").addEventListener("click", () => {
      state.theme = state.theme === "dark" ? "light" : "dark";
      saveState();
      applyTheme();
    });

    $$(".nav-btn, .mnav-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    $("#btnInteractiveMap").addEventListener("click", () => setMapMode("interactive"));
    $("#btnStaticMap").addEventListener("click", () => setMapMode("static"));

    document.addEventListener("click", (e) => {
      const jump = e.target.closest("[data-jump]");
      if (jump) {
        switchTab(jump.dataset.jump);
        return;
      }

      const openDay = e.target.closest("[data-open-day]");
      if (openDay) {
        state.selectedDay = Number(openDay.dataset.openDay);
        saveState();
        renderItinerary();
        switchTab("itinerary");
        return;
      }

      const dayPill = e.target.closest("[data-day]");
      if (dayPill && dayPill.classList.contains("day-pill")) {
        state.selectedDay = Number(dayPill.dataset.day);
        saveState();
        renderItinerary();
        return;
      }

      const copyEl = e.target.closest("[data-copy]");
      if (copyEl) {
        copyText(copyEl.dataset.copy, copyEl.dataset.label || "内容");
        return;
      }

      const openBooking = e.target.closest("[data-open-booking]");
      if (openBooking) {
        state.bookingFilter = "all";
        saveState();
        renderBookings();
        switchTab("bookings");
        setTimeout(() => {
          const card = document.getElementById("booking-" + openBooking.dataset.openBooking);
          if (card) {
            card.scrollIntoView({ behavior: "smooth", block: "center" });
            card.style.outline = "2px solid var(--accent)";
            setTimeout(() => (card.style.outline = ""), 1600);
          }
        }, 120);
        return;
      }

      const bFilter = e.target.closest("#bookingFilters .chip");
      if (bFilter) {
        state.bookingFilter = bFilter.dataset.filter;
        saveState();
        renderBookings();
        return;
      }

      const eFilter = e.target.closest("#expenseFilters .chip");
      if (eFilter) {
        state.expenseFilter = eFilter.dataset.efilter;
        saveState();
        renderBudget();
        return;
      }

      const presetBtn = e.target.closest("[data-preset]");
      if (presetBtn) {
        const p = DATA.quickExpensePresets[Number(presetBtn.dataset.preset)];
        if (p) {
          $("#expTitle").value = p.title;
          $("#expCategory").value = p.category;
          $("#expAmount").value = p.amount;
          $("#expAmount").focus();
        }
        return;
      }

      const togglePaid = e.target.closest("[data-toggle-paid]");
      if (togglePaid) {
        const id = togglePaid.dataset.togglePaid;
        const exp = state.expenses.find((x) => x.id === id);
        if (exp) {
          exp.paid = !exp.paid;
          saveState();
          renderBudget();
          renderOverview();
          showToast(exp.paid ? `已标记「${exp.title}」为已支付` : `已标记「${exp.title}」为现场待付`);
        }
        return;
      }

      const delExp = e.target.closest("[data-del-exp]");
      if (delExp) {
        const id = delExp.dataset.delExp;
        const exp = state.expenses.find((x) => x.id === id);
        if (exp && confirm(`确定删除账单「${exp.title}」(${fmtUSD(exp.amount)}) 吗？`)) {
          state.expenses = state.expenses.filter((x) => x.id !== id);
          saveState();
          renderBudget();
          renderOverview();
          showToast("已删除账单");
        }
        return;
      }

      const delChk = e.target.closest("[data-del-chk]");
      if (delChk) {
        e.preventDefault();
        const id = delChk.dataset.delChk;
        state.checklist = state.checklist.filter((x) => x.id !== id);
        saveState();
        renderTools();
        renderOverview();
        return;
      }
    });

    document.addEventListener("change", (e) => {
      if (e.target.matches(".stop-check")) {
        const sid = e.target.dataset.stopId;
        state.checkedStops[sid] = e.target.checked;
        saveState();
        e.target.closest(".stop-card").classList.toggle("done", e.target.checked);
      }
      if (e.target.matches("[data-chk-id]")) {
        const cid = e.target.dataset.chkId;
        const item = state.checklist.find((x) => x.id === cid);
        if (item) {
          item.done = e.target.checked;
          saveState();
          renderTools();
          renderOverview();
        }
      }
    });

    document.addEventListener("input", (e) => {
      if (e.target.id === "dayNoteInput") {
        state.dayNotes[e.target.dataset.day] = e.target.value;
        saveState();
      }
    });

    $("#editBudgetBtn").addEventListener("click", () => {
      const next = prompt("设置两人总目标预算（USD）：", String(state.budgetTarget));
      if (next !== null) {
        const val = parseFloat(next);
        if (!isNaN(val) && val > 0) {
          state.budgetTarget = val;
          saveState();
          renderBudget();
          showToast(`目标预算已更新为 ${fmtUSD(val)}`);
        }
      }
    });

    $("#expenseForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const amount = parseFloat($("#expAmount").value);
      const title = $("#expTitle").value.trim();
      if (!title || isNaN(amount) || amount <= 0) return;

      state.expenses.push({
        id: "exp-" + Date.now(),
        date: $("#expDate").value,
        category: $("#expCategory").value,
        title,
        amount,
        payer: $("#expPayer").value,
        paid: $("#expPaid").value === "true",
        isBooked: false,
        note: $("#expNote").value.trim()
      });
      saveState();
      e.target.reset();
      renderBudget();
      renderOverview();
      showToast(`已记账：${title} (${fmtUSD(amount)})`);
    });

    $("#checklistForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const txt = $("#newCheckItem").value.trim();
      if (!txt) return;
      state.checklist.push({
        id: "chk-" + Date.now(),
        group: "自定义清单",
        text: txt,
        done: false
      });
      saveState();
      $("#newCheckItem").value = "";
      renderTools();
      renderOverview();
      showToast("已加入清单");
    });

    $("#exportJsonBtn").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `us-west-2026-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      showToast("已导出 JSON 备份");
    });

    $("#exportCsvBtn").addEventListener("click", () => {
      const header = ["Date", "Category", "Title", "Amount_USD", "Payer", "Paid", "Booked", "Note"];
      const rows = state.expenses.map((e) => [
        e.date,
        e.category,
        `"${String(e.title).replace(/"/g, '""')}"`,
        Number(e.amount).toFixed(2),
        e.payer,
        e.paid ? "Yes" : "No",
        e.isBooked ? "Booked" : "Road",
        `"${String(e.note || "").replace(/"/g, '""')}"`
      ]);
      const csv = "\uFEFF" + [header.join(","), ...rows.map((r) => r.join(","))].join("\n");
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `us-west-2026-expenses-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      showToast("已导出 CSV 账单");
    });

    $("#importJsonInput").addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const imported = JSON.parse(reader.result);
          if (!Array.isArray(imported.expenses)) throw new Error("invalid");
          state = { ...defaultState(), ...imported };
          saveState();
          renderAll();
          showToast("已成功恢复备份数据！");
        } catch {
          showToast("备份文件格式不正确");
        }
      };
      reader.readAsText(file);
      e.target.value = "";
    });
  }

  function renderAll() {
    applyTheme();
    renderOverview();
    setMapMode(state.mapMode);
    renderItinerary();
    renderBookings();
    renderBudget();
    renderTools();
    switchTab(state.activeTab);
  }

  function launchApp(decryptedData) {
    DATA = decryptedData;
    state = loadState();
    $("#lockScreen").classList.add("hidden");
    $("#appShell").classList.remove("hidden");
    bindEvents();
    renderAll();
  }

  async function bootstrap() {
    // Register offline service worker
    if ("serviceWorker" in navigator) {
      window.addEventListener("load", () => {
        navigator.serviceWorker.register("./sw.js").catch(() => {});
      });
    }

    try {
      const res = await fetch("./data.enc.json");
      if (!res.ok) throw new Error("fetch failed");
      encPayload = await res.json();
    } catch {
      $("#lockError").textContent = "无法加载加密行程数据，请检查网络或刷新重试。";
      $("#lockError").classList.remove("hidden");
      return;
    }

    // Auto-unlock if passphrase was remembered on this device
    let savedPass = null;
    try { savedPass = localStorage.getItem(PASS_KEY); } catch {}
    if (savedPass) {
      try {
        const decrypted = await decryptPayload(encPayload, savedPass);
        launchApp(decrypted);
        return;
      } catch {
        try { localStorage.removeItem(PASS_KEY); } catch {}
      }
    }

    $("#unlockForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const input = $("#passphraseInput").value.trim();
      const btn = $("#unlockBtn");
      const errEl = $("#lockError");
      if (!input) return;

      btn.disabled = true;
      btn.textContent = "解密中…";
      errEl.classList.add("hidden");

      try {
        const decrypted = await decryptPayload(encPayload, input);
        if ($("#rememberPassCheck").checked) {
          try { localStorage.setItem(PASS_KEY, input); } catch {}
        }
        launchApp(decrypted);
      } catch (err) {
        errEl.textContent = err && err.message === "SECURE_CONTEXT_REQUIRED"
          ? "当前浏览器非 HTTPS 环境无法解密，请通过 GitHub Pages HTTPS 链接或 localhost 打开。"
          : "口令不正确，请再试一次。";
        errEl.classList.remove("hidden");
        $("#passphraseInput").select();
      } finally {
        btn.disabled = false;
        btn.textContent = "解锁行程";
      }
    });
  }

  bootstrap();
})();
