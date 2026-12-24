// One-Tap Reporter - app.js

// =============================================================
// DATA CONFIGURATION
// =============================================================
const units = [
    "Unit1", "Unit2", "Unit3A", "Unit3B", "Unit5", "Unit6", "Unit7",
    "Unit8", "Unit9", "Unit10", "Unit11", "Unit12A", "Unit12B",
    "Unit14", "Unit15", "Unit16", "Unit17", "Unit18", "Unit19"
];

const assignments = {
    "IADECCO": ["Unit1", "Unit8", "Unit9", "Unit10", "Unit11", "Unit14", "Unit15"],
    "YAMATO": ["Unit2", "Unit3A", "Unit12A", "Unit12B", "Unit16", "Unit17", "Unit18", "Unit19"],
    "INTI INDAH": ["Unit3B", "Unit5", "Unit6", "Unit7"]
};

const STORAGE_KEY = "construction_log_data";
const DB_NAME = "ConstructionLogDB";
const DB_VERSION = 2;
const DB_STORE = "reports";
const IMG_STORE = "images";

// =============================================================
// STATE
// =============================================================
let currentReport = {};
let selectedUnit = null;
let currentTaskList = [];
let selectedPhotoFloor = null;
let cameraStream = null;
let cameraStarting = false; // synchronous in-flight guard so a double-tap can't start two streams
let pendingOptions = new Set();
let pendingTaskName = "";
let pendingTaskCategory = "";
let cameraDevices = [];
let currentDeviceIndex = 0;
let normalCameraIndex = -1;
let wideCameraIndex = -1;
let isWideActive = false;
let currentFacingMode = "environment";
let isFlashOn = false;
// Camera zoom. `camZoomSupported` means the active track exposes a real `zoom`
// capability (most modern Android). When it doesn't (e.g. iOS Safari), we fall
// back to digital zoom: scale the preview with CSS and centre-crop on capture.
let camZoomSupported = false;
let camZoomMin = 1, camZoomMax = 1, camZoomStep = 0.1, camZoomCurrent = 1, camZoomInitial = 1;
let camDigitalZoom = 1;            // 1..CAM_DIGITAL_MAX when track zoom is unavailable
const CAM_DIGITAL_MAX = 5;
let _pinchStartDist = 0, _pinchStartZoom = 1;
let _camZoomListenersBound = false;
let yesterdayReport = null; // { date, data } — text-only snapshot
let overtimeData = {};  // { "IADECCO": "◯"|"×", "YAMATO": "◯"|"×", "INTI INDAH": "◯"|"×" }
// The calendar day that currentReport's data belongs to. Saves are stamped with
// THIS day (not the wall-clock at save time), so a save that fires after midnight
// can't relabel yesterday's data as today's. Set on every load/rollover.
let currentReportDate = null;

// Cache: photoId → { url, blob }. Each saved image gets exactly one Object URL
// for its entire lifetime, so re-renders don't re-fetch from IndexedDB and
// don't churn URLs (which would otherwise pile up or get prematurely revoked
// by a concurrent render).
const photoUrlCache = new Map();

// Cache decoded Blobs for legacy inline data-URL photos (keyed by the data-URL
// string) so report renders don't re-decode the same photo every time.
const _stringBlobCache = new Map();

async function getPhotoUrl(photoId) {
    const cached = photoUrlCache.get(photoId);
    if (cached) return cached;
    // getImageFromDB now returns a detached, memory-only Blob (see comment
    // there). No further detach work needed here.
    const blob = await getImageFromDB(photoId);
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    // `shareBlob` is populated lazily in the background — see below. It is a
    // resized variant of `blob` intended for navigator.share, where the
    // payload size matters. If still null when the user shares, callers fall
    // back to the original blob.
    const entry = { url, blob, shareBlob: null };
    photoUrlCache.set(photoId, entry);

    // Kick off a background resize so navigator.share() can use a smaller
    // payload later without async work in the click handler. We do NOT await
    // this — render proceeds with the original blob immediately.
    resizeBlobForShare(blob, 1024).then(small => {
        // Skip if this photo was evicted/replaced while the resize was running,
        // so we don't write onto a detached cache entry (wasted work).
        if (photoUrlCache.get(photoId) === entry) entry.shareBlob = small;
    }).catch(e => {
        console.warn('share resize failed; will use original blob:', e);
    });

    return entry;
}

// Resize a JPEG blob to maxWidth (preserving aspect ratio) while keeping
// JPEG quality at 0.75. Visual quality on a phone screen is preserved; the
// byte size drops because there are fewer pixels to encode. Returns the
// original blob if it's already smaller than maxWidth, so we never upscale.
function resizeBlobForShare(blob, maxWidth) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
            try {
                if (img.naturalWidth <= maxWidth) {
                    URL.revokeObjectURL(url);
                    resolve(blob); // already small enough — no re-encode needed
                    return;
                }
                const ratio = maxWidth / img.naturalWidth;
                const w = Math.round(img.naturalWidth * ratio);
                const h = Math.round(img.naturalHeight * ratio);
                const canvas = document.createElement('canvas');
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, w, h);
                URL.revokeObjectURL(url);
                canvas.toBlob(
                    b => b ? resolve(b) : reject(new Error('toBlob returned null')),
                    'image/jpeg',
                    0.75
                );
            } catch (e) {
                URL.revokeObjectURL(url);
                reject(e);
            }
        };
        img.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error('image load failed'));
        };
        img.src = url;
    });
}

function evictPhotoUrl(photoId) {
    const entry = photoUrlCache.get(photoId);
    if (entry) {
        try { URL.revokeObjectURL(entry.url); } catch (_) { }
        photoUrlCache.delete(photoId);
    }
}

function clearPhotoUrlCache() {
    for (const entry of photoUrlCache.values()) {
        try { URL.revokeObjectURL(entry.url); } catch (_) { }
    }
    photoUrlCache.clear();
}

// Synchronously decode a data: URL into a Blob. Used for legacy inline photos —
// the previous code fetched the URL and swallowed failures, which could silently
// drop a photo from shares. Decoding directly is reliable and fetch-free.
function dataURLToBlob(dataUrl) {
    const comma = dataUrl.indexOf(',');
    if (comma < 0) throw new Error('malformed data URL');
    const header = dataUrl.slice(0, comma);
    const body = dataUrl.slice(comma + 1);
    const mimeMatch = header.match(/^data:([^;,]+)/);
    const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
    const binary = /;base64/i.test(header) ? atob(body) : decodeURIComponent(body);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
}

function getDateKey(d) {
    d = d || new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

// Does a report hold ANY real content (a task or a photo on any unit)? Used to
// avoid rolling an EMPTY today over a real yesterday, which would destroy it.
function hasReportContent(report) {
    if (!report) return false;
    for (const contractor of Object.keys(report)) {
        const cdata = report[contractor];
        if (!cdata) continue;
        for (const unit of Object.keys(cdata)) {
            const u = cdata[unit];
            if (!u) continue;
            if ((Array.isArray(u.tasks) && u.tasks.length > 0) ||
                (Array.isArray(u.photos) && u.photos.length > 0)) return true;
        }
    }
    return false;
}

function stripPhotos(data) {
    const copy = {};
    if (!data) return copy;
    for (const contractor of Object.keys(data)) {
        copy[contractor] = {};
        for (const unit of Object.keys(data[contractor])) {
            copy[contractor][unit] = {
                tasks: (data[contractor][unit] && data[contractor][unit].tasks) ? data[contractor][unit].tasks : [],
                photos: []
            };
        }
    }
    return copy;
}

async function clearAllStoredImages() {
    // Cached Object URLs reference the same Blobs we're about to wipe — revoke
    // them in lockstep so the cache doesn't hand out stale URLs afterwards.
    clearPhotoUrlCache();
    try {
        const db = await openDB();
        const tx = db.transaction(IMG_STORE, "readwrite");
        tx.objectStore(IMG_STORE).clear();
        await new Promise((resolve, reject) => {
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
        });
        db.close();
    } catch (e) {
        console.error("Image cleanup failed:", e);
    }
}

// =============================================================
// INIT
// =============================================================
document.addEventListener("DOMContentLoaded", async () => {
    // Pin the initial history entry at depth 0 so the back-gesture math has a
    // stable base. (Forward navigation after fully closing overlays is not
    // re-opened — the app simply stays on the grid, which is harmless.)
    try { history.replaceState({ depth: 0 }, '', ''); } catch (_) { }
    await loadLocalData();
    initGrid();
    renderAllReports();
    renderShareDiag();
});

function initGrid() {
    const grid = document.getElementById("unit-grid");
    grid.innerHTML = "";
    units.forEach(unit => {
        const contractor = getContractor(unit);
        const btn = document.createElement("button");
        btn.className = "unit-btn";
        btn.innerHTML = `<strong>${unit}</strong> <span>${contractor === "Unassigned" ? "" : contractor.substring(0, 3)}</span>`;
        btn.style.backgroundColor = getContractorColor(contractor);
        btn.onclick = () => openInput(unit, contractor);
        grid.appendChild(btn);
    });
}

function getContractor(unit) {
    for (const [contractor, unitList] of Object.entries(assignments)) {
        if (unitList.includes(unit)) return contractor;
    }
    return "Unassigned";
}

function getContractorColor(contractor) {
    switch (contractor) {
        case "IADECCO": return "var(--color-iadecco)";
        case "YAMATO": return "var(--color-yamato)";
        case "INTI INDAH": return "var(--color-initi)";
        default: return "var(--color-unassigned)";
    }
}

// =============================================================
// NAVIGATION / HISTORY (back-button & swipe-back support)
// =============================================================
// Every time the user opens a full-screen overlay (input section, camera,
// task option modal) we push a history entry so the browser's back gesture
// closes that overlay instead of leaving the app. Our own close buttons
// route through navBack() so the history stack and the visible UI stay in
// sync.
//
// navStack mirrors what's currently open, from bottom to top:
//   []                          → main grid (no overlay)
//   ['input']                   → input section open
//   ['input', 'camera']         → input section + camera overlay on top
//   ['input', 'modal']          → input section + task-option modal on top
const navStack = [];

function navPush(layer) {
    navStack.push(layer);
    try { history.pushState({ layer, depth: navStack.length }, '', ''); } catch (_) { }
}

// User-initiated close. Triggers popstate, which runs the actual UI cleanup.
function navBack() {
    if (navStack.length === 0) return;
    try { history.back(); } catch (_) {
        // If history.back() fails, fall back to direct close so the UI
        // doesn't get stuck.
        const layer = navStack.pop();
        closeLayerUI(layer);
    }
}

window.addEventListener('popstate', (e) => {
    const targetDepth = (e && e.state && typeof e.state.depth === 'number') ? e.state.depth : 0;
    while (navStack.length > targetDepth) {
        const layer = navStack.pop();
        try { closeLayerUI(layer); } catch (err) { console.warn('close layer error:', err); }
    }
});

function closeLayerUI(layer) {
    if (layer === 'modal') closeModalUI();
    else if (layer === 'camera') closeCameraUI();
    else if (layer === 'input') closeInputUI();
}

// =============================================================
// UI
// =============================================================
function openInput(unit, contractor) {
    selectedUnit = unit;
    selectedPhotoFloor = null;

    if (currentReport[contractor] && currentReport[contractor][unit]) {
        // Load tasks as full objects (preserve noPrefix etc.). Shallow copy
        // so edits to currentTaskList don't mutate the stored entry until
        // we explicitly syncCurrentUnitData.
        currentTaskList = currentReport[contractor][unit].tasks.map(t => ({ ...t }));
        sortTaskList();
    } else {
        currentTaskList = [];
    }

    document.body.style.overflow = "hidden";
    document.getElementById("input-section").classList.remove("hidden");
    document.getElementById("selected-unit-display").textContent = unit;
    document.getElementById("preview-gallery").innerHTML = "";
    document.querySelectorAll(".chip").forEach(c => c.classList.remove("selected"));
    document.getElementById("custom-task-input").value = "";
    renderTaskList();
    updateTaskCount();
    renderPhotoPreview();
    refreshCopyYesterdayBtn();
    switchTab('photo');
    navPush('input');
}

// User-facing close (× button on input section). Routes through history so
// the back-stack and the UI stay in sync.
function resetSelection() {
    navBack();
}

// Actual UI cleanup, called by popstate when the 'input' layer pops off.
function closeInputUI() {
    document.body.style.overflow = "auto";
    document.getElementById("input-section").classList.add("hidden");
    selectedUnit = null;
    currentTaskList = [];
    pendingOptions.clear();
    pendingTaskName = "";
    document.getElementById("custom-task-input").value = "";
    document.getElementById("task-list-display").innerHTML = "";
    document.getElementById("preview-gallery").innerHTML = "";
    // Stop the camera stream WITHOUT touching navStack — if the 'camera'
    // layer was still on top, popstate already popped it first.
    if (cameraStream) { cameraStream.getTracks().forEach(t => t.stop()); cameraStream = null; }
    document.getElementById("camera-overlay").classList.add("hidden");
    releaseCameraOrientation();
    leaveCameraFullscreen();
    // Reset camera session state so the next unit opens cleanly (rear lens, no
    // wide, flash off) and re-detects devices instead of reusing stale indices.
    cameraStarting = false;
    currentFacingMode = "environment";
    isWideActive = false;
    isFlashOn = false;
    cameraDevices = [];
    normalCameraIndex = -1;
    wideCameraIndex = -1;
    camZoomSupported = false;
    camDigitalZoom = 1;
    camZoomCurrent = 1;
    const camV = document.getElementById("camera-stream");
    if (camV) camV.style.transform = "";
    renderAllReports();
}

function switchTab(tab) {
    document.querySelectorAll(".tab-btn").forEach(b => b.classList.remove("active"));
    document.querySelectorAll(".tab-content").forEach(c => c.classList.add("hidden"));

    if (tab === 'photo') {
        document.querySelector(".tab-btn:nth-child(1)").classList.add("active");
        document.getElementById("photo-tab").classList.remove("hidden");
    } else {
        document.querySelector(".tab-btn:nth-child(2)").classList.add("active");
        document.getElementById("task-tab").classList.remove("hidden");
        stopCamera();
    }
}

// =============================================================
// TASK MODAL
// =============================================================
function openTaskOption(taskName, type) {
    pendingTaskName = taskName;
    pendingTaskCategory = type;
    pendingOptions.clear();

    const modal = document.getElementById("option-modal");
    const grid = document.getElementById("modal-options");
    const title = document.getElementById("modal-title");
    grid.innerHTML = "";

    let options = [];
    if (type === 'floor' || type === 'floor_lift_rebar') options = ["GF", "1F", "2F", "3F", "RF"];
    else if (type === 'floor_lift_gf') options = ["GF", "1F", "2F", "3F", "RF", "Lift"];
    else if (type === 'excavation_targets') options = ["Pile cap", "Retaining wall", "Septic tank", "Ground tank", "Beam"];
    else if (type === 'rebar_struct_targets') options = ["Pile cap", "Retaining wall", "Beam", "Slab", "Column", "Stairs", "Carport slope area"];
    else if (type === 'rebar_fab_targets') options = ["Pile cap", "Beam", "Slab", "Retaining wall", "Column"];
    else if (type === 'casting_targets') options = ["Slab", "Beam", "Pile cap", "Retaining wall", "Column", "Carport slope area", "Stairs"];
    else if (type === 'formwork_targets') options = ["Pile cap", "Beam", "Slab", "Retaining wall", "Column", "Stairs"];
    else if (type === 'demolishing_targets') options = ["Beam", "Slab", "Retaining wall", "Column", "Stairs"];
    else if (type === 'lean_concrete_targets') options = ["Retaining wall", "Beam", "Pile cap", "Slab", "Carport slope area"];
    else if (type === 'plastering_targets') options = ["GF", "1F", "2F", "3F", "RF", "Lift", "outside wall", "Facade"];
    else if (type === 'skim_coat_targets') options = ["GF", "1F", "2F", "3F", "RF", "Lift", "Outside wall", "Facade"];
    else if (type === 'waterproofing_targets') options = ["Roof", "Bathroom", "Pit Lift", "Balcony"];
    else if (type === 'opening_targets') options = ["Making door opening", "Making window opening", "Making lift opening"];
    else if (type === 'repair_targets') options = ["Roof slope", "Door opening", "Window opening", "Switch / light position"];
    else if (type === 'wall_tile_targets') options = ["Wall tile installation", "Facade"];
    else if (type === 'painting_targets') options = ["Wall", "Ceiling", "Parapet"];
    else if (type === 'painting_type') options = ["Painting", "Primer painting"];
    else if (type === 'finishing_repair_targets') options = ["Repair Window opening", "Repair Door Opening", "Repair roof slope"];
    else if (type === 'screeding_targets') options = ["Screeding floor for SPC"];
    else if (type === 'canopy_targets') options = ["Canopy frame installation", "Canopy tempered glass installation", "Canopy assembling"];
    else if (type === 'canopy_area_targets') options = ["Entrance area", "Balcony area"];
    else if (type === 'door_install_targets') options = ["Door frame installation", "Door installation"];
    else if (type === 'window_install_targets') options = ["Installation of window frame", "Installation of window"];
    else if (type === 'pool_targets') options = ["Installation of pool", "Casting concrete for pool", "Tile installation for pool area"];
    else if (type === 'dike_targets') options = ["Making railing dike", "Making balcony dike"];
    else if (type === 'tempered_glass_targets') options = ["balcony", "void area", "entrance", "stairs"];
    else if (type === 'grouting_targets') options = ["tiles"];
    else if (type === 'facade_steel_eaves_targets') options = ["Façade Steel Eaves", "Steel eaves assembling"];
    else if (type === 'casting_tomorrow_targets') options = ["Slab", "Beam", "Pile cap", "Retaining wall", "Column", "Carport slope area", "Stairs"];

    title.textContent = `${taskName} for...`;
    // The casting-tomorrow target step needs a different title — the literal
    // task name ("Casting concrete tomorrow") doesn't compose well with "for...".
    if (type === 'casting_tomorrow_targets') {
        title.textContent = "Tomorrow's casting:";
    }

    options.forEach(opt => {
        const btn = document.createElement("button");
        btn.className = "modal-option-btn";
        btn.textContent = opt;
        btn.onclick = () => toggleOption(btn, opt);
        grid.appendChild(btn);
    });

    modal.classList.remove("hidden");
    modal.onclick = (e) => { if (e.target === modal) closeModal(); };
    navPush('modal');
}

function toggleOption(btn, value) {
    if (pendingOptions.has(value)) {
        pendingOptions.delete(value);
        btn.classList.remove("selected");
    } else {
        pendingOptions.add(value);
        btn.classList.add("selected");
    }
}

function formatList(arr) {
    if (arr.length === 0) return "";
    if (arr.length === 1) return arr[0];
    if (arr.length === 2) return arr.join(" and ");
    return arr.slice(0, -1).join(", ") + " and " + arr[arr.length - 1];
}

function confirmModalSelection() {
    // If nothing selected, and it's a 2nd step (floor/area), we might allow adding as-is
    // especially for Waterproofing as requested.
    if (pendingOptions.size === 0) {
        // For "casting concrete tomorrow" the floor is required (the sentence
        // template includes "on FLOOR"). Close silently instead of adding a
        // partial task.
        if (pendingTaskCategory === 'casting_tomorrow_floor') {
            closeModal();
            return;
        }
        if (pendingTaskCategory.includes('floor') || pendingTaskCategory.includes('area')) {
            addTaskDirect(pendingTaskName); // Add without suffix
            closeModal();
            return;
        }
        closeModal();
        return;
    }

    // List the selections in the order the buttons are shown (GF, 1F, 2F …),
    // not the order they were tapped, so "2F then GF" still reads "GF and 2F".
    const shownOrder = Array.from(document.querySelectorAll("#modal-options .modal-option-btn")).map(b => b.textContent);
    const selectedArray = Array.from(pendingOptions).sort((a, b) => {
        const ia = shownOrder.indexOf(a), ib = shownOrder.indexOf(b);
        return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib);
    });
    const joinedSelection = formatList(selectedArray);

    if (pendingTaskCategory === 'wall_tile_targets') {
        // "Facade" is added directly. If "Wall tile installation" was ALSO
        // selected, continue to its floor step instead of closing — previously
        // choosing both silently dropped "Wall tile installation".
        if (pendingOptions.has("Facade")) addTaskDirect("Wall tile for Facade");
        if (!pendingOptions.has("Wall tile installation")) {
            closeModal();
            return;
        }
        // If "Wall tile installation" is selected, transition to floor selection
        pendingTaskName = "Wall tile installation";
        pendingTaskCategory = "floor_lift_gf";
        const grid = document.getElementById("modal-options");
        const title = document.getElementById("modal-title");
        grid.innerHTML = "";
        title.textContent = `${pendingTaskName} on...`;
        ["GF", "1F", "2F", "3F", "RF", "Lift"].forEach(f => {
            const btn = document.createElement("button");
            btn.className = "modal-option-btn";
            btn.textContent = f;
            btn.onclick = () => toggleOption(btn, f);
            grid.appendChild(btn);
        });
        pendingOptions.clear();
        return;
    }

    if (pendingTaskCategory === 'pool_targets') {
        addTaskDirect(joinedSelection);
        closeModal();
        return;
    }

    if (pendingTaskCategory === 'grouting_targets') {
        // Produce e.g. "Grouting tiles" (no "for" connector) per user request.
        addTaskDirect(`Grouting ${joinedSelection}`);
        closeModal();
        return;
    }

    if (pendingTaskCategory === 'painting_type') {
        pendingTaskName = joinedSelection;
        pendingTaskCategory = "painting_targets";
        const grid = document.getElementById("modal-options");
        const title = document.getElementById("modal-title");
        grid.innerHTML = "";
        title.textContent = `${pendingTaskName} for...`;
        ["Wall", "Ceiling", "Parapet"].forEach(opt => {
            const btn = document.createElement("button");
            btn.className = "modal-option-btn";
            btn.textContent = opt;
            btn.onclick = () => toggleOption(btn, opt);
            grid.appendChild(btn);
        });
        pendingOptions.clear();
        return;
    }

    if (pendingTaskCategory === 'painting_targets' || pendingTaskCategory === 'screeding_targets' || pendingTaskCategory === 'door_install_targets' || pendingTaskCategory === 'window_install_targets') {
        let prefix = "";
        if (pendingTaskCategory === 'painting_targets') prefix = `${pendingTaskName} `;
        else if (pendingTaskCategory === 'door_install_targets' || pendingTaskCategory === 'window_install_targets') prefix = "";
        else prefix = "";

        pendingTaskName = prefix ? `${prefix}${joinedSelection}` : joinedSelection;
        pendingTaskCategory = "floor_lift_gf";
        const grid = document.getElementById("modal-options");
        const title = document.getElementById("modal-title");
        grid.innerHTML = "";
        title.textContent = `${pendingTaskName} on...`;
        ["GF", "1F", "2F", "3F", "RF", "Lift"].forEach(f => {
            const btn = document.createElement("button");
            btn.className = "modal-option-btn";
            btn.textContent = f;
            btn.onclick = () => toggleOption(btn, f);
            grid.appendChild(btn);
        });
        pendingOptions.clear();
        return;
    }

    if (pendingTaskCategory === 'canopy_targets') {
        pendingTaskName = joinedSelection;
        pendingTaskCategory = "canopy_area_targets";
        const grid = document.getElementById("modal-options");
        const title = document.getElementById("modal-title");
        grid.innerHTML = "";
        title.textContent = `${pendingTaskName} at...`;
        ["Entrance area", "Balcony area"].forEach(opt => {
            const btn = document.createElement("button");
            btn.className = "modal-option-btn";
            btn.textContent = opt;
            btn.onclick = () => toggleOption(btn, opt);
            grid.appendChild(btn);
        });
        pendingOptions.clear();
        return;
    }

    if (pendingTaskCategory === 'finishing_repair_targets') {
        selectedArray.forEach(opt => addTaskDirect(opt));
        closeModal();
        return;
    }

    if (pendingTaskCategory === 'casting_tomorrow_targets') {
        // Step 1: user picked target(s). Transition to floor selection.
        pendingTaskName = joinedSelection; // e.g. "Slab" or "Slab and Beam"
        pendingTaskCategory = 'casting_tomorrow_floor';
        const grid = document.getElementById("modal-options");
        const title = document.getElementById("modal-title");
        grid.innerHTML = "";
        title.textContent = `Cast ${pendingTaskName} on... (tomorrow)`;
        ["GF", "1F", "2F", "3F", "RF"].forEach(f => {
            const btn = document.createElement("button");
            btn.className = "modal-option-btn";
            btn.textContent = f;
            btn.onclick = () => toggleOption(btn, f);
            grid.appendChild(btn);
        });
        pendingOptions.clear();
        return;
    }

    if (pendingTaskCategory === 'casting_tomorrow_floor') {
        // Step 2: floor picked. Compose the full sentence with the contractor
        // name and add it as a noPrefix task (no "-" when shared, always sorts
        // to the bottom of the unit's task list).
        const contractor = getContractor(selectedUnit);
        const sentence = `${contractor} will cast concrete for ${pendingTaskName} on ${joinedSelection} tomorrow.`;
        addTaskDirect(sentence, { noPrefix: true });
        closeModal();
        return;
    }

    if (pendingTaskCategory === 'facade_steel_eaves_targets') {
        // "Steel eaves assembling" is added directly (no floor selection).
        // "Façade Steel Eaves" transitions to the floor-selection modal.
        const wantsAssembling = pendingOptions.has('Steel eaves assembling');
        const wantsInstall = pendingOptions.has('Façade Steel Eaves');
        if (wantsAssembling) addTaskDirect('Steel eaves assembling');
        if (wantsInstall) {
            pendingTaskName = 'Façade Steel Eaves';
            pendingTaskCategory = 'floor';
            const grid = document.getElementById("modal-options");
            const title = document.getElementById("modal-title");
            grid.innerHTML = "";
            title.textContent = `${pendingTaskName} on...`;
            ["GF", "1F", "2F", "3F", "RF"].forEach(f => {
                const btn = document.createElement("button");
                btn.className = "modal-option-btn";
                btn.textContent = f;
                btn.onclick = () => toggleOption(btn, f);
                grid.appendChild(btn);
            });
            pendingOptions.clear();
            return;
        }
        closeModal();
        return;
    }

    if (pendingTaskCategory === 'repair_targets') {
        // Most repair options use the "Repairing X" prefix, but a few have
        // their own canonical wording (e.g. "Switch / light position repair").
        // Split them out so each selection gets the right phrasing.
        const all = selectedArray;
        const switchLight = all.includes('Switch / light position');
        const others = all.filter(t => t !== 'Switch / light position');
        if (switchLight) addTaskDirect('Switch / light position repair');
        if (others.length > 0) addTaskDirect(`Repairing ${formatList(others)}`);
        closeModal();
        return;
    }

    if (pendingTaskCategory === 'excavation_targets' || pendingTaskCategory === 'rebar_fab_targets' || pendingTaskCategory === 'lean_concrete_targets' || pendingTaskCategory === 'opening_targets' || pendingTaskCategory === 'waterproofing_targets' || pendingTaskCategory === 'dike_targets') {
        let prefix;
        if (pendingTaskCategory === 'lean_concrete_targets') prefix = 'Lean concrete for';
        else if (pendingTaskCategory === 'rebar_fab_targets') prefix = 'Rebar fabrication for';
        else if (pendingTaskCategory === 'opening_targets') prefix = '';
        else if (pendingTaskCategory === 'waterproofing_targets') prefix = 'Waterproofing for';
        else if (pendingTaskCategory === 'dike_targets') prefix = '';
        else prefix = `${pendingTaskName} for`;

        let finalStr = prefix ? `${prefix} ${joinedSelection}` : joinedSelection;

        if (pendingTaskCategory === 'waterproofing_targets') {
            pendingTaskName = finalStr;
            pendingTaskCategory = "floor_lift_gf";
            const grid = document.getElementById("modal-options");
            const title = document.getElementById("modal-title");
            grid.innerHTML = "";
            title.textContent = `${pendingTaskName} on...`;
            ["GF", "1F", "2F", "3F", "RF", "Lift"].forEach(f => {
                const btn = document.createElement("button");
                btn.className = "modal-option-btn";
                btn.textContent = f;
                btn.onclick = () => toggleOption(btn, f);
                grid.appendChild(btn);
            });
            pendingOptions.clear();
            return;
        }

        addTaskDirect(finalStr);
        closeModal();
        return;
    }

    if (pendingTaskCategory === 'canopy_area_targets') {
        addTaskDirect(`${pendingTaskName} at ${joinedSelection}`);
        closeModal();
        return;
    }

    if (pendingTaskCategory === 'rebar_struct_targets' || pendingTaskCategory === 'casting_targets' || pendingTaskCategory === 'formwork_targets' || pendingTaskCategory === 'demolishing_targets') {
        if (pendingTaskCategory === 'casting_targets') pendingTaskName = `Casting concrete for ${joinedSelection}`;
        else if (pendingTaskCategory === 'formwork_targets') pendingTaskName = `Form work installation for ${joinedSelection}`;
        else if (pendingTaskCategory === 'demolishing_targets') pendingTaskName = `Demolishing formwork for ${joinedSelection}`;
        else pendingTaskName = `Rebar Installation for ${joinedSelection}`;

        pendingTaskCategory = 'floor_lift_rebar';
        pendingOptions.clear();
        const grid = document.getElementById("modal-options");
        const title = document.getElementById("modal-title");
        grid.innerHTML = "";
        title.textContent = `${pendingTaskName} on...`;
        ["GF", "1F", "2F", "3F", "RF"].forEach(f => {
            const btn = document.createElement("button");
            btn.className = "modal-option-btn";
            btn.textContent = f;
            btn.onclick = () => toggleOption(btn, f);
            grid.appendChild(btn);
        });
        return;
    }

    if (pendingTaskCategory === 'plastering_targets' || pendingTaskCategory === 'skim_coat_targets') {
        const specialItems = [];
        if (pendingOptions.has("outside wall") || pendingOptions.has("Outside wall")) specialItems.push("Outside wall");
        if (pendingOptions.has("Facade")) specialItems.push("Facade");

        if (pendingOptions.has("Lift")) {
            addTaskDirect(`${pendingTaskName} for Inside of the lift`);
        }

        const floors = ["GF", "1F", "2F", "3F", "RF"];
        const validFloors = selectedArray.filter(v => floors.includes(v));

        const allSelected = [...validFloors, ...specialItems];
        if (allSelected.length > 0) {
            let connector = (specialItems.length === 0 && validFloors.length > 0) ? "on" : "for";
            addTaskDirect(`${pendingTaskName} ${connector} ${formatList(allSelected)}`);
        }

        closeModal();
        return;
    }

    let finalText = pendingTaskCategory.includes('floor')
        ? `${pendingTaskName} on ${joinedSelection}`
        : `${pendingTaskName} for ${joinedSelection}`;

    addTaskDirect(finalText);
    closeModal();
}

// User-facing close (Back button / outside-click). Routes through history.
function closeModal() {
    if (navStack[navStack.length - 1] === 'modal') {
        navBack();
    } else {
        // Defensive: modal somehow open without nav entry — just hide.
        closeModalUI();
    }
}

// Actual UI cleanup, called by popstate when the 'modal' layer pops off.
function closeModalUI() {
    document.getElementById("option-modal").classList.add("hidden");
}

// =============================================================
// TASK LIST
// =============================================================
// currentTaskList holds { text, noPrefix? } objects (not raw strings).
// noPrefix tasks render without the "•" bullet in the UI and without the
// "-" prefix when shared. They always sort to the bottom of the list so
// they don't get sandwiched between regular tasks added afterwards.
function addTaskDirect(text, opts) {
    const item = { text };
    if (opts && opts.noPrefix) item.noPrefix = true;
    currentTaskList.push(item);
    sortTaskList();
    renderTaskList();
    updateTaskCount();
    syncCurrentUnitData();
    saveLocalData();
}

function sortTaskList() {
    // Stable partition: regular tasks first (in insertion order),
    // noPrefix tasks last (also in insertion order).
    const regular = currentTaskList.filter(t => !t.noPrefix);
    const trailing = currentTaskList.filter(t => !!t.noPrefix);
    currentTaskList = regular.concat(trailing);
}

function copyYesterdayTasks() {
    if (!selectedUnit) return;
    const contractor = getContractor(selectedUnit);
    const yTasks = (yesterdayReport
        && yesterdayReport.data
        && yesterdayReport.data[contractor]
        && yesterdayReport.data[contractor][selectedUnit]
        && yesterdayReport.data[contractor][selectedUnit].tasks) || [];

    if (yTasks.length === 0) {
        alert("No tasks from yesterday for this Unit.");
        return;
    }

    const existing = new Set(currentTaskList.map(t => t.text));
    let added = 0;
    yTasks.forEach(t => {
        const text = (t && t.text) ? t.text : "";
        if (text && !existing.has(text)) {
            const item = { text };
            if (t.noPrefix) item.noPrefix = true;
            currentTaskList.push(item);
            existing.add(text);
            added++;
        }
    });
    sortTaskList();

    renderTaskList();
    updateTaskCount();
    syncCurrentUnitData();
    saveLocalData();

    if (added === 0) {
        alert("All yesterday's tasks are already in today's list.");
    }
}

function refreshCopyYesterdayBtn() {
    const btn = document.getElementById("copy-yesterday-btn");
    if (!btn) return;
    if (!selectedUnit) { btn.classList.add("hidden"); return; }
    const contractor = getContractor(selectedUnit);
    const yTasks = (yesterdayReport
        && yesterdayReport.data
        && yesterdayReport.data[contractor]
        && yesterdayReport.data[contractor][selectedUnit]
        && yesterdayReport.data[contractor][selectedUnit].tasks) || [];
    if (yTasks.length > 0) {
        btn.textContent = `📋 Copy Yesterday's Tasks (${yTasks.length})`;
        btn.classList.remove("hidden");
    } else {
        btn.classList.add("hidden");
    }
}

function addCustomTask() {
    const input = document.getElementById("custom-task-input");
    const val = input.value.trim();
    if (val) { addTaskDirect(val); input.value = ""; }
}

function removeTask(index) {
    currentTaskList.splice(index, 1);
    renderTaskList();
    updateTaskCount();
    syncCurrentUnitData();
    saveLocalData();
}

function syncCurrentUnitData() {
    if (!selectedUnit) return;
    const contractor = getContractor(selectedUnit);
    if (!currentReport[contractor]) currentReport[contractor] = {};
    if (!currentReport[contractor][selectedUnit]) currentReport[contractor][selectedUnit] = { tasks: [], photos: [] };
    const existingPhotos = currentReport[contractor][selectedUnit].photos;
    currentReport[contractor][selectedUnit] = {
        // Save the full task objects (text + optional noPrefix).
        tasks: currentTaskList.map(t => ({ ...t })),
        photos: existingPhotos
    };
}

function renderTaskList() {
    const display = document.getElementById("task-list-display");
    display.innerHTML = "";
    if (currentTaskList.length === 0) {
        display.innerHTML = '<p class="empty-msg">No tasks yet.</p>';
        return;
    }
    currentTaskList.forEach((task, index) => {
        // Build via DOM API so custom task text is treated as plain text
        // (innerHTML interpolation would let "<script>" etc. execute).
        const div = document.createElement("div");
        div.className = "task-item-removable";
        const span = document.createElement("span");
        // noPrefix tasks (e.g. "IADECCO will cast concrete for ...") render
        // without the bullet, matching how they'll appear in the share text.
        span.textContent = task.noPrefix ? task.text : `• ${task.text}`;
        const btn = document.createElement("button");
        btn.textContent = "×";
        btn.addEventListener("click", () => removeTask(index));
        div.appendChild(span);
        div.appendChild(document.createTextNode(" "));
        div.appendChild(btn);
        display.appendChild(div);
    });
}

// Utility: HTML-escape a string so it can be safely embedded in innerHTML.
function escapeHtml(s) {
    return String(s == null ? "" : s)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function updateTaskCount() {
    document.getElementById("task-count").textContent = currentTaskList.length;
}

// =============================================================
// CAMERA
// =============================================================
function checkFlashCapability() {
    const btnFlash = document.getElementById("btn-flash-toggle");
    if (!btnFlash) return;

    // Always keep the flash button visible as requested, 
    // it will show an alert if not supported upon clicking.
    isFlashOn = false;
    btnFlash.style.background = "rgba(0,0,0,0.5)";
    btnFlash.innerHTML = "<div style='position:relative;'>⚡<div style='position:absolute; top:50%; left:50%; width:2px; height:24px; background:white; transform:translate(-50%, -50%) rotate(45deg);'></div></div>";
}

async function toggleFlash() {
    if (!cameraStream) return;
    const track = cameraStream.getVideoTracks()[0];
    try {
        isFlashOn = !isFlashOn;
        await track.applyConstraints({
            advanced: [{ torch: isFlashOn }]
        });
        const btn = document.getElementById("btn-flash-toggle");
        if (btn) {
            btn.style.background = isFlashOn ? "rgba(255,215,0,0.8)" : "rgba(0,0,0,0.5)";
            btn.innerHTML = isFlashOn ? "⚡" : "<div style='position:relative;'>⚡<div style='position:absolute; top:50%; left:50%; width:2px; height:24px; background:white; transform:translate(-50%, -50%) rotate(45deg);'></div></div>";
        }
    } catch (err) {
        isFlashOn = !isFlashOn;
        console.error("Flash error:", err);
        alert("Failed to toggle flash: " + err.message);
    }
}

async function startCamera() {
    // `cameraStarting` is a synchronous flag (set before the awaited getUserMedia)
    // so a rapid second tap — or racing the first-use permission prompt — can't
    // start a second stream that would leak (camera LED stuck on) and double-push
    // the nav entry.
    if (cameraStream || cameraStarting) return;
    cameraStarting = true;
    startOrientationTracking();   // must run inside the tap (iOS motion permission)
    const orientationReady = prepareCameraOrientation();   // also needs the tap



    try {
        let constraints = {
            video: { facingMode: { ideal: "environment" }, aspectRatio: { ideal: 1.333 }, width: { ideal: 2560 }, height: { ideal: 1920 } },
            audio: false
        };

        try {
            cameraStream = await navigator.mediaDevices.getUserMedia(constraints);
        } catch (e1) {
            try {
                cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
            } catch (e2) {
                cameraStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
            }
        }

        const video = document.getElementById("camera-stream");
        video.srcObject = cameraStream;
        video.style.filter = "contrast(1.005) saturate(1.01) brightness(1.002)";
        document.getElementById("camera-overlay").classList.remove("hidden");
        navPush('camera');

        checkFlashCapability();
        initCameraZoom();
        orientationReady.then(() => applyIfTurned());

        // Re-enumerate if we have no devices yet OR the cached list has no labels
        // (labels are often empty until camera permission is granted, which would
        // otherwise hide the 0.5x ultrawide button permanently).
        if (cameraDevices.length === 0 || cameraDevices.every(d => !d.label)) {
            const devices = await navigator.mediaDevices.enumerateDevices();
            cameraDevices = devices.filter(d => d.kind === 'videoinput');
            populateCameraSelect();

            const track = cameraStream.getVideoTracks()[0];
            const settings = track.getSettings();
            const currentId = settings.deviceId;
            const currentIdx = cameraDevices.findIndex(d => d.deviceId === currentId);
            if (currentIdx >= 0) normalCameraIndex = currentIdx;

            wideCameraIndex = cameraDevices.findIndex(d =>
                (/0\.5|ultra|wide/i.test(d.label)) && d.deviceId !== currentId
            );

            const btnWide = document.getElementById("btn-wide-toggle");
            if (wideCameraIndex >= 0 && normalCameraIndex >= 0) {
                btnWide.classList.remove("hidden");
                btnWide.textContent = "0.5x";
            } else {
                btnWide.classList.add("hidden");
            }
        }
    } catch (err) {
        console.error(err);
        alert("Camera Error: " + err.message);
        orientationReady.then(() => { if (!_isCameraOpen()) releaseCameraOrientation(); });
    } finally {
        cameraStarting = false;
    }
}

function populateCameraSelect() {
    const select = document.getElementById("camera-select");
    if (!select) return;
    select.innerHTML = "";
    cameraDevices.forEach((device, index) => {
        const option = document.createElement("option");
        option.value = index;
        option.text = device.label || `Camera ${index + 1}`;
        select.appendChild(option);
    });
    select.value = currentDeviceIndex;
}

async function manualSelectCamera() {
    const select = document.getElementById("camera-select");
    const idx = parseInt(select.value);
    if (isNaN(idx)) return;

    if (cameraStream) { cameraStream.getTracks().forEach(t => t.stop()); cameraStream = null; }
    currentDeviceIndex = idx;

    try {
        cameraStream = await navigator.mediaDevices.getUserMedia({
            video: { deviceId: { exact: cameraDevices[currentDeviceIndex].deviceId }, aspectRatio: { ideal: 1.333 }, width: { ideal: 2560 }, height: { ideal: 1920 } },
            audio: false
        });
        const video = document.getElementById("camera-stream");
        video.srcObject = cameraStream;
        checkFlashCapability();
        initCameraZoom();
    } catch (err) {
        alert("Failed to switch: " + err.message);
    }
}

async function switchCameraFace() {
    if (!cameraStream) return;
    stopCameraStreamOnly();
    currentFacingMode = (currentFacingMode === "environment") ? "user" : "environment";
    const btnWide = document.getElementById("btn-wide-toggle");
    if (currentFacingMode === "user") btnWide.classList.add("hidden");

    try {
        cameraStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { exact: currentFacingMode }, width: { ideal: 2560 }, height: { ideal: 1920 }, aspectRatio: { ideal: 1.333 } },
            audio: false
        });
        const video = document.getElementById("camera-stream");
        video.srcObject = cameraStream;
        checkFlashCapability();
        initCameraZoom();
        if (currentFacingMode === "environment") {
            const devices = await navigator.mediaDevices.enumerateDevices();
            cameraDevices = devices.filter(d => d.kind === 'videoinput');
            // Recompute BOTH lens indices off the freshly-enumerated list. Enumerate
            // order isn't guaranteed stable, so a stale normalCameraIndex would make
            // the "1x" toggle return to the wrong lens (or undefined).
            const activeTrack = cameraStream.getVideoTracks()[0];
            const curId = (activeTrack && activeTrack.getSettings) ? activeTrack.getSettings().deviceId : null;
            const ni = cameraDevices.findIndex(d => d.deviceId === curId);
            if (ni >= 0) normalCameraIndex = ni;
            wideCameraIndex = cameraDevices.findIndex(d => /0\.5|ultra|wide/i.test(d.label));
            if (wideCameraIndex >= 0) { btnWide.classList.remove("hidden"); btnWide.textContent = "0.5x"; isWideActive = false; }
        }
    } catch (err) {
        try {
            cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: currentFacingMode } }, audio: false });
            const video = document.getElementById("camera-stream");
            video.srcObject = cameraStream;
            checkFlashCapability();
        initCameraZoom();
        } catch (e) { alert("Camera Switch Failed: " + e.message); }
    }
}

async function toggleWideMode() {
    if (!cameraStream || wideCameraIndex === -1) return;
    stopCameraStreamOnly();
    isWideActive = !isWideActive;
    const targetIdx = isWideActive ? wideCameraIndex : normalCameraIndex;
    let deviceId = cameraDevices[targetIdx]?.deviceId;
    if (!deviceId && !isWideActive) {
        const normal = cameraDevices.find(d => !/0\.5|ultra|wide/i.test(d.label) && /back/i.test(d.label));
        if (normal) deviceId = normal.deviceId;
    }
    try {
        cameraStream = await navigator.mediaDevices.getUserMedia({
            video: { deviceId: deviceId ? { exact: deviceId } : undefined, facingMode: deviceId ? undefined : "environment", width: { ideal: 2560 }, height: { ideal: 1920 }, aspectRatio: { ideal: 1.333 } },
            audio: false
        });
        const video = document.getElementById("camera-stream");
        video.srcObject = cameraStream;
        checkFlashCapability();
        initCameraZoom();
        const btn = document.getElementById("btn-wide-toggle");
        btn.textContent = isWideActive ? "1x" : "0.5x";
    } catch (e) {
        alert("Toggle Wide Failed: " + e.message);
        isWideActive = !isWideActive;
    }
}

function stopCameraStreamOnly() {
    if (cameraStream) { cameraStream.getTracks().forEach(t => t.stop()); cameraStream = null; }
}

// User-facing close (× on camera overlay, or after capturePhoto). Routes
// through history so back-gesture and our buttons behave the same way.
function closeCameraOverlay() {
    if (navStack[navStack.length - 1] === 'camera') {
        navBack();
    } else {
        // Defensive: camera open without nav entry — just stop.
        closeCameraUI();
    }
}

// Actual UI cleanup, called by popstate (or directly when nav is out of sync).
function closeCameraUI() {
    if (cameraStream) { cameraStream.getTracks().forEach(t => t.stop()); cameraStream = null; }
    document.getElementById("camera-overlay").classList.add("hidden");
    releaseCameraOrientation();
    // Clear any digital-zoom transform so the preview starts at 1× next time.
    const v = document.getElementById("camera-stream");
    if (v) v.style.transform = "";
    camDigitalZoom = 1; camZoomCurrent = 1;
}

// Legacy alias retained for callers (e.g. switchTab) that want to make sure
// the camera is stopped without affecting nav history.
function stopCamera() {
    if (navStack[navStack.length - 1] === 'camera') {
        // Going through navBack keeps history in sync.
        navBack();
    } else {
        closeCameraUI();
    }
}

// =============================================================
// CAMERA ZOOM (pinch-to-zoom that drives the actual camera, not the page)
// =============================================================
function getCameraTrack() {
    return (cameraStream && cameraStream.getVideoTracks) ? cameraStream.getVideoTracks()[0] : null;
}

// Re-probe zoom support for the current track and reset zoom to 1×. Called after
// every stream (re)acquisition (open, lens switch, device switch).
function initCameraZoom() {
    camZoomSupported = false;
    camZoomCurrent = 1;
    camDigitalZoom = 1;
    const video = document.getElementById("camera-stream");
    if (video) video.style.transform = "";       // clear any digital-zoom scale
    const track = getCameraTrack();
    if (track && track.getCapabilities) {
        let caps = {};
        try { caps = track.getCapabilities() || {}; } catch (_) { caps = {}; }
        if (caps.zoom && typeof caps.zoom === "object" && caps.zoom.max > caps.zoom.min) {
            camZoomSupported = true;
            camZoomMin = caps.zoom.min;
            camZoomMax = caps.zoom.max;
            camZoomStep = caps.zoom.step || 0.1;
            camZoomCurrent = camZoomMin;
            try { const s = track.getSettings(); if (s && typeof s.zoom === "number") camZoomCurrent = s.zoom; } catch (_) { }
        }
    }
    // Treat the zoom as it is when the camera opens as "1.0x" so the badge starts
    // at 1.0x regardless of the device's reported min/initial zoom value.
    camZoomInitial = camZoomCurrent || 1;
    bindCameraZoomListeners();
    updateZoomBadge();
}

function _touchDistance(touches) {
    const dx = touches[0].clientX - touches[1].clientX;
    const dy = touches[0].clientY - touches[1].clientY;
    return Math.hypot(dx, dy);
}

// Apply a pinch zoom by multiplying the zoom captured at pinch-start by `ratio`.
function applyPinchZoom(ratio) {
    if (camZoomSupported) {
        let z = Math.max(camZoomMin, Math.min(camZoomMax, _pinchStartZoom * ratio));
        camZoomCurrent = z;   // optimistic, for immediate badge feedback
        const track = getCameraTrack();
        if (track) {
            track.applyConstraints({ advanced: [{ zoom: z }] }).then(() => {
                // Reconcile with what the camera actually applied — some browsers
                // clamp/round the requested zoom, so read it back from the track.
                try { const s = track.getSettings(); if (s && typeof s.zoom === "number") { camZoomCurrent = s.zoom; updateZoomBadge(); } } catch (_) { }
            }).catch(() => { });
        }
    } else {
        let z = Math.max(1, Math.min(CAM_DIGITAL_MAX, _pinchStartZoom * ratio));
        camDigitalZoom = z;
        const video = document.getElementById("camera-stream");
        if (video) { video.style.transformOrigin = "center center"; video.style.transform = `scale(${z})`; }
    }
    updateZoomBadge();
}

// Current zoom as a human "×" multiple (relative to the no-zoom baseline).
function currentZoomFactor() {
    if (camZoomSupported) return camZoomInitial > 0 ? (camZoomCurrent / camZoomInitial) : camZoomCurrent;
    return camDigitalZoom;
}

function updateZoomBadge() {
    const badge = document.getElementById("camera-zoom-badge");
    if (!badge) return;
    badge.textContent = `${currentZoomFactor().toFixed(1)}x`;
}

// Bind pinch + page-zoom-suppression listeners to the overlay ONCE. Inside the
// camera overlay we never want the browser to zoom the *page* — pinches drive
// the camera instead. (touch-action:none on the overlay handles Android; the
// preventDefault handlers below also cover iOS Safari's gesture events.)
function bindCameraZoomListeners() {
    if (_camZoomListenersBound) return;
    const overlay = document.getElementById("camera-overlay");
    if (!overlay) return;
    overlay.addEventListener("touchstart", (e) => {
        if (e.touches.length === 2) {
            e.preventDefault();
            _pinchStartDist = _touchDistance(e.touches);
            _pinchStartZoom = camZoomSupported ? camZoomCurrent : camDigitalZoom;
        }
    }, { passive: false });
    overlay.addEventListener("touchmove", (e) => {
        if (e.touches.length === 2) {
            e.preventDefault();   // stop the page from pinch-zooming over the camera
            if (_pinchStartDist > 0) applyPinchZoom(_touchDistance(e.touches) / _pinchStartDist);
        }
    }, { passive: false });
    overlay.addEventListener("touchend", (e) => {
        if (e.touches.length < 2) _pinchStartDist = 0;
    }, { passive: false });
    // iOS Safari pinch fires gesture* events; block them so the page can't zoom.
    overlay.addEventListener("gesturestart", (e) => e.preventDefault());
    overlay.addEventListener("gesturechange", (e) => e.preventDefault());
    _camZoomListenersBound = true;
}

// =============================================================
// CAMERA ORIENTATION — like a native camera app: if the phone is held sideways
// but the screen does not rotate (auto-rotate off / portrait lock), detect the
// holding angle from the motion sensor and rotate the saved photo upright.
// Icons on the camera screen turn too, so the user sees what will be captured.
// =============================================================
let _deviceAngle = 0;           // how far the phone is turned, clockwise: 0/90/180/270
let _motionSeen = false;        // the sensor delivers real values (even when lying flat)
let _sensorAngle = null;        // last angle from the motion sensor (null = no reading yet)
let _manualAngle = null;        // last angle chosen with the rotate button
let _motionListening = false;
const _isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

// Turn a gravity reading (device x/y axes) into a snapped clockwise angle.
// Android reports the reaction to gravity (upright phone: y ≈ +9.8); iOS
// reports gravity itself (y ≈ -9.8), so iOS values are flipped first.
function deviceAngleFromGravity(x, y, prevAngle) {
    if (_isIOS) { x = -x; y = -y; }
    if (Math.hypot(x, y) < 4) return prevAngle;          // lying flat: keep the last angle
    const a = (Math.atan2(-x, y) * 180 / Math.PI + 360) % 360;
    const snapped = (Math.round(a / 90) % 4) * 90;
    const diff = Math.abs(a - snapped), dist = Math.min(diff, 360 - diff);
    return dist <= 30 ? snapped : prevAngle;              // hysteresis near 45°
}

function _onDeviceMotion(e) {
    const g = e.accelerationIncludingGravity;
    if (!g || g.x == null || g.y == null) return;
    _motionSeen = true;
    const next = deviceAngleFromGravity(g.x, g.y, _sensorAngle);
    // Act only when the phone is actually turned, so a manual choice made with
    // the rotate button isn't undone by the next (unchanged) sensor reading.
    if (next !== null && next !== _sensorAngle) {
        _sensorAngle = next;
        _deviceAngle = next;
        _onPhoneTurned();
    }
}

function _isCameraOpen() {
    return !document.getElementById("camera-overlay").classList.contains("hidden");
}

// Turn the SCREEN to match how the phone is held, even when the phone's own
// auto-rotate is off. Works on Android; where it isn't supported (iOS) the
// photo and icons are still rotated by captureRotation().
let _enteredFullscreen = false;
let _orientationLocked = false;

// Preferred: lock("any"), which lets Android itself turn the screen with its own
// sensor, ignoring the auto-rotate setting and needing no browser permission.
// If the screen doesn't follow, explicit locks from devicemotion take over.
let _letSystemTurn = false;

async function _lockScreen(type) {
    if (!_isCameraOpen() || !screen.orientation || !screen.orientation.lock) return false;
    try {
        await screen.orientation.lock(type);
        _orientationLocked = true;
        if (!_isCameraOpen()) releaseCameraOrientation(); // closed while turning
        return true;
    } catch (e) {
        console.warn("orientation lock unavailable:", e && e.name);
        return false;
    } finally {
        updateCameraIconRotation();
    }
}

async function applyCameraOrientation() {
    updateCameraIconRotation();
    const target = { 0: "portrait-primary", 90: "landscape-secondary", 270: "landscape-primary" }[_deviceAngle];
    if (target) await _lockScreen(target);     // upside down: leave the screen alone
}

// The phone was turned (devicemotion). Give Android a moment to turn the screen
// by itself; step in only if it didn't.
function _onPhoneTurned() {
    if (!_letSystemTurn) { applyCameraOrientation(); return; }
    updateCameraIconRotation();
    setTimeout(() => {
        if (!_letSystemTurn || !_isCameraOpen()) return;
        if ((_deviceAngle + _screenAngle()) % 360 === 0) return;
        _letSystemTurn = false;
        applyCameraOrientation();
    }, 1000);
}

// Runs inside the "Camera" tap. An installed app may turn the screen directly;
// a normal browser tab must be fullscreen first, which needs the tap.
async function prepareCameraOrientation() {
    // Without a sensor, keep the orientation last chosen with the rotate button
    // so it needn't be pressed again for every photo.
    if (_manualAngle !== null) _deviceAngle = _manualAngle;
    else if (_sensorAngle === null) _deviceAngle = (360 - _screenAngle()) % 360;
    else _deviceAngle = _sensorAngle;
    if (!screen.orientation || !screen.orientation.lock) return;
    try {
        await screen.orientation.lock(screen.orientation.type);
        screen.orientation.unlock();
    } catch (_) {
        if (document.fullscreenElement || !document.documentElement.requestFullscreen) return;
        try {
            await document.documentElement.requestFullscreen();
            _enteredFullscreen = true;
        } catch (e) { console.warn("fullscreen unavailable:", e && e.name); }
    }
}

// Camera closed: give the orientation back to the phone's own setting.
function releaseCameraOrientation() {
    if (_orientationLocked) { try { screen.orientation.unlock(); } catch (_) { } }
    _orientationLocked = false;
    _letSystemTurn = false;
}

// Fullscreen is kept between photos and left only when the unit is closed:
// Chrome shows its "swipe to exit full screen" notice every time it is entered.
function leaveCameraFullscreen() {
    if (_enteredFullscreen && document.fullscreenElement) document.exitFullscreen().catch(() => { });
    _enteredFullscreen = false;
}

// In fullscreen, Android's back gesture only leaves fullscreen. Close the camera
// too, so one swipe does what the user expects.
document.addEventListener("fullscreenchange", () => {
    if (document.fullscreenElement || !_enteredFullscreen) return;
    _enteredFullscreen = false;
    if (_isCameraOpen()) closeCameraOverlay();
});

// On opening: reuse a manual landscape choice, otherwise let Android turn the screen.
async function applyIfTurned() {
    if (!_isCameraOpen()) { releaseCameraOrientation(); return; }
    const hint = document.getElementById("camera-rotate-hint");
    hint.classList.add("hidden");
    _letSystemTurn = false;
    if (_manualAngle !== null) { await applyCameraOrientation(); return; }
    _letSystemTurn = await _lockScreen("any");
    if (_letSystemTurn) return;
    if (captureRotation() !== 0) applyCameraOrientation();
    // Neither the screen nor the motion sensor can be used: point to the button.
    setTimeout(() => {
        if (_isCameraOpen() && !_orientationLocked && !_motionSeen && _manualAngle === null) hint.classList.remove("hidden");
    }, 2000);
}

// Manual rotate button. Landscape is kept for the next photos; going back to
// portrait returns to automatic turning the next time the camera opens.
function toggleCameraOrientation() {
    const sideways = _orientationLocked ? _screenAngle() % 180 !== 0 : _deviceAngle % 180 !== 0;
    _letSystemTurn = false;
    _deviceAngle = sideways ? 0 : 270;
    _manualAngle = sideways ? null : 270;
    document.getElementById("camera-rotate-hint").classList.add("hidden");
    applyCameraOrientation();
}

function startOrientationTracking() {
    if (_motionListening || typeof window.DeviceMotionEvent === "undefined") return;
    const listen = () => { window.addEventListener("devicemotion", _onDeviceMotion); _motionListening = true; };
    if (typeof DeviceMotionEvent.requestPermission === "function") {
        DeviceMotionEvent.requestPermission().then(r => { if (r === "granted") listen(); }).catch(() => { });
    } else {
        listen();
    }
}

// How far the screen content itself is rotated (0 when portrait / locked).
function _screenAngle() {
    const a = (screen.orientation && typeof screen.orientation.angle === "number")
        ? screen.orientation.angle
        : (typeof window.orientation === "number" ? window.orientation : 0);
    return ((a % 360) + 360) % 360;
}

// Clockwise rotation to apply to the captured frame. 0 when the screen already
// follows the phone (auto-rotate on) — the frame is then upright as-is.
function captureRotation() {
    // We control the screen, so the camera frame already matches it.
    if (_orientationLocked) return 0;
    // Nothing tells us how the phone is held: trust the frame as it is.
    if (_sensorAngle === null && _manualAngle === null) return 0;
    return (_deviceAngle + _screenAngle()) % 360;
}

function updateCameraIconRotation() {
    const r = captureRotation();
    const turn = r === 270 ? 90 : -r;   // shortest way round for the icons
    document.querySelectorAll("#camera-overlay button").forEach(b => {
        b.style.transition = "transform 0.25s";
        b.style.transform = `rotate(${turn}deg)`;
    });
    const badge = document.getElementById("camera-zoom-badge");
    if (badge) { badge.style.transition = "transform 0.25s"; badge.style.transform = `translateX(-50%) rotate(${turn}deg)`; }
}

// If auto-rotate is on and the screen turns, the needed photo rotation changes too.
if (screen.orientation && screen.orientation.addEventListener) {
    screen.orientation.addEventListener("change", () => updateCameraIconRotation());
} else {
    window.addEventListener("orientationchange", () => updateCameraIconRotation());
}

function capturePhoto() {
    const video = document.getElementById("camera-stream");
    if (!cameraStream) return;
    // Snapshot unit + floor synchronously at shutter time.
    const includeFloor = document.getElementById("watermark-floor-check").checked;
    const floorText = includeFloor && selectedPhotoFloor ? selectedPhotoFloor : "";
    // If digital zoom is active (track zoom unsupported), centre-crop the frame
    // so the saved photo matches the zoomed-in preview. Track-based zoom needs
    // no crop — the stream already delivers zoomed frames.
    let cropRect = null;
    if (!camZoomSupported && camDigitalZoom > 1) {
        const vw = video.videoWidth, vh = video.videoHeight, z = camDigitalZoom;
        const sw = vw / z, sh = vh / z;
        cropRect = { sx: (vw - sw) / 2, sy: (vh - sh) / 2, sw, sh };
    }
    // Live camera frames get the subtle camera filter; everything else
    // (sizing, watermark, compression, saving) is shared with the file path.
    renderAndSavePhoto(video, video.videoWidth, video.videoHeight, true, selectedUnit, floorText, cropRect, captureRotation());
    // Stop the stream synchronously so a rapid second shutter tap can't capture
    // another frame (and fire a second navBack) during the async popstate window.
    // closeCameraOverlay still routes through navBack to keep history in sync.
    if (cameraStream) { cameraStream.getTracks().forEach(t => t.stop()); cameraStream = null; }
    closeCameraOverlay();
}

// Shared image pipeline for BOTH the camera capture and the
// "choose from gallery/file" path. Draws the source (a live <video> frame, a
// decoded <img>, or an ImageBitmap) onto the work canvas, downscales it, applies
// the exact same watermark (date / unit / optional floor) and saves a
// compressed JPEG. The target unit + floor are passed in explicitly (snapshotted
// by the caller) so a photo is never mis-attributed if the user navigates away
// or changes the floor chip while an async decode is still running.
// Returns true on success, false if rendering/encoding failed.
function renderAndSavePhoto(source, srcW, srcH, applyCameraFilter, targetUnit, floorText, cropRect, rotateDeg) {
    const canvas = document.getElementById("camera-canvas");
    if (!srcW || !srcH) return false;

    // Optional source crop rectangle — used to bake in digital camera zoom on
    // capture (the camera path centre-crops the frame). The gallery path passes
    // no cropRect, so the full source is drawn (identical to before).
    const sx = cropRect ? cropRect.sx : 0;
    const sy = cropRect ? cropRect.sy : 0;
    const sw = cropRect ? cropRect.sw : srcW;
    const sh = cropRect ? cropRect.sh : srcH;

    // Cap output at 1024 px wide. On a phone screen (typically 3–4× DPR
    // for the relevant viewport), 1024 px is indistinguishable from 1280 px,
    // but the file is ~40 % smaller, which is what keeps many-photo shares
    // under the practical Web Share API payload limit on Android Chrome PWA.
    // Optional clockwise rotation (camera held sideways while the screen stays
    // portrait). 90/270 swap the output's width and height.
    const rot = ((Math.round((rotateDeg || 0) / 90) * 90) % 360 + 360) % 360;
    const swap = rot === 90 || rot === 270;

    const maxWidth = 1024;
    // Scale so the FINAL (possibly rotated) image is at most maxWidth wide.
    const outWsrc = swap ? sh : sw;
    const scale = outWsrc > maxWidth ? maxWidth / outWsrc : 1;
    const drawW = Math.round(sw * scale);   // size of the frame before rotation
    const drawH = Math.round(sh * scale);

    try {
        canvas.width = swap ? drawH : drawW;
        canvas.height = swap ? drawW : drawH;
        const ctx = canvas.getContext("2d");

        ctx.save();
        if (applyCameraFilter) ctx.filter = "contrast(1.005) saturate(1.01) brightness(1.002)";

        ctx.translate(canvas.width / 2, canvas.height / 2);
        ctx.rotate(rot * Math.PI / 180);
        ctx.drawImage(source, sx, sy, sw, sh, -drawW / 2, -drawH / 2, drawW, drawH);

        ctx.restore();
        ctx.filter = "none";

        addWatermark(ctx, canvas, targetUnit, floorText || "");

        // Compress more to ensure sharing many photos at once doesn't crash the OS intent
        const dataUrl = canvas.toDataURL("image/jpeg", 0.75);
        if (!dataUrl || dataUrl.length < 100) throw new Error("empty canvas output");
        savePhoto(dataUrl, targetUnit);
        return true;
    } catch (e) {
        console.error("Photo render failed:", e);
        return false;
    }
}

// "Gallery" button → open the OS file/gallery picker. The hidden
// <input type=file> change handler (handlePhotoFiles) does the actual work.
function openPhotoFilePicker() {
    if (!selectedUnit) return;
    const input = document.getElementById("photo-file-input");
    if (input) input.click();
}

// Show/hide the gallery "Processing…" state and disable the source buttons so
// the UI doesn't look frozen (or accept a second pick) while images decode.
function setPhotoBusy(busy, count) {
    const cam = document.getElementById("start-camera-btn");
    const gal = document.getElementById("choose-file-btn");
    const status = document.getElementById("photo-busy");
    if (cam) cam.disabled = busy;
    if (gal) gal.disabled = busy;
    if (status) {
        status.textContent = busy ? `Processing ${count} photo${count > 1 ? 's' : ''}…` : "";
        status.style.display = busy ? "block" : "none";
    }
}

// Decode a picked file into a correctly-oriented source for drawImage.
// Prefers createImageBitmap with imageOrientation:'from-image' so EXIF-rotated
// phone photos come out upright with matching width/height; falls back to an
// <img> decode on browsers without that option. Returns { source, w, h, close }.
async function decodeImageOriented(file) {
    if (typeof createImageBitmap === 'function') {
        try {
            const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
            return { source: bmp, w: bmp.width, h: bmp.height, close: () => { try { bmp.close(); } catch (_) { } } };
        } catch (_) { /* fall through to <img> decode */ }
    }
    return await new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => { URL.revokeObjectURL(url); resolve({ source: img, w: img.naturalWidth, h: img.naturalHeight, close: () => { } }); };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode failed')); };
        img.src = url;
    });
}

// Handle one or more images chosen from the gallery / file system. Each is
// decoded and pushed through renderAndSavePhoto — the same pipeline as a camera
// shot — so the date/unit/floor watermark is applied identically. Files are
// processed sequentially (one decode in memory at a time) to bound peak memory,
// the target unit/floor are snapshotted up front, and any files that can't be
// decoded (e.g. HEIC on browsers without HEIC support) are reported to the user.
async function handlePhotoFiles(input) {
    const files = Array.from(input.files || []);
    // Clear the value immediately so re-picking the SAME file still fires
    // `change` (browsers suppress it otherwise).
    input.value = "";
    if (!files.length || !selectedUnit) return;

    // Snapshot the destination ONCE, synchronously, so the whole batch is
    // attributed to the unit/floor that was open when the user picked.
    const targetUnit = selectedUnit;
    const includeFloor = document.getElementById("watermark-floor-check").checked;
    const floorText = includeFloor && selectedPhotoFloor ? selectedPhotoFloor : "";

    setPhotoBusy(true, files.length);
    let ok = 0, failed = 0;
    for (const file of files) {
        if (!file.type || !file.type.startsWith("image/")) { failed++; continue; }
        try {
            const decoded = await decodeImageOriented(file);
            const drawn = renderAndSavePhoto(decoded.source, decoded.w, decoded.h, false, targetUnit, floorText);
            decoded.close();
            if (drawn) ok++; else failed++;
        } catch (e) {
            console.warn("Could not open selected image:", file.name, e);
            failed++;
        }
    }
    setPhotoBusy(false);

    if (failed > 0) {
        alert(`${ok} photo(s) added.\n${failed} file(s) could not be opened — they may be an unsupported format (e.g. HEIC) or corrupt. Tip: set your phone camera to capture JPEG ("Most Compatible").`);
    }
}

function addWatermark(ctx, canvas, unitText, floorText) {
    // Size from the SHORT side so the box is the same size on portrait and
    // landscape photos (using the width made it ~33% bigger on landscape ones).
    const base = Math.min(canvas.width, canvas.height);
    const fontSize = base * 0.05;
    ctx.font = `bold ${fontSize}px sans-serif`;
    const dateStr = new Date().toLocaleDateString('en-GB');
    const margin = base * 0.03;
    const padding = fontSize * 0.4;
    const lineHeight = fontSize * 1.2;

    const lines = [dateStr, unitText];
    if (floorText) lines.push(floorText);

    let maxW = 0;
    lines.forEach(line => { const w = ctx.measureText(line).width; if (w > maxW) maxW = w; });

    const boxWidth = maxW + padding * 2;
    const boxHeight = lines.length * lineHeight + padding * 2 - (lineHeight - fontSize);

    // POSITIONING LOGIC -- ALWAYS TOP LEFT AS REQUESTED
    const posX = margin - padding; // Left
    const posY = margin - padding; // Top

    ctx.save();
    ctx.shadowColor = "transparent"; ctx.shadowBlur = 0; ctx.shadowOffsetX = 0; ctx.shadowOffsetY = 0;
    ctx.fillStyle = "rgba(0, 0, 0, 0.5)";
    ctx.beginPath();
    ctx.roundRect(posX, posY, boxWidth, boxHeight, fontSize * 0.3);
    ctx.fill();
    ctx.restore();

    ctx.fillStyle = "white";
    ctx.font = `bold ${fontSize}px sans-serif`; // Ensure font set
    ctx.shadowColor = "black"; ctx.shadowBlur = 2; ctx.shadowOffsetX = 1; ctx.shadowOffsetY = 1;

    let textX = posX + padding;
    let textY = posY + padding + fontSize * 0.8;

    lines.forEach(line => {
        ctx.fillText(line, textX, textY);
        textY += lineHeight;
    });
}

function selectPhotoFloor(floor) {
    selectedPhotoFloor = floor;
    document.querySelector("#photo-tab .chip-group").querySelectorAll(".chip").forEach(c => {
        if (c.textContent === floor) c.classList.add("selected");
        else c.classList.remove("selected");
    });
}

function removePhoto(index) {
    const contractor = getContractor(selectedUnit);
    if (currentReport[contractor] && currentReport[contractor][selectedUnit]) {
        const removed = currentReport[contractor][selectedUnit].photos.splice(index, 1)[0];
        // Also drop the underlying Blob from IndexedDB so deleted photos don't
        // accumulate until the next day rollover. Fire-and-forget — UI doesn't
        // need to wait, and a failure here is non-fatal.
        if (removed && removed.type === 'db_ref' && removed.id) {
            evictPhotoUrl(removed.id); // revoke cached Object URL
            deleteImageFromDB(removed.id).catch(e => console.warn('Image cleanup failed:', e));
        }
        renderPhotoPreview();
        saveLocalData();
    }
}

async function deleteImageFromDB(id) {
    const db = await openDB();
    const tx = db.transaction(IMG_STORE, "readwrite");
    tx.objectStore(IMG_STORE).delete(id);
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
    });
}

function saveAndClose() {
    // Guard against a null / unmapped unit (mirrors savePhoto) so we never
    // create a phantom currentReport['Unassigned']['null'] entry.
    if (!selectedUnit) { resetSelection(); return; }
    const contractor = getContractor(selectedUnit);
    if (contractor === "Unassigned") { resetSelection(); return; }
    if (!currentReport[contractor]) currentReport[contractor] = {};
    if (!currentReport[contractor][selectedUnit]) currentReport[contractor][selectedUnit] = { tasks: [], photos: [] };
    // currentTaskList holds {text, noPrefix?} objects (v79+); spread them
    // through. Previously this wrapped t inside another {text: t}, producing
    // nested objects that rendered as [object Object] after a save.
    currentReport[contractor][selectedUnit].tasks = currentTaskList.map(t => ({ ...t }));
    saveLocalData();
    // resetSelection routes through navBack — keeps history in sync so the
    // user can still back-gesture cleanly afterwards.
    resetSelection();
}

function naturalSort(a, b) {
    // Use only the FIRST digit run as the numeric key (not every digit run
    // concatenated), so keys with digits in two positions sort by their primary
    // number rather than a misleading concatenation.
    const ma = String(a).match(/\d+/);
    const mb = String(b).match(/\d+/);
    const numA = ma ? parseInt(ma[0], 10) : 0;
    const numB = mb ? parseInt(mb[0], 10) : 0;
    if (numA === numB) return String(a).localeCompare(String(b));
    return numA - numB;
}

function copyText(btn, text) {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand("copy");
    document.body.removeChild(textarea);
    const originalText = btn.innerHTML;
    btn.innerHTML = "✅ Copied!";
    setTimeout(() => btn.innerHTML = originalText, 1500);
}

// =============================================================
// INDEXEDDB
// =============================================================
function openDB() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE, { keyPath: "id" });
            if (!db.objectStoreNames.contains(IMG_STORE)) db.createObjectStore(IMG_STORE);
        };
        request.onsuccess = (e) => resolve(e.target.result);
        request.onerror = (e) => reject(e.target.error);
    });
}

async function saveImageToDB(id, blob) {
    const db = await openDB();
    const tx = db.transaction(IMG_STORE, "readwrite");
    tx.objectStore(IMG_STORE).put(blob, id);
    return new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
}

async function getImageFromDB(id) {
    const db = await openDB();
    const tx = db.transaction(IMG_STORE, "readonly");
    const req = tx.objectStore(IMG_STORE).get(id);

    // The stored value is either:
    //   - (v59+) a `data:image/jpeg;base64,...` string. Strings have no IDB
    //     binding so they survive any transaction commit and can't be
    //     "neutered" by the long-standing iOS Safari WebKit bug.
    //   - (legacy) a Blob written by older builds. Blobs read from IDB on
    //     Safari can lose their backing bytes once the transaction commits
    //     (the "neuter" bug), which silently broke navigator.share({files}).
    //     For legacy entries we eagerly copy the bytes via arrayBuffer()
    //     inside the success handler — i.e. before the txn commits — so the
    //     returned Blob is fully detached from IndexedDB.
    const result = await new Promise((resolve, reject) => {
        req.onsuccess = () => {
            const value = req.result;
            if (!value) { resolve(null); return; }

            if (typeof value === 'string') {
                // v59+ data URL path — convert to a memory-only Blob.
                fetch(value)
                    .then(r => r.blob())
                    .then(b => resolve(b))
                    .catch(e => { console.warn('data URL → Blob failed:', e); resolve(null); });
                return;
            }

            // Legacy Blob path — eager-detach.
            value.arrayBuffer().then(
                ab => resolve(new Blob([ab], { type: value.type || 'image/jpeg' })),
                e => { console.warn('IDB Blob detach failed; using raw blob:', e); resolve(value); }
            );
        };
        req.onerror = () => reject(req.error);
    });

    // Close the connection. Returned value is memory-only and no longer
    // needs the database handle.
    try { db.close(); } catch (_) { }
    return result;
}

async function saveLocalData() {
    try {
        const todayKey = getDateKey();
        const payload = {
            id: STORAGE_KEY,
            // Stamp with the day the data BELONGS to, not the wall-clock now. This
            // is the core fix: if a save fires after midnight (background-resume /
            // bfcache) while currentReport still holds yesterday's data, it stays
            // labelled as yesterday — so the next load correctly rolls it over.
            today: { date: currentReportDate || todayKey, data: currentReport },
            yesterday: yesterdayReport,
            overtime: overtimeData
        };
        const db = await openDB();
        const tx = db.transaction(DB_STORE, "readwrite");
        tx.objectStore(DB_STORE).put(payload);
        await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
        db.close();
    } catch (e) { console.error("Failed to save:", e); }
}

async function loadLocalData() {
    try {
        const todayKey = getDateKey();
        const db = await openDB();
        const tx = db.transaction(DB_STORE, "readonly");
        const request = tx.objectStore(DB_STORE).get(STORAGE_KEY);
        const result = await new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
        db.close();

        if (!result) {
            currentReport = {};
            yesterdayReport = null;
            currentReportDate = todayKey;
            return;
        }

        // Migration: old format had {id, date, data}
        if (result.data && !result.today && !result.yesterday) {
            if (result.date === todayKey) {
                currentReport = result.data || {};
                yesterdayReport = null;
            } else {
                // Old data is from a previous day — keep as yesterday (text only), wipe photos
                yesterdayReport = { date: result.date, data: stripPhotos(result.data) };
                currentReport = {};
                await clearAllStoredImages();
            }
            currentReportDate = todayKey;
            await saveLocalData();
            return;
        }

        // New format
        const todayRec = result.today || null;
        const yRec = result.yesterday || null;

        if (todayRec && todayRec.date === todayKey) {
            currentReport = todayRec.data || {};
            yesterdayReport = yRec;
            overtimeData = result.overtime || {};
            currentReportDate = todayRec.date;
        } else if (todayRec && todayRec.date && todayRec.date !== todayKey) {
            // Day rolled over — promote today's text to yesterday, drop photos,
            // start fresh today. BUT only overwrite yesterday when today actually
            // has content; rolling an EMPTY today over a real yesterday would
            // destroy it (this was a data-loss bug). Empty today → keep yesterday.
            if (hasReportContent(todayRec.data)) {
                yesterdayReport = { date: todayRec.date, data: stripPhotos(todayRec.data) };
            } else {
                yesterdayReport = yRec;
            }
            currentReport = {};
            overtimeData = {};
            currentReportDate = todayKey;
            await clearAllStoredImages();
            await saveLocalData();
        } else {
            currentReport = {};
            yesterdayReport = yRec;
            overtimeData = result.overtime || {};
            currentReportDate = todayKey;
            // currentReport was discarded but a malformed/older payload may have
            // left image blobs in IMG_STORE that no db_ref now references. Reclaim
            // them so they don't permanently consume IndexedDB quota.
            await clearAllStoredImages();
        }

        // Migration: unify contractor key "INITI INDAH" → "INTI INDAH"
        // Older builds stored the third contractor under the misspelled key
        // "INITI INDAH". Rename it in place so saved tasks/photos keep working.
        // Also migrate the overtime store, which was previously missed and
        // could silently drop yesterday's "INITI INDAH" overtime value.
        let migrated = migrateContractorKey(currentReport, "INITI INDAH", "INTI INDAH");
        if (yesterdayReport && yesterdayReport.data
            && migrateContractorKey(yesterdayReport.data, "INITI INDAH", "INTI INDAH")) {
            migrated = true;
        }
        if (overtimeData && Object.prototype.hasOwnProperty.call(overtimeData, "INITI INDAH")) {
            // Prefer an existing value under the new key (if both exist).
            if (overtimeData["INTI INDAH"] == null) {
                overtimeData["INTI INDAH"] = overtimeData["INITI INDAH"];
            }
            delete overtimeData["INITI INDAH"];
            migrated = true;
        }
        // Repair tasks corrupted by the v79 saveAndClose bug.
        if (migrateNestedTasks(currentReport)) migrated = true;
        if (yesterdayReport && yesterdayReport.data
            && migrateNestedTasks(yesterdayReport.data)) {
            migrated = true;
        }
        if (migrated) await saveLocalData();
    } catch (e) { console.error("IndexedDB load failed:", e); }
}

function migrateContractorKey(report, oldKey, newKey) {
    if (!report || !Object.prototype.hasOwnProperty.call(report, oldKey)) return false;
    const oldEntry = report[oldKey] || {};
    const newEntry = report[newKey] || {};
    // Merge unit-level entries; if the same unit exists under both, prefer the new key.
    report[newKey] = { ...oldEntry, ...newEntry };
    delete report[oldKey];
    return true;
}

// Repair tasks that got double- (or triple- …) wrapped by the v79
// saveAndClose bug: some saves produced
//   { text: { text: "...", noPrefix?: true } }
// or even
//   { text: { text: { text: "...", ... }, ... }, ... }
// instead of the intended flat { text: "...", noPrefix?: true }.
//
// We unwrap as many layers as needed (capped at MAX_DEPTH to defend
// against accidental cyclic references), preserving any noPrefix flag
// seen at any layer. Healthy tasks ({ text: "string" }) skip the while
// loop entirely, so this migration is a no-op on uncorrupted data.
function migrateNestedTasks(report) {
    if (!report) return false;
    const MAX_DEPTH = 10;
    let migrated = false;
    for (const contractor of Object.keys(report)) {
        const cdata = report[contractor];
        if (!cdata) continue;
        for (const unit of Object.keys(cdata)) {
            const unitData = cdata[unit];
            if (!unitData || !Array.isArray(unitData.tasks)) continue;
            unitData.tasks = unitData.tasks.map(t => {
                if (!t || typeof t !== 'object') return t;
                // Healthy entry → leave untouched.
                if (typeof t.text === 'string') return t;
                // Walk down nested wrappers until we find a string under
                // `.text` or hit MAX_DEPTH. Carry the noPrefix flag if any
                // layer had it set.
                let cur = t;
                let noPrefix = !!cur.noPrefix;
                let depth = 0;
                while (cur && typeof cur === 'object'
                    && cur.text && typeof cur.text === 'object'
                    && depth < MAX_DEPTH) {
                    if (cur.text.noPrefix) noPrefix = true;
                    cur = cur.text;
                    depth++;
                }
                // If we didn't reach a string, give up safely: return the
                // original entry unchanged so we don't silently destroy
                // whatever the user typed.
                if (!cur || typeof cur.text !== 'string') return t;
                migrated = true;
                const fixed = { text: cur.text };
                if (noPrefix) fixed.noPrefix = true;
                return fixed;
            });
        }
    }
    return migrated;
}

// Roll over to a new calendar day WITHOUT a cold start. Mobile PWAs frequently
// resume from the background (or bfcache) without firing DOMContentLoaded — so
// loadLocalData (the only other rollover trigger) never runs, yet the app keeps
// showing yesterday's report. We re-check the day whenever the app becomes
// visible/focused and promote the report if midnight has passed.
async function maybeRolloverForNewDay() {
    try {
        const todayKey = getDateKey();
        if (!currentReportDate) { currentReportDate = todayKey; return; }
        if (currentReportDate === todayKey) return;   // same day — nothing to do
        if (selectedUnit) return;                     // don't disrupt an open editor; retry next time
        // Midnight passed while the app was alive → promote today's report to
        // yesterday (text only) and start a fresh today, mirroring loadLocalData.
        // Only overwrite yesterday when today has content — an empty today must
        // NOT clobber a real yesterday report (that was destroying data).
        if (hasReportContent(currentReport)) {
            yesterdayReport = { date: currentReportDate, data: stripPhotos(currentReport) };
        }
        currentReport = {};
        overtimeData = {};
        currentReportDate = todayKey;
        clearPhotoUrlCache();
        await clearAllStoredImages();
        await saveLocalData();
        renderAllReports();
    } catch (e) { console.error("rollover check failed:", e); }
}

document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") { if (selectedUnit) syncCurrentUnitData(); saveLocalData(); }
    else { maybeRolloverForNewDay(); }   // became visible again — re-check the day
});
// Covers PWA resume-from-background and bfcache restore, where DOMContentLoaded
// does NOT fire but the user expects a fresh day.
window.addEventListener("pageshow", () => { maybeRolloverForNewDay(); });
window.addEventListener("focus", () => { maybeRolloverForNewDay(); });
window.addEventListener("beforeunload", () => {
    if (selectedUnit) syncCurrentUnitData();
    // Best-effort save before unload. IndexedDB transactions started here are
    // not guaranteed to commit, but most browsers will let an already-started
    // transaction finish. `visibilitychange` above is the primary save path.
    saveLocalData();
});

function savePhoto(dataUrl, targetUnit) {
    // The target unit is snapshotted by the caller (capturePhoto / handlePhotoFiles)
    // BEFORE any async decode, so a photo is attributed to the unit that was open
    // when it was taken/picked — not whatever is selected when the save lands.
    // Fall back to the live selection for any legacy caller that omits it.
    if (targetUnit === undefined) targetUnit = selectedUnit;
    if (!targetUnit) {
        console.warn("savePhoto called with no selected unit — discarding capture.");
        return;
    }
    const contractor = getContractor(targetUnit);
    if (contractor === "Unassigned") {
        console.warn("savePhoto: unit has no contractor mapping — discarding capture.", targetUnit);
        return;
    }

    // Save the data URL STRING directly to IndexedDB instead of converting it
    // to a Blob first. Storing strings sidesteps the long-standing iOS Safari
    // bug where Blobs read from IndexedDB get "neutered" after the originating
    // transaction commits — neutered Blobs silently break navigator.share({files}).
    // Strings have no transaction binding, so they stay valid forever.
    (async () => {
        try {
            const id = crypto.randomUUID();
            await saveImageToDB(id, dataUrl);
            if (!currentReport[contractor]) currentReport[contractor] = {};
            if (!currentReport[contractor][targetUnit]) currentReport[contractor][targetUnit] = { tasks: [], photos: [] };
            currentReport[contractor][targetUnit].photos.push({ type: 'db_ref', id: id, timestamp: Date.now() });
            // Only refresh the in-screen preview if the user is still on the
            // same unit they captured for.
            if (selectedUnit === targetUnit) renderPhotoPreview();
            saveLocalData();
        } catch (err) {
            console.error("Save failed:", err);
        }
    })();
}

let _previewGeneration = 0;
async function renderPhotoPreview() {
    // Generation guard: if a newer render starts while this one is awaiting a
    // photo URL, abandon this one so concurrent runs can't both append into the
    // gallery (which would duplicate thumbnails). Mirrors renderAllReports.
    const myGen = ++_previewGeneration;
    const gallery = document.getElementById("preview-gallery");
    gallery.innerHTML = "";
    const contractor = getContractor(selectedUnit);
    if (!currentReport[contractor] || !currentReport[contractor][selectedUnit]) return;

    const photos = currentReport[contractor][selectedUnit].photos;
    for (let i = 0; i < photos.length; i++) {
        const item = photos[i];
        let src = "";
        let photoId = null;
        if (typeof item === 'string') src = item;
        else if (item.type === 'db_ref') {
            const entry = await getPhotoUrl(item.id);
            if (myGen !== _previewGeneration) return; // a newer render superseded us
            if (entry) src = entry.url;
            photoId = item.id;
        }
        if (!src) continue;

        const wrapper = document.createElement("div");
        wrapper.style.cssText = "position:relative; display:inline-block;";
        const img = document.createElement("img");
        img.src = src;
        img.alt = `Photo for ${selectedUnit}`;
        img.className = "preview-img";
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.textContent = "×";
        delBtn.setAttribute("aria-label", "Remove photo");
        // 34px hit target (was 24px) for an easier tap; delete is resolved by
        // photo id (not array index) so it stays correct after other deletions.
        delBtn.style.cssText = "position:absolute; top:4px; right:4px; background:rgba(0,0,0,0.7); color:white; border:none; border-radius:50%; width:34px; height:34px; font-size:20px; cursor:pointer; display:flex; align-items:center; justify-content:center; line-height:1;";
        delBtn.onclick = () => removePhotoById(photoId, item);
        wrapper.appendChild(img);
        wrapper.appendChild(delBtn);
        gallery.appendChild(wrapper);
    }
}

// Remove a preview photo identified by its db_ref id (or, for legacy inline
// photos, the item reference). Resolving the index at click time keeps deletes
// correct even after earlier deletions reindexed the array.
function removePhotoById(photoId, fallbackItem) {
    const contractor = getContractor(selectedUnit);
    const arr = currentReport[contractor] && currentReport[contractor][selectedUnit]
        && currentReport[contractor][selectedUnit].photos;
    if (!arr) return;
    let idx = -1;
    if (photoId) idx = arr.findIndex(p => p && p.type === 'db_ref' && p.id === photoId);
    if (idx < 0) idx = arr.indexOf(fallbackItem);
    if (idx >= 0) removePhoto(idx);
}

// =============================================================
// REPORTS
// =============================================================
function priorityContractorSort(arr) {
    const priorityOrder = ["IADECCO", "YAMATO", "INTI INDAH"];
    return arr.slice().sort((a, b) => {
        const idxA = priorityOrder.indexOf(a);
        const idxB = priorityOrder.indexOf(b);
        if (idxA !== -1 && idxB !== -1) return idxA - idxB;
        if (idxA !== -1) return -1;
        if (idxB !== -1) return 1;
        return a.localeCompare(b);
    });
}

let _renderGeneration = 0;
async function renderAllReports() {
    const thisGen = ++_renderGeneration;
    const container = document.getElementById("reports-container");
    container.innerHTML = "";

    // Object URLs are managed centrally by photoUrlCache (one URL per photo,
    // alive until the photo is deleted or images are wiped). Render-level URL
    // bucket management is therefore no longer needed — leaving these stubs
    // here lets the existing abort/cleanup call sites compile cleanly.
    const myUrls = [];
    const cleanupOnAbort = () => {};

    // Only contractors that actually have a task or photo get a report card.
    // (Opening a unit and closing it with nothing in it leaves an empty entry,
    // which used to render a blank card whose Share button sent just the name.)
    const activeContractors = priorityContractorSort(
        Object.keys(currentReport).filter(c => hasReportContent({ [c]: currentReport[c] })));

    if (activeContractors.length === 0) {
        container.innerHTML = `<p style="text-align:center; color:#6b7280; margin-top:20px;">No reports yet.</p>`;
    } else {
        // Print header (only shown when printing)
        const printHdr = document.createElement("div");
        printHdr.id = "print-header";
        printHdr.textContent = `Construction Log — ${getDateKey()}`;
        container.appendChild(printHdr);

        // Export bar
        const bar = document.createElement("div");
        bar.className = "export-bar";
        bar.style.cssText = "display:flex; gap:8px; margin-bottom:16px; flex-wrap:wrap;";
        bar.innerHTML = `
            <button class="copy-btn" onclick="exportCSV()" style="background:#10b981; color:white; flex:1; min-width:140px; border:none;">📊 Export CSV</button>
            <button class="copy-btn" onclick="exportPDF()" style="background:#ef4444; color:white; flex:1; min-width:140px; border:none;">📄 Save as PDF</button>
        `;
        container.appendChild(bar);

        for (const contractor of activeContractors) {
            const { text, photoData, unitBreakdown } = await generateContractorReportData(contractor, myUrls);
            if (thisGen !== _renderGeneration) { cleanupOnAbort(); return; } // newer render started, abort this one

            // Pre-compute how many share groups this contractor needs. If the OS
            // rejects all photos at once (typical for IADECCO/YAMATO which have
            // many units), we split into multiple Share-to-WA buttons.
            const shareGroups = chunkUnitsForShare(contractor, unitBreakdown);

            const card = document.createElement("div");
            card.className = "report-card";
            card.style.borderLeftColor = getContractorColor(contractor);

            const dateStr = getDateKey().replace(/-/g, '');
            let imagesHtml = `<div class="preview-gallery">`;
            if (photoData) {
                const perUnit = {}; // number each unit's photos from 1
                photoData.forEach((item) => {
                    if (!item.url) return; // guard: never emit <img src=""> if a photo failed to load
                    perUnit[item.unit] = (perUnit[item.unit] || 0) + 1;
                    const filename = `${dateStr}_${item.unit}_${perUnit[item.unit]}.jpg`;
                    imagesHtml += `<a href="${item.url}" download="${filename}"><img src="${item.url}" alt="Site photo ${escapeHtml(item.unit)}" class="preview-img"></a>`;
                });
            }
            imagesHtml += `</div>`;

            // Build one Share-to-WA button per group. Label shows the units
            // that make up the group. Single-group case keeps the generic
            // label. No "(n/N)" annotation — the user explicitly asked not
            // to see one.
            let shareButtonsHtml = '';
            if (shareGroups.length <= 1) {
                shareButtonsHtml = `<button class="copy-btn" data-share-idx="0" style="background:#25D366; color:white;">💬 Share to WA</button>`;
            } else {
                for (let g = 0; g < shareGroups.length; g++) {
                    const grp = shareGroups[g];
                    const label = '💬 ' + (grp.groupLabel ? escapeHtml(grp.groupLabel) : 'Share to WA');
                    shareButtonsHtml += `<button class="copy-btn" data-share-idx="${g}" style="background:#25D366; color:white;">${label}</button>`;
                }
            }

            // Build card HTML without embedding text into onclick attributes
            // (text with newlines/quotes/backticks was breaking HTML attribute parsing).
            // Report text is escaped because custom task names are user-controlled
            // — without escaping, "<script>" in a task would execute on render.
            card.innerHTML = `
                <div class="report-header"><h3>${escapeHtml(contractor)}</h3></div>
                <div class="report-content">${escapeHtml(text)}</div>
                <div class="action-row" style="display:flex; gap:10px; margin-top:10px; flex-wrap:wrap;">
                    <button class="copy-btn" data-action="copy">📋 Copy Text</button>
                    ${shareButtonsHtml}
                    <button class="copy-btn" data-action="save-photos" style="background:#4f46e5; color:white;">📥 Save Photos</button>
                </div>
                <div style="margin-top:10px">${imagesHtml}</div>
            `;

            // Attach event listeners safely via DOM (avoids inline onclick text-escaping bugs)
            const copyBtn = card.querySelector('[data-action="copy"]');
            const saveBtn = card.querySelector('[data-action="save-photos"]');

            copyBtn.addEventListener('click', function () { copyText(this, text); });
            saveBtn.addEventListener('click', function () { saveAllPhotos(photoData); });

            // Wire up Share-to-WA buttons (one per group)
            card.querySelectorAll('[data-share-idx]').forEach(btn => {
                const idx = parseInt(btn.getAttribute('data-share-idx'), 10);
                const group = shareGroups[idx];
                btn.addEventListener('click', function () {
                    if (group) {
                        shareToWhatsApp(group.text, group.photoData);
                    } else {
                        shareToWhatsApp(text, []);
                    }
                });
            });

            container.appendChild(card);
        }
    }

    renderOvertimeSection(container);
    renderYesterdaySection(container);
    // No per-render URL cleanup needed: photoUrlCache owns those URLs and
    // releases them on photo delete / day rollover.
}

// =============================================================
// OVERTIME SECTION
// =============================================================
function renderOvertimeSection(container) {
    const contractors = ["IADECCO", "YAMATO", "INTI INDAH"];

    const section = document.createElement("div");
    section.className = "overtime-section";
    section.style.cssText = "margin-top:24px; padding:20px; background:linear-gradient(135deg, #1e293b, #334155); border-radius:16px; box-shadow:0 4px 16px rgba(0,0,0,0.2);";

    let togglesHtml = '';
    contractors.forEach(c => {
        const current = overtimeData[c] || null;
        const isYes = current === '◯';
        const isNo = current === '×';
        togglesHtml += `
            <div style="display:flex; align-items:center; justify-content:space-between; padding:10px 0; border-bottom:1px solid rgba(255,255,255,0.1);">
                <span style="color:#e2e8f0; font-weight:700; font-size:1rem;">${c}</span>
                <div style="display:flex; gap:8px;">
                    <button class="ot-btn" data-contractor="${c}" data-value="◯"
                        style="width:44px; height:44px; border-radius:50%; border:2px solid ${isYes ? '#22c55e' : '#475569'}; background:${isYes ? 'rgba(34,197,94,0.25)' : 'transparent'}; color:${isYes ? '#22c55e' : '#94a3b8'}; font-size:20px; font-weight:900; cursor:pointer; transition:all 0.2s;">◯</button>
                    <button class="ot-btn" data-contractor="${c}" data-value="×"
                        style="width:44px; height:44px; border-radius:50%; border:2px solid ${isNo ? '#ef4444' : '#475569'}; background:${isNo ? 'rgba(239,68,68,0.25)' : 'transparent'}; color:${isNo ? '#ef4444' : '#94a3b8'}; font-size:20px; font-weight:900; cursor:pointer; transition:all 0.2s;">×</button>
                </div>
            </div>
        `;
    });

    section.innerHTML = `
        <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:12px;">
            <h3 style="color:white; font-weight:900; font-size:1.2rem; margin:0;">⏰ Overtime</h3>
        </div>
        <div class="overtime-toggles">${togglesHtml}</div>
        <div style="margin-top:14px; display:flex; gap:8px;">
            <button class="copy-btn" data-action="ot-copy" style="flex:1; background:rgba(255,255,255,0.1); color:white; border:1px solid rgba(255,255,255,0.2);">📋 Copy</button>
            <button class="copy-btn" data-action="ot-wa" style="flex:1; background:#25D366; color:white;">💬 Share to WA</button>
        </div>
    `;

    // Attach toggle event listeners (update styles in-place, no full re-render)
    section.querySelectorAll('.ot-btn').forEach(btn => {
        btn.addEventListener('click', function () {
            const contractor = this.dataset.contractor;
            const value = this.dataset.value;
            // Toggle: if already selected, deselect; otherwise set
            if (overtimeData[contractor] === value) {
                delete overtimeData[contractor];
            } else {
                overtimeData[contractor] = value;
            }
            saveLocalData();
            // Update all buttons in this section in-place (no page re-render)
            section.querySelectorAll('.ot-btn').forEach(b => {
                const c = b.dataset.contractor;
                const v = b.dataset.value;
                const cur = overtimeData[c] || null;
                if (v === '◯') {
                    const active = cur === '◯';
                    b.style.borderColor = active ? '#22c55e' : '#475569';
                    b.style.background = active ? 'rgba(34,197,94,0.25)' : 'transparent';
                    b.style.color = active ? '#22c55e' : '#94a3b8';
                } else {
                    const active = cur === '×';
                    b.style.borderColor = active ? '#ef4444' : '#475569';
                    b.style.background = active ? 'rgba(239,68,68,0.25)' : 'transparent';
                    b.style.color = active ? '#ef4444' : '#94a3b8';
                }
            });
        });
    });

    // Copy button
    const copyBtn = section.querySelector('[data-action="ot-copy"]');
    copyBtn.addEventListener('click', function () {
        const text = generateOvertimeText();
        copyText(this, text);
    });

    // WA share button
    const waBtn = section.querySelector('[data-action="ot-wa"]');
    waBtn.addEventListener('click', function () {
        shareOvertimeToWA();
    });

    container.appendChild(section);
}

function generateOvertimeText() {
    const contractors = ["IADECCO", "YAMATO", "INTI INDAH"];
    let lines = ["Overtime"];
    contractors.forEach(c => {
        const val = overtimeData[c] || '-';
        lines.push(`${c}：${val}`);
    });
    return lines.join('\n');
}

function openWhatsAppWithText(text) {
    const a = document.createElement('a');
    a.href = `whatsapp://send?text=${encodeURIComponent(text)}`;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
}

function shareOvertimeToWA() {
    // Share via the SAME path as the daily report — the native share sheet
    // (navigator.share) when available, deep-link fallback otherwise — instead
    // of going straight to the whatsapp:// text deep link. Kept synchronous (no
    // async/await) so the user gesture survives for navigator.share().
    shareToWhatsApp(generateOvertimeText(), []);
}

function renderYesterdaySection(container) {
    if (!yesterdayReport || !yesterdayReport.data) return;
    const yContractors = priorityContractorSort(Object.keys(yesterdayReport.data));
    if (yContractors.length === 0) return;

    const section = document.createElement("div");
    section.style.cssText = "margin-top:32px; padding-top:16px; border-top:2px dashed #cbd5e1;";
    section.innerHTML = `<h3 style="color:#6b7280; text-align:center; margin-bottom:16px; font-weight:800;">📅 Yesterday (${yesterdayReport.date})</h3>`;

    for (const contractor of yContractors) {
        const cdata = yesterdayReport.data[contractor];
        const units = Object.keys(cdata).sort(naturalSort);
        let body = "";
        for (const unit of units) {
            const tasks = (cdata[unit] && cdata[unit].tasks) ? cdata[unit].tasks : [];
            if (tasks.length > 0) {
                body += `${unit}:\n`;
                tasks.forEach(t => {
                    const line = t.noPrefix ? t.text : `-${t.text}`;
                    body += `${line}\n`;
                });
                body += `\n`;
            }
        }
        if (!body) continue;
        const fullText = `${contractor}\n${body}`.trim();

        const card = document.createElement("div");
        card.className = "report-card";
        card.style.borderLeftColor = getContractorColor(contractor);
        card.style.opacity = "0.85";
        card.innerHTML = `
            <div class="report-header"><h3>${escapeHtml(contractor)}</h3></div>
            <div class="report-content">${escapeHtml(fullText)}</div>
            <div class="action-row" style="display:flex; gap:10px; margin-top:10px; flex-wrap:wrap;">
                <button class="copy-btn" data-action="copy">📋 Copy Text</button>
            </div>
        `;
        const copyBtn = card.querySelector('[data-action="copy"]');
        copyBtn.addEventListener('click', function () { copyText(this, fullText); });
        section.appendChild(card);
    }
    container.appendChild(section);
}

async function generateContractorReportData(contractor, urlSink) {
    // urlSink is kept for backward compatibility with callers from older builds.
    // The new photoUrlCache owns Object URL lifetimes, so we no longer push
    // per-render URLs into a sink that gets revoked on the next render.
    void urlSink;
    const data = currentReport[contractor];
    const units = Object.keys(data).sort(naturalSort);
    let allPhotoData = [];
    let body = "";
    const unitBreakdown = []; // [{ unit, taskText, photos: [{url, unit, blob}, ...] }]

    for (const unit of units) {
        const unitData = data[unit];
        const unitPhotos = [];
        for (const photo of unitData.photos) {
            let url = "";
            let fileBlob = null;
            if (typeof photo === 'string') {
                url = photo;
                // Decode once and cache, instead of re-fetching/re-decoding the
                // same data URL on every render.
                fileBlob = _stringBlobCache.get(photo) || null;
                if (!fileBlob) {
                    try {
                        fileBlob = dataURLToBlob(photo);
                        _stringBlobCache.set(photo, fileBlob);
                    } catch (e) {
                        console.warn('Legacy string-photo decode failed:', e);
                    }
                }
            }
            let cacheEntry = null;
            if (photo.type === 'db_ref') {
                cacheEntry = await getPhotoUrl(photo.id);
                if (cacheEntry) {
                    url = cacheEntry.url;
                    fileBlob = cacheEntry.blob;
                }
            }
            if (url) {
                // Bind shareBlob via a live getter so callers (shareToWhatsApp)
                // see the resized variant as soon as the background resize
                // completes, without us having to re-render reports.
                const item = { url, unit, blob: fileBlob };
                if (cacheEntry) {
                    Object.defineProperty(item, 'shareBlob', {
                        get: () => cacheEntry.shareBlob,
                        enumerable: true,
                    });
                }
                allPhotoData.push(item);
                unitPhotos.push(item);
            }
        }
        let taskText = "";
        if (unitData.tasks.length > 0) {
            taskText = `${unit}:\n`;
            unitData.tasks.forEach(t => {
                // noPrefix tasks (e.g. "IADECCO will cast concrete ... tomorrow.")
                // are emitted as-is, without the leading "-".
                const line = t.noPrefix ? t.text : `-${t.text}`;
                taskText += `${line}\n`;
            });
            body += taskText + `\n`;
        }
        unitBreakdown.push({ unit, taskText, photos: unitPhotos });
    }

    const fullText = `${contractor}\n${body}`.trim();
    return { text: fullText, photoData: allPhotoData, unitBreakdown };
}

// =============================================================
// SHARE CHUNKING
// =============================================================
// Background: navigator.canShare({files}) returns true at the OS layer even
// when the actual share() will reject. On Chrome Android PWA the failure
// mode is NotAllowedError ("Permission denied"), and user testing
// pinpointed the threshold to file COUNT: 10 photos succeed, 11+ fail
// — total bytes are not the dominant constraint, so we sub-chunk purely by
// file count (MAX_FILES_PER_SHARE).
const MAX_FILES_PER_SHARE = 10;

// Hard-coded share groupings per contractor, chosen by the user.
// Each contractor's units are split into the explicit groups below — the
// share UI renders one button per group, in the order listed here. Inside
// a group, if the combined photo count exceeds MAX_FILES_PER_SHARE we still
// sub-chunk that group into numbered parts.
const SHARE_GROUPS_PER_CONTRACTOR = {
    "IADECCO": [
        ["Unit1", "Unit8", "Unit9", "Unit10"],
        ["Unit11", "Unit14", "Unit15"]
    ],
    "YAMATO": [
        ["Unit2", "Unit3A", "Unit12A", "Unit12B"],
        ["Unit16", "Unit17", "Unit18", "Unit19"]
    ],
    "INTI INDAH": [
        ["Unit3B", "Unit5", "Unit6", "Unit7"]
    ]
};

function chunkUnitsForShare(contractor, unitBreakdown) {
    const groups = [];

    // Build a lookup: unit name → its unitBreakdown entry.
    const unitMap = new Map(unitBreakdown.map(ub => [ub.unit, ub]));

    // Determine this contractor's share groupings. Falls back to "one big
    // group per contractor" only for unrecognised contractors (shouldn't
    // happen for IADECCO / YAMATO / INTI INDAH).
    const plan = SHARE_GROUPS_PER_CONTRACTOR[contractor]
        || [unitBreakdown.map(ub => ub.unit)];

    for (let planIdx = 0; planIdx < plan.length; planIdx++) {
        const unitNames = plan[planIdx];
        const groupLabel = unitNames.join(', ');

        // Build a per-photo item list (preserves unit info on every photo)
        // and a separate list of units that contribute only tasks, no photos.
        // Tasks-only units ride along with the FIRST sub-chunk's text so
        // their tasks still reach the recipient.
        const items = []; // [{ unit, taskText, file, photo }]
        const tasksOnlyUnits = []; // [{ unit, taskText }]
        for (const name of unitNames) {
            const ub = unitMap.get(name);
            if (!ub) continue;
            const photosWithBlob = ub.photos.filter(p => p.blob);
            if (photosWithBlob.length === 0) {
                if (ub.taskText) tasksOnlyUnits.push({ unit: ub.unit, taskText: ub.taskText });
                continue;
            }
            for (let i = 0; i < photosWithBlob.length; i++) {
                // Files are built later (at share time) in shareToWhatsApp from
                // photoData, so we don't pre-build (and double-build) them here —
                // doing so eagerly also captured full-size blobs before the
                // background share-resize finished.
                items.push({
                    unit: ub.unit,
                    taskText: ub.taskText,
                    photo: photosWithBlob[i],
                });
            }
        }

        // Nothing at all in this plan group → skip its button entirely.
        if (items.length === 0 && tasksOnlyUnits.length === 0) continue;

        // Text-only group (no photos for any unit in this plan group today).
        if (items.length === 0) {
            const unitBlocks = tasksOnlyUnits.map(u => u.taskText.trimEnd());
            // Join unit blocks with a blank line between them so the recipient
            // can visually separate each unit (matches Copy Text formatting).
            const text = unitBlocks.length > 0
                ? `${contractor}\n${unitBlocks.join('\n\n')}`
                : contractor;
            groups.push({
                groupLabel,
                planIdx,
                text,
                files: [],
                photoData: [],
                partIndex: 0,
                partTotal: 1
            });
            continue;
        }

        // Group has photos → emit one share per MAX_FILES_PER_SHARE-sized
        // sub-chunk. Each unit's tasks are shown ONCE, in the first sub-chunk
        // where its photos appear (tasks-only units in the first sub-chunk), and
        // the task blocks are emitted in the configured PLAN order (Unit1, Unit8,
        // …) — NOT photo order and NOT "tasks-only first" — so the text always
        // reads in the same order the units are listed, whether or not a unit has
        // a photo.
        const totalParts = Math.ceil(items.length / MAX_FILES_PER_SHARE);
        const tasksShown = new Set();
        const tasksOnlySet = new Set(tasksOnlyUnits.map(u => u.unit));

        for (let partIdx = 0; partIdx < totalParts; partIdx++) {
            const start = partIdx * MAX_FILES_PER_SHARE;
            const end = Math.min(start + MAX_FILES_PER_SHARE, items.length);
            const partItems = items.slice(start, end);
            const unitsWithPhotosHere = new Set(partItems.map(it => it.unit));

            // Walk the units in PLAN order and include each one's task block if it
            // belongs in this chunk (its photos first appear here, or — for a
            // tasks-only unit — in the first chunk). This keeps the text order
            // identical to the configured unit order.
            const unitBlocks = [];
            for (const name of unitNames) {
                if (tasksShown.has(name)) continue;
                const ub = unitMap.get(name);
                if (!ub) continue;
                const photosFirstHere = unitsWithPhotosHere.has(name);
                const isTasksOnly = tasksOnlySet.has(name);
                if (!(photosFirstHere || (partIdx === 0 && isTasksOnly))) continue;
                tasksShown.add(name);
                if (ub.taskText) {
                    unitBlocks.push(ub.taskText.trimEnd());
                } else {
                    // Photos but no tasks → at least show the unit name so the
                    // recipient knows whose photos these are.
                    unitBlocks.push(`${name}:`);
                }
            }
            const text = unitBlocks.length > 0
                ? `${contractor}\n${unitBlocks.join('\n\n')}`
                : contractor;

            groups.push({
                groupLabel,
                planIdx,
                text,
                files: [],
                photoData: partItems.map(it => it.photo),
                partIndex: partIdx,
                partTotal: totalParts
            });
        }
    }

    if (groups.length === 0) {
        // Nothing to share — still emit one text-only group so the card
        // shows a Share-to-WA button.
        groups.push({
            groupLabel: '',
            planIdx: 0,
            text: contractor,
            files: [],
            photoData: [],
            partIndex: 0,
            partTotal: 1
        });
    }
    return groups;
}

// Share to WhatsApp.
//
// CRITICAL: navigator.share() consumes user activation, so the Web Share API
// can only be invoked ONCE per click. v59/v60 tried files-first then text on
// failure, but the second call always threw NotAllowedError ("must be handling
// a user gesture") on Android — and that NotAllowedError overwrote the real
// reason for the first failure in our diagnostic display. v61 calls
// navigator.share() exactly once, decides the payload up front from canShare,
// and falls back to the whatsapp:// deep link (which doesn't need a gesture)
// if that one call fails.
//
// We also avoid async/await on the gesture-bearing path. Some browser builds
// schedule the body of an `async function` as a microtask instead of running
// it synchronously when called — if that happens, the user gesture is gone by
// the time navigator.share() is invoked. Plain promise chains keep share() in
// the synchronous portion of the click handler.
function shareToWhatsApp(text, photoData) {
    if (!navigator.share) {
        // Desktop or unsupported browser fallback
        openWhatsAppWithText(text);
        return;
    }

    // Build files. Caller (renderAllReports) has already capped photoData to
    // MAX_FILES_PER_SHARE via chunkUnitsForShare. We prefer `shareBlob` (the
    // smaller, resized variant produced by getPhotoUrl in the background)
    // when it's ready, falling back to the original `blob` if not.
    const files = [];
    if (photoData && photoData.length > 0) {
        const dateStr = getDateKey().replace(/-/g, '');
        const perUnit = {}; // number each unit's photos from 1 (not the running total)
        for (let i = 0; i < photoData.length; i++) {
            const sourceBlob = photoData[i].shareBlob || photoData[i].blob;
            if (sourceBlob) {
                const unit = photoData[i].unit;
                perUnit[unit] = (perUnit[unit] || 0) + 1;
                const filename = `${dateStr}_${unit}_${perUnit[unit]}.jpg`;
                files.push(new File([sourceBlob], filename, { type: 'image/jpeg' }));
            }
        }
    }

    const hasFiles = files.length > 0 && navigator.canShare && navigator.canShare({ files });
    const payload = hasFiles
        ? { title: 'Construction Report', text, files }
        : { title: 'Construction Report', text };

    const totalBytes = files.reduce((s, f) => s + (f.size || 0), 0);

    navigator.share(payload).then(
        () => {
            recordShareDiag(null); // clear previous diagnostic on success
        },
        (err) => {
            if (err && err.name === 'AbortError') return; // user cancelled
            recordShareDiag({
                stage: hasFiles ? 'files' : 'text',
                name: err && err.name,
                message: err && err.message,
                fileCount: files.length,
                totalBytes: totalBytes,
                textLength: (text || '').length,
                ts: Date.now()
            });
            console.warn('navigator.share failed:', err && err.name, err && err.message);
            // Single-shot share failed. Open WhatsApp via deep link so at least
            // the text reaches the recipient. We do NOT call navigator.share
            // again — the gesture has been consumed.
            openWhatsAppWithText(text);
        }
    );
}

// =============================================================
// SHARE DIAGNOSTICS
// =============================================================
// When navigator.share({files}) silently fails on iOS, the only signal is
// in console — which mobile users can't see. We persist the most recent
// share error to localStorage so renderShareDiag() can surface it as a
// small footer line under the version label.
const SHARE_DIAG_KEY = 'construction_log_share_diag';

function getEnvSnapshot() {
    // Collected at runtime so the diagnostic line includes enough context
    // to tell whether the failure is browser / WebView / in-app related.
    const ua = (navigator.userAgent || '').slice(0, 200);
    let mode = 'browser';
    try {
        if (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) mode = 'standalone-pwa';
        else if (window.matchMedia && window.matchMedia('(display-mode: minimal-ui)').matches) mode = 'minimal-ui';
    } catch (_) {}
    const hasShare = !!navigator.share;
    const hasCanShare = !!(navigator.canShare);
    // Brave exposes navigator.brave with an isBrave() method. Detecting it
    // synchronously is enough — the mere presence of navigator.brave means
    // the user is on Brave, which restricts Web Share for files via Shields.
    const isBrave = !!(navigator.brave && typeof navigator.brave.isBrave === 'function');
    return { ua, mode, hasShare, hasCanShare, isBrave };
}

function recordShareDiag(info) {
    try {
        if (info === null) {
            localStorage.removeItem(SHARE_DIAG_KEY);
        } else {
            // Always attach the env snapshot so we know the runtime context
            // any failure happened in.
            info.env = getEnvSnapshot();
            localStorage.setItem(SHARE_DIAG_KEY, JSON.stringify(info));
        }
        renderShareDiag();
    } catch (_) { /* localStorage may be unavailable */ }
}

function renderShareDiag() {
    const el = document.getElementById('share-diag');
    if (!el) return;
    let raw;
    try { raw = localStorage.getItem(SHARE_DIAG_KEY); } catch (_) { raw = null; }
    if (!raw) { el.innerHTML = ''; return; }
    try {
        const info = JSON.parse(raw);
        const when = new Date(info.ts).toLocaleTimeString();
        let line1 = `[${when}] share(${info.stage}) failed: ${info.name || 'unknown'}`;
        if (info.message) line1 += ` — ${info.message}`;
        if (info.fileCount != null) {
            line1 += ` (files=${info.fileCount}`;
            if (info.totalBytes != null) line1 += `, bytes=${(info.totalBytes / 1024 / 1024).toFixed(2)}MB`;
            line1 += `, text=${info.textLength})`;
        }

        let line2 = '';
        if (info.env) {
            line2 = `env: ${info.env.mode}, share=${info.env.hasShare}, canShare=${info.env.hasCanShare}`;
            if (info.env.isBrave) line2 += ', brave=true';
            if (info.env.ua) line2 += `\nUA: ${info.env.ua}`;
        }

        let braveNote = '';
        if (info.env && info.env.isBrave) {
            braveNote = 'Brave detected: Shields blocks file sharing. Tap the lion icon 🦁 in the address bar → set Shields to "Down", then reload.';
        }

        // Rebuild the diagnostic block from scratch.
        el.innerHTML = '';

        const top = document.createElement('div');
        top.textContent = line1;
        el.appendChild(top);

        if (braveNote) {
            const note = document.createElement('div');
            note.style.color = '#b45309';      // amber
            note.style.background = '#fef3c7';
            note.style.padding = '6px 8px';
            note.style.borderRadius = '6px';
            note.style.marginTop = '6px';
            note.style.fontSize = '0.72rem';
            note.textContent = braveNote;
            el.appendChild(note);
        }

        const bottom = document.createElement('div');
        bottom.style.color = '#6b7280';
        bottom.style.fontSize = '0.65rem';
        bottom.style.marginTop = '4px';
        bottom.style.whiteSpace = 'pre-wrap';
        bottom.textContent = line2;
        el.appendChild(bottom);

        // Copy-to-clipboard button so the user doesn't have to retype the
        // long diagnostic when reporting it back.
        const actionRow = document.createElement('div');
        actionRow.style.marginTop = '6px';
        const copyBtn = document.createElement('button');
        copyBtn.textContent = '📋 Copy diagnostics';
        copyBtn.style.cssText = 'background:#f3f4f6; color:#374151; border:1px solid #d1d5db; padding:6px 12px; border-radius:6px; font-size:0.7rem; cursor:pointer;';
        copyBtn.addEventListener('click', function () {
            const full = `${line1}\n${braveNote ? braveNote + '\n' : ''}${line2}`;
            copyText(this, full);
        });
        actionRow.appendChild(copyBtn);
        el.appendChild(actionRow);
    } catch (_) {
        el.innerHTML = '';
    }
}

function exportCSV() {
    const dateKey = getDateKey();
    const rows = [["Date", "Contractor", "Unit", "Task"]];
    const sortedContractors = priorityContractorSort(Object.keys(currentReport));
    for (const contractor of sortedContractors) {
        const cdata = currentReport[contractor] || {};
        const units = Object.keys(cdata).sort(naturalSort);
        for (const unit of units) {
            const tasks = (cdata[unit] && cdata[unit].tasks) ? cdata[unit].tasks : [];
            for (const t of tasks) {
                rows.push([dateKey, contractor, unit, (t && t.text) ? t.text : ""]);
            }
        }
    }
    if (rows.length === 1) {
        alert("No tasks to export.");
        return;
    }
    const csv = rows.map(r => r.map(cell => {
        let s = String(cell);
        // Neutralize spreadsheet formula injection: a cell beginning with a
        // formula trigger is prefixed with an apostrophe so Excel/Sheets treat
        // it as literal text instead of evaluating it.
        if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    }).join(",")).join("\r\n");
    // Prepend BOM so Excel reads UTF-8 correctly
    const blob = new Blob(["﻿" + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `construction_log_${dateKey.replace(/-/g, '')}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) { } }, 5000);
}

function exportPDF() {
    // Use the browser's native Print → "Save as PDF" — works on iOS/Android/Desktop without external libs
    window.print();
}

async function saveAllPhotos(photoData) {
    if (!photoData || photoData.length === 0) {
        alert("No photos to save.");
        return;
    }

    const dateStr = getDateKey().replace(/-/g, '');

    // Always use direct download — never navigator.share (which opens WhatsApp)
    const tempUrls = [];
    const perUnit = {}; // number each unit's photos from 1
    for (let i = 0; i < photoData.length; i++) {
        try {
            // Use the already-decoded blob from the cache directly; only fall
            // back to re-fetching the Object URL if it's somehow absent.
            const blob = photoData[i].blob || await (await fetch(photoData[i].url)).blob();
            const unit = photoData[i].unit;
            perUnit[unit] = (perUnit[unit] || 0) + 1;
            const filename = `${dateStr}_${unit}_${perUnit[unit]}.jpg`;
            const url = URL.createObjectURL(blob);
            tempUrls.push(url);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            await new Promise(r => setTimeout(r, 300));
        } catch (e) {
            console.error('Photo save failed:', e);
        }
    }
    setTimeout(() => {
        tempUrls.forEach(u => { try { URL.revokeObjectURL(u); } catch (_) { } });
    }, 5000);
}



// =============================================================
// WHATSAPP IMPORT — paste a contractor's message, parse "Unit N" headings and
// numbered task lines, preview, then add the tasks to each unit.
// =============================================================
let _waParsed = null; // [{ unit, tasks: [{ text, dup }] }]

function openWaImport() {
    document.getElementById("wa-import-text").value = "";
    document.getElementById("wa-import-preview").innerHTML = "";
    document.getElementById("wa-import-add").classList.add("hidden");
    const ocrStatus = document.getElementById("wa-ocr-status");
    if (ocrStatus) { ocrStatus.textContent = ""; ocrStatus.classList.add("hidden"); }
    _waParsed = null;
    document.getElementById("wa-import-modal").classList.remove("hidden");
}

function closeWaImport() {
    document.getElementById("wa-import-modal").classList.add("hidden");
    _waParsed = null;
}

// "8" / "12a" → "Unit8" / "Unit12A" if it is a known unit, else null.
function _waUnitName(token) {
    const m = String(token).trim().match(/^(\d+)\s*([a-z]?)$/i);
    if (!m) return null;
    // parseInt drops leading zeros: "08" → Unit8, "012A" → Unit12A.
    const name = "Unit" + parseInt(m[1], 10) + m[2].toUpperCase();
    return units.includes(name) ? name : null;
}

// Remove WhatsApp formatting marks: *bold*, _italic_, `mono` / ```mono```.
// ~strikethrough~ means "cancelled", so that text is dropped entirely.
// A "~" between digits (a range like "14~15") is kept.
function stripWaMarkup(s) {
    return String(s)
        .replace(/`/g, "")
        .replace(/\*/g, "")
        .replace(/(^|[\s(])_(?=\S)([^_]*?\S)_(?=$|[\s).,:;!?])/g, "$1$2")
        .replace(/(^|[\s(])~(?=\S)([^~]*?\S)~(?=$|[\s).,:;!?])/g, "$1");
}

// Pure parser (no side effects) so it can be tested on its own.
function parseWaReport(text) {
    const order = [];              // unit names in first-seen order
    const byUnit = new Map();      // unit → [task text]
    const warnings = [];
    let current = null;            // array of unit names the following tasks belong to
    let orphanLines = 0;

    for (const raw of String(text || "").split(/\r?\n/)) {
        const line = stripWaMarkup(raw).replace(/\s+/g, " ").trim();
        if (!line) continue;

        // Heading: "Unit 8", "Unit 8:", "*Unit 08*", "Units 14 & 15", "Unit 14-15",
        // "Unit 3A" — emoji/symbols before it (e.g. "🏠 Unit 8") are ignored.
        const headLine = line.replace(/^[^\p{L}\p{N}]+/u, "");
        const h = headLine.match(/^units?\.?\s*(.+?)\s*[:.]?$/i);
        if (h) {
            const tokens = h[1].split(/\s*(?:&|,|\/|-|~|\band\b)\s*/i).filter(Boolean);
            if (tokens.length && tokens.every(t => /^\d+\s*[a-z]?$/i.test(t))) {
                current = [];
                for (const t of tokens) {
                    const name = _waUnitName(t);
                    if (name) current.push(name);
                    else warnings.push(`Unknown unit "Unit ${t}" — its tasks were skipped.`);
                }
                for (const name of current) {
                    if (!byUnit.has(name)) { byUnit.set(name, []); order.push(name); }
                }
                continue;
            }
        }

        // Task line: strip "1." / "1)" / "-" / "•" bullets.
        const task = line.replace(/^(?:\d+\s*[.)]|[-•*・])\s*/, "").trim();
        if (!task) continue;
        if (!current) { orphanLines++; continue; }
        for (const name of current) byUnit.get(name).push(task);
    }

    if (orphanLines) warnings.push(`${orphanLines} line(s) before the first "Unit" heading were ignored.`);
    return { units: order.map(u => ({ unit: u, tasks: byUnit.get(u) })), warnings };
}

// Spelling fixes + common Indonesian construction terms → English.
// [pattern, replacement]. Applied in order, case-insensitive, whole words; multi-
// word phrases come before the single words they contain. Extend freely.
const WA_CORRECTIONS = [
    // --- Indonesian phrases ---
    [/\bkamar mandi\b/gi, "bathroom"],
    [/\blantai dasar\b/gi, "ground floor"],
    [/\blantai\s*1\b/gi, "1st floor"],
    [/\blantai\s*2\b/gi, "2nd floor"],
    [/\blantai\s*3\b/gi, "3rd floor"],
    [/\bpemasangan\b/gi, "installation of"],
    [/\bpengecatan\b/gi, "painting"],
    [/\bpengecoran\b/gi, "casting concrete"],
    [/\bpembesian\b/gi, "rebar installation"],
    [/\bpembersihan\b/gi, "cleaning"],
    [/\bperbaikan\b/gi, "repair"],
    [/\bplesteran\b|\bplester\b/gi, "plastering"],
    [/\bacian\b/gi, "skim coat"],
    [/\bplafon(d)?\b/gi, "ceiling"],
    [/\bdinding\b/gi, "wall"],
    [/\blantai\b/gi, "floor"],
    [/\bkeramik\b/gi, "ceramic"],
    [/\bbekisting\b/gi, "formwork"],
    [/\bgalian\b/gi, "excavation"],
    [/\bkusen\b/gi, "frame"],
    [/\bpintu\b/gi, "door"],
    [/\bjendela\b/gi, "window"],
    [/\btangga\b/gi, "stair"],
    [/\batap\b/gi, "roof"],
    [/\blistrik\b/gi, "electrical"],
    [/\bkabel\b/gi, "cable"],
    [/\blampu\b/gi, "light"],
    [/\bsaklar\b/gi, "switch"],
    [/\bpipa\b/gi, "pipe"],
    [/\bpartisi\b/gi, "partition"],
    [/\bfasad(e)?\b/gi, "facade"],
    [/\buntuk\b/gi, "for"],
    [/\bdan\b/gi, "and"],
    // --- Spelling / wording ---
    // Words OCR tends to glue together.
    [/\brepairingwall\b/gi, "repairing wall"],
    [/\bwalltiles?\b/gi, "wall tiles"],
    [/\bfloortiles?\b/gi, "floor tiles"],
    [/\bsk(?:i)?mcoat(?:ing)?wall\b/gi, "skim coat wall"],
    [/\bsk(?:i)?mcoat(?:ing)?\b/gi, "skim coat"],
    [/\bskim[\s-]?coating\b/gi, "skim coat"],
    [/\bslo+pe\b/gi, "slope"],
    [/\b(?:ci+l+ing|cel+ing|cie+ling|ceil+ling|ceilling)\b/gi, "ceiling"],
    [/\bdraying\b/gi, "drying"],
    [/\bgroun?t(h)?ing\b/gi, "grouting"],
    [/\bplest(e)?ring\b|\bplastring\b/gi, "plastering"],
    [/\binstal+ation\b|\binstal+asi\b/gi, "installation"],
    [/\bseramic\b|\bceramik\b/gi, "ceramic"],
    [/\bwaterpro+f+ing\b/gi, "waterproofing"],
    [/\bscaf+olding\b/gi, "scaffolding"],
    [/\bpai?ting\b/gi, "painting"],
    [/\bsanitari\b/gi, "sanitary"],
];

// Normalise floor references to the app's codes: GF / 1F / 2F / 3F / RF.
//   "the 1st and ground floor" → "1F and GF", "3rd, 2nd and 1st floor" → "3F, 2F and 1F",
//   "(GF and 1st)" → "(GF and 1F)", "Lt 2" → "2F", "roof floor" → "RF".
const _FLOOR_TOKEN = "(?:ground|first|second|third|\\d+(?:st|nd|rd|th))";
function _floorCode(tok) {
    const t = tok.toLowerCase();
    if (t === "ground") return "GF";
    const word = { first: 1, second: 2, third: 3 }[t];
    if (word) return word + "F";
    return parseInt(t, 10) + "F";
}
function normalizeFloors(s) {
    // 1) A list of floors ending in "floor(s)" → codes, dropping the word "floor".
    const listRe = new RegExp(
        `\\b${_FLOOR_TOKEN}(?:\\s*(?:,|&|\\/|\\band\\b)\\s*${_FLOOR_TOKEN})*\\s+floors?\\b`, "gi");
    s = s.replace(listRe, m => m.replace(/\s+floors?$/i, "")
        .replace(new RegExp(`\\b${_FLOOR_TOKEN}\\b`, "gi"), _floorCode));
    // 2) Roof floor, Indonesian "Lt 2", and leftover ordinals ("GF and 1st").
    s = s.replace(/\broof\s*(?:top\s*)?floors?\b/gi, "RF");
    s = s.replace(/\blt\.?\s*(\d+)\b/gi, (_, n) => parseInt(n, 10) + "F");
    s = s.replace(/\b(\d+)(?:st|nd|rd|th)\b/gi, (_, n) => parseInt(n, 10) + "F");
    // 3) "on the 2F" → "on 2F".
    s = s.replace(/\bthe\s+(?=(?:GF|RF|\d+F)\b)/gi, "");
    // 4) Lists of floors in low→high order: "3F, 2F and 1F" → "1F, 2F and 3F".
    //    (A range like "3F to 2F" is not a list and is left alone.)
    const rank = c => c === "GF" ? 0 : c === "RF" ? 99 : parseInt(c, 10);
    s = s.replace(/\b(?:GF|RF|\d+F)(?:\s*(?:,|&|\band\b)\s*(?:GF|RF|\d+F)\b)+/g, m => {
        const codes = [...new Set(m.match(/\b(?:GF|RF|\d+F)\b/g))].sort((a, b) => rank(a) - rank(b));
        return _joinList(codes);
    });
    // 5) Parentheses holding ONLY floors become a plain phrase:
    //    "Painting wall (GF and 1F)" → "Painting wall on GF and 1F".
    //    Mixed content like "(2F and 3F/stair)" or "(3F to 2F)" is kept as-is.
    s = s.replace(/\s*\(\s*((?:GF|RF|\d+F)(?:\s*(?:,|&|\band\b)\s*(?:GF|RF|\d+F))*)\s*\)/g, " on $1");
    // 6) Same preposition as the app's own tasks: "in 1F" / "at GF" → "on 1F" / "on GF".
    s = s.replace(/\b(?:in|at)\s+(?=(?:GF|RF|\d+F)\b)/gi, "on ");
    return s;
}

// Returns the corrected task text. Keeps a capitalised word capitalised and
// starts the task with a capital letter; drops a single trailing period.
function correctWaText(text) {
    let s = String(text);
    for (const [re, rep] of WA_CORRECTIONS) {
        s = s.replace(re, m => (m[0] === m[0].toUpperCase() && m[0] !== m[0].toLowerCase())
            ? rep[0].toUpperCase() + rep.slice(1) : rep);
    }
    s = normalizeFloors(s);
    s = s.replace(/\s+/g, " ").trim().replace(/(?<!\.)\.$/, "");
    if (s) s = s[0].toUpperCase() + s.slice(1);
    return s;
}

function readWaImport() {
    const { units: parsed, warnings } = parseWaReport(document.getElementById("wa-import-text").value);
    const norm = s => s.toLowerCase().replace(/\s+/g, " ").trim();
    _waParsed = parsed.map(({ unit, tasks }) => {
        const contractor = getContractor(unit);
        const existing = new Set(((currentReport[contractor] && currentReport[contractor][unit]
            && currentReport[contractor][unit].tasks) || []).map(t => norm((t && t.text) || "")));
        const seen = new Set();
        return {
            unit,
            tasks: tasks.map(original => {
                const text = correctWaText(original);
                const dup = existing.has(norm(text)) || existing.has(norm(original)) || seen.has(norm(text));
                seen.add(norm(text));
                return { text, original, dup };
            })
        };
    });

    const preview = document.getElementById("wa-import-preview");
    let html = warnings.map(w => `<div class="wa-warn">${escapeHtml(w)}</div>`).join("");
    let addable = 0;
    _waParsed.forEach((u, ui) => {
        html += `<div class="wa-preview-unit"><h4>${escapeHtml(u.unit)} <span style="color:#6b7280; font-weight:600; font-size:0.8rem;">(${escapeHtml(getContractor(u.unit))})</span></h4>`;
        u.tasks.forEach((t, ti) => {
            if (!t.dup) addable++;
            const changed = norm(t.text) !== norm(t.original);
            html += `<div class="wa-preview-task${t.dup ? " dup" : ""}">
                <input type="checkbox" data-u="${ui}" data-t="${ti}" ${t.dup ? "disabled" : "checked"} aria-label="Include task">
                <div style="flex:1; min-width:0;">
                    ${t.dup
                        ? `<span>${escapeHtml(t.text)} (already added)</span>`
                        : `<textarea class="wa-edit" rows="1" data-u="${ui}" data-t="${ti}" aria-label="Task text">${escapeHtml(t.text)}</textarea>`}
                    ${changed && !t.dup ? `<div class="wa-orig">was: ${escapeHtml(t.original)}</div>` : ""}
                </div></div>`;
        });
        html += `</div>`;
    });
    if (!_waParsed.length) html += `<div class="wa-warn">No "Unit" headings found. Each block should start with a line like "Unit 8".</div>`;
    preview.innerHTML = html;
    // Grow each task box to fit its text (wraps long tasks instead of cutting them off).
    const fit = el => { el.style.height = "auto"; el.style.height = el.scrollHeight + "px"; };
    preview.querySelectorAll("textarea.wa-edit").forEach(el => { fit(el); el.addEventListener("input", () => fit(el)); });

    const addBtn = document.getElementById("wa-import-add");
    addBtn.textContent = `Add ${addable} task${addable === 1 ? "" : "s"}`;
    addBtn.classList.toggle("hidden", addable === 0);
}

async function applyWaImport() {
    if (!_waParsed) return;
    const boxes = document.querySelectorAll("#wa-import-preview input[type=checkbox]");
    let added = 0;
    boxes.forEach(box => {
        if (!box.checked || box.disabled) return;
        const u = _waParsed[+box.dataset.u];
        const edit = document.querySelector(`#wa-import-preview .wa-edit[data-u="${box.dataset.u}"][data-t="${box.dataset.t}"]`);
        const text = ((edit ? edit.value : u.tasks[+box.dataset.t].text) || "").replace(/\s+/g, " ").trim();
        if (!text) return;
        const contractor = getContractor(u.unit);
        if (contractor === "Unassigned") return;
        if (!currentReport[contractor]) currentReport[contractor] = {};
        if (!currentReport[contractor][u.unit]) currentReport[contractor][u.unit] = { tasks: [], photos: [] };
        currentReport[contractor][u.unit].tasks.push({ text });
        added++;
    });
    await saveLocalData();
    closeWaImport();
    renderAllReports();
    alert(`${added} task(s) added.`);
}

// =============================================================
// TABLE IMAGE OCR — read a contractor's schedule table from an image
// (rows = units, columns = floors) entirely in the browser, no API key.
// Pipeline: detect the table's grid lines → crop each cell → boost contrast
// (which also erases light-gray watermarks such as "Page 1") → OCR each cell
// with Tesseract.js → convert to the "Unit X / - task" text that the existing
// Paste-from-WA preview already understands (typo fixes, GF/1F, editing).
// =============================================================
const TESSERACT_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
let _ocrWorker = null;

function _loadScript(src) {
    return new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = src;
        s.onload = resolve;
        s.onerror = () => reject(new Error("Could not load the text reader (check the internet connection)."));
        document.head.appendChild(s);
    });
}

async function _getOcrWorker() {
    if (!window.Tesseract) await _loadScript(TESSERACT_URL);
    if (!_ocrWorker) _ocrWorker = await Tesseract.createWorker("eng");
    return _ocrWorker;
}

function _loadImageFile(file) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Could not open the image.")); };
        img.src = url;
    });
}

// Positions where a dark-pixel profile exceeds `minRatio`, merged into line centres.
function _profileLines(profile, minRatio) {
    const lines = [];
    let start = -1;
    for (let i = 0; i <= profile.length; i++) {
        const on = i < profile.length && profile[i] > minRatio;
        if (on && start < 0) start = i;
        if (!on && start >= 0) { lines.push(Math.round((start + i - 1) / 2)); start = -1; }
    }
    return lines;
}

// Find horizontal / vertical grid lines (long runs of dark pixels).
function detectTableGrid(img) {
    const W = img.naturalWidth, H = img.naturalHeight;
    const c = document.createElement("canvas");
    c.width = W; c.height = H;
    const g = c.getContext("2d");
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, W, H).data;
    const rows = new Float32Array(H), cols = new Float32Array(W);
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            const i = (y * W + x) * 4;
            if (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] < 150) { rows[y]++; cols[x]++; }
        }
    }
    for (let y = 0; y < H; y++) rows[y] /= W;
    for (let x = 0; x < W; x++) cols[x] /= H;
    const tidy = (lines, size) => {
        if (!lines.length || lines[0] > 12) lines.unshift(0);
        if (size - 1 - lines[lines.length - 1] > 12) lines.push(size - 1); // table cut off at the edge
        return lines.filter((v, i) => i === 0 || v - lines[i - 1] >= 12);  // drop slivers
    };
    return { h: tidy(_profileLines(rows, 0.5), H), v: tidy(_profileLines(cols, 0.4), W), W, H };
}

// Crop a cell (inset past its borders), upscale, and stretch contrast so dark
// text goes black while light-gray watermarks go white.
function _ocrCell(img, x0, y0, x1, y1, scale) {
    const pad = 3;
    const sw = Math.max(1, x1 - x0 - 2 * pad), sh = Math.max(1, y1 - y0 - 2 * pad);
    const c = document.createElement("canvas");
    c.width = sw * scale; c.height = sh * scale;
    const g = c.getContext("2d");
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    g.drawImage(img, x0 + pad, y0 + pad, sw, sh, 0, 0, c.width, c.height);
    const id = g.getImageData(0, 0, c.width, c.height), d = id.data;
    let dark = 0;
    for (let i = 0; i < d.length; i += 4) {
        const L = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        const v = L <= 70 ? 0 : L >= 175 ? 255 : (L - 70) / 105 * 255;
        if (v < 128) dark++;
        d[i] = d[i + 1] = d[i + 2] = v;
    }
    g.putImageData(id, 0, 0);
    return { canvas: c, dark };
}

// Read the table → { date, rows: [{ unit, cells: [{ col, text }] }] }.
async function readTableImage(img, onStatus) {
    const { h, v, W } = detectTableGrid(img);
    if (h.length < 3 || v.length < 3) throw new Error("Could not find a table in this image.");
    const scale = W < 1000 ? 5 : W < 2200 ? 4 : 2;
    onStatus("Loading text reader…");
    const w = await _getOcrWorker();
    const read = async (x0, y0, x1, y1) => (await w.recognize(_ocrCell(img, x0, y0, x1, y1, scale).canvas)).data.text.trim();

    // Single-line mode for labels: first column of every band, then the header row.
    await w.setParameters({ tessedit_pageseg_mode: "7" });
    onStatus("Finding the header row…");
    let headerBand = -1, date = "";
    for (let b = 0; b < h.length - 1 && headerBand < 0; b++) {
        const label = await read(v[0], h[b], v[1], h[b + 1]);
        if (/unit/i.test(label)) headerBand = b;
        else if (/date/i.test(label)) date = await read(v[1], h[b], v[Math.min(2, v.length - 1)], h[b + 1]);
    }
    if (headerBand < 0) throw new Error('Could not find the header row (a first-column cell saying "Unit").');
    const headers = [];
    for (let k = 0; k < v.length - 1; k++) headers.push(await read(v[k], h[headerBand], v[k + 1], h[headerBand + 1]));

    const bands = [];
    for (let b = headerBand + 1; b < h.length - 1; b++) bands.push(b);
    const units = [];
    for (const b of bands) units.push(await read(v[0], h[b], v[1], h[b + 1]));

    // Block mode for the cell contents.
    await w.setParameters({ tessedit_pageseg_mode: "6" });
    const total = bands.length * (v.length - 2);
    let done = 0;
    const rows = [];
    for (let r = 0; r < bands.length; r++) {
        const b = bands[r], cells = [];
        for (let k = 1; k < v.length - 1; k++) {
            done++;
            onStatus(`Reading cells… ${done}/${total}`);
            const cell = _ocrCell(img, v[k], h[b], v[k + 1], h[b + 1], scale);
            if (cell.dark < 60) continue; // empty cell
            const text = (await w.recognize(cell.canvas)).data.text.trim();
            if (text) cells.push({ col: headers[k], text });
        }
        rows.push({ unit: units[r], cells });
    }
    return { date, rows };
}

// Column header → floor code (GF/1F/2F/3F/RF), or null for non-floor columns (e.g. Exterior).
function _floorFromHeader(header) {
    const s = String(header).trim();
    if (/^(gf|g\.?f\.?|ground)/i.test(s)) return "GF";
    const m = s.match(/^(\d+)\s*f/i) || s.match(/^(\d+)(?:st|nd|rd|th)/i);
    if (m) return parseInt(m[1], 10) + "F";
    if (/^(roof|rf)/i.test(s)) return "RF";
    return null;
}

// Split one cell's OCR text into tasks: a line starting with a bullet begins a
// task, other lines continue the previous one (wrapped text).
function _cellTasks(text) {
    const bullet = /^[\s\-–—•*·"“”'‘’`]+/;
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const anyBullet = lines.some(l => bullet.test(l));
    const tasks = [];
    for (const line of lines) {
        const body = line.replace(bullet, "").trim();
        if (!body || /^[-–—.]+$/.test(body)) continue;
        if (!anyBullet && tasks.length) { tasks[tasks.length - 1] += " " + body; continue; }
        if (bullet.test(line) || !tasks.length) tasks.push(body);
        else tasks[tasks.length - 1] += " " + body;
    }
    return tasks;
}

function _joinList(items) {
    return items.length <= 1 ? items.join("") : items.slice(0, -1).join(", ") + " and " + items[items.length - 1];
}

// Table rows → the plain-text format parseWaReport() reads. The same task on
// several floors is merged: "Closing SI Comment on GF, 1F, 2F and 3F".
function tableToWaText(rows) {
    const blocks = [];
    for (const row of rows) {
        const unit = String(row.unit).replace(/[^0-9a-z]/gi, "").toUpperCase();
        if (!unit || !row.cells.length) continue;
        const order = [], byTask = new Map();
        for (const cell of row.cells) {
            const floor = _floorFromHeader(cell.col);
            for (const task of _cellTasks(cell.text)) {
                const key = task.toLowerCase();
                if (!byTask.has(key)) { byTask.set(key, { task, floors: [], others: [] }); order.push(key); }
                const e = byTask.get(key);
                if (floor) { if (!e.floors.includes(floor)) e.floors.push(floor); }
                else if (cell.col && !e.others.includes(cell.col)) e.others.push(cell.col);
            }
        }
        const lines = order.map(k => {
            const e = byTask.get(k);
            let t = e.task;
            if (e.floors.length) t += " on " + _joinList(e.floors);
            if (e.others.length) t += ` (${e.others.join(", ")})`;
            return "- " + t;
        });
        blocks.push(`Unit ${unit}\n${lines.join("\n")}`);
    }
    return blocks.join("\n\n");
}

async function handleTableImage(input) {
    const file = input.files && input.files[0];
    input.value = "";
    if (!file) return;
    const btn = document.getElementById("wa-ocr-btn");
    const status = document.getElementById("wa-ocr-status");
    const setStatus = (msg, isError) => {
        status.textContent = msg;
        status.classList.remove("hidden");
        status.classList.toggle("error", !!isError);
    };
    btn.disabled = true;
    try {
        setStatus("Opening image…");
        const img = await _loadImageFile(file);
        const { date, rows } = await readTableImage(img, setStatus);
        const text = tableToWaText(rows);
        if (!text) throw new Error("No tasks were found in the table.");
        document.getElementById("wa-import-text").value = text;
        readWaImport();
        setStatus(`Read ${rows.length} unit row(s)${date ? ` · table date ${date}` : ""}. Check the tasks below, then Add.`);
    } catch (e) {
        console.error("Table OCR failed:", e);
        setStatus(e.message || "Could not read the image.", true);
    } finally {
        btn.disabled = false;
    }
}
