/**
 * Map Analytics & HA30 Hexagonal Fleet Performance Engine Frontend
 * Supports single-query batch loading with circle spinner,
 * dynamic filter scaling, transparent compact cell labels,
 * and calendar period selection.
 */

// Compute relative dynamic date ranges ending yesterday
function getRelativeDateRange(daysCount) {
  // End date is yesterday
  const end = new Date();
  end.setDate(end.getDate() - 1);
  const start = new Date(end);
  start.setDate(start.getDate() - (daysCount - 1));

  const toYMD = (d) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  return {
    start: toYMD(start),
    end: toYMD(end)
  };
}

// Default initial period: Last Week (7 days ending yesterday)
const defaultInitialRange = getRelativeDateRange(7);

// Application State
const state = {
  city: 'isfahan',
  status: 'DELIVERED',
  customerId: 2,
  startDate: defaultInitialRange.start,
  endDate: defaultInitialRange.end,
  threshold: 30,
  minOrders: 5,
  currentLayer: 'source',     // 'source' or 'destination'
  currentRes: 8,              // H3 resolution 6-10
  autoRes: false,
  opacity: 0.65,
  showLabels: true,
  cellLabelMode: 'orders_ha', // 'orders_ha', 'ha_only', or 'orders_only'
  multiSelectMode: false,
  colorMetric: 'ha',          // 'ha' (HA30% breach), 'mean' (Mean duration), 'share' (City HA Share %), or 'fare' (Biker Fare)
  activeBasemap: 'voyager',
  minBreachFilter: 0,
  minMeanFilter: 0,
  minShareFilter: 0,
  minFareFilter: 0,
  minOrdersFilter: 0,
  selectedDates: [],          // Active YYYY-MM-DD date strings
  allDates: [],               // Full range of dates
  dailyStats: [],             // Daily breakdown stats
  data: null,
  polygons: [],
  selectedHexes: new Map(),   // Multi-selected cells: hexId -> { h, polygon }
  singleSelectedHex: null,    // Single selected cell
  isUpdatingDays: false,      // Guard flag while days update is in progress
  shift: 'all',               // Active pricing shift (Tehran time)
  stagedShift: 'all',         // Pending shift choice before Refresh is clicked
  stagedStartDate: defaultInitialRange.start,
  stagedEndDate: defaultInitialRange.end,
  hasPendingChanges: false,   // True when user picked a new date or shift without clicking Refresh
  bikerExportToggle: 'less',  // 'less' or 'more' (default on less)
  bikerPreviewRecords: [],    // Live cached records for biker preview table
  bikerSortCol: 'percentage_of_rides_in_boundary',
  bikerSortDir: 'desc',
};

// 7 Pricing Shifts (Tehran time) Metadata
const SHIFT_METADATA = {
  all: { id: 'all', label: 'All Day (00:00 - 23:59)', badge: '24h', hours: '00:00 - 23:59' },
  shift_1: { id: 'shift_1', label: 'Shift 1: Night / Early Morning (00:00 - 08:59)', badge: '00:00 - 08:59', hours: '00:00 - 08:59' },
  shift_2: { id: 'shift_2', label: 'Shift 2: Morning (09:00 - 11:59)', badge: '09:00 - 11:59', hours: '09:00 - 11:59' },
  shift_3: { id: 'shift_3', label: 'Shift 3: Lunch Peak (12:00 - 14:59)', badge: '12:00 - 14:59', hours: '12:00 - 14:59' },
  shift_4: { id: 'shift_4', label: 'Shift 4: Afternoon (15:00 - 16:59)', badge: '15:00 - 16:59', hours: '15:00 - 16:59' },
  shift_5: { id: 'shift_5', label: 'Shift 5: Evening (17:00 - 18:59)', badge: '17:00 - 18:59', hours: '17:00 - 18:59' },
  shift_6: { id: 'shift_6', label: 'Shift 6: Dinner Peak (19:00 - 21:59)', badge: '19:00 - 21:59', hours: '19:00 - 21:59' },
  shift_7: { id: 'shift_7', label: 'Shift 7: Late Night (22:00 - 23:59)', badge: '22:00 - 23:59', hours: '22:00 - 23:59' },
};

function formatDateDisplay(sDate, eDate) {
  if (!sDate) return 'Select Date';
  const startFmt = formatDateReadable(sDate);
  const endFmt = formatDateReadable(eDate);
  const year = (eDate || sDate || '').split('-')[0] || '2026';
  if (!eDate || sDate === eDate) {
    return `${startFmt}, ${year}`;
  }
  return `${startFmt} – ${endFmt}, ${year}`;
}

function setPendingChanges(hasPending) {
  state.hasPendingChanges = Boolean(hasPending);
  const notice = document.getElementById('pendingChangesNotice');
  const dot = document.getElementById('pendingChangesDot');
  const btnRefresh = document.getElementById('btnRefreshData');

  if (notice) notice.style.display = state.hasPendingChanges ? 'inline-flex' : 'none';
  if (dot) dot.style.display = state.hasPendingChanges ? 'block' : 'none';
  if (btnRefresh) {
    btnRefresh.classList.toggle('has-pending', state.hasPendingChanges);
    const label = document.getElementById('refreshButtonText');
    if (label) {
      label.textContent = state.hasPendingChanges ? 'Apply & Refresh' : 'Refresh Data';
    }
  }
}

// Helpers for Currency & Fare Formatting
function formatFare(val) {
  if (val === undefined || val === null || isNaN(val)) return '0';
  if (val >= 1000000) return (val / 1000000).toFixed(1) + 'M';
  if (val >= 1000) return Math.round(val / 1000) + 'k';
  return Math.round(val).toString();
}

function formatFareFull(val) {
  if (val === undefined || val === null || isNaN(val)) return '0';
  return Number(Math.round(val)).toLocaleString();
}

// Basemap Tile Providers (Carto with API key, OpenStreetMap, Esri Satellite)
const mapApiKey = window.MAP_API_KEY || 'cb1_5558_1_345367a66619045ea57fcdba';
const cartoTileUrl = window.CARTO_TILE_URL || `https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png?key=${mapApiKey}`;

const BASEMAP_PROVIDERS = {
  voyager: {
    url: cartoTileUrl.includes('key=') ? cartoTileUrl : `${cartoTileUrl}?key=${mapApiKey}`,
    options: {
      maxZoom: 20,
      attribution: '&copy; OpenStreetMap contributors &copy; CARTO'
    }
  },
  osm: {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    options: {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors'
    }
  },
  satellite: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    options: {
      maxZoom: 19,
      attribution: '&copy; Esri &mdash; Source: Esri, i-cubed, USDA, USGS, AEX, GeoEye'
    }
  }
};

let map;
let tileLayer;
let hexLayerGroup;
let labelLayerGroup;
let selectionBorderLayerGroup;
let selectionSvgRenderer;

function createTileLayer(type) {
  const cfg = BASEMAP_PROVIDERS[type] || BASEMAP_PROVIDERS.osm;
  const layer = L.tileLayer(cfg.url, cfg.options);

  let tileErrors = 0;
  layer.on('tileerror', () => {
    tileErrors++;
    // If Voyager tiles fail or API key is rejected, auto-fallback to OpenStreetMap
    if (tileErrors >= 2 && state.activeBasemap === 'voyager') {
      console.warn('Voyager tiles failed or API key rejected. Auto-switching to OpenStreetMap.');
      switchBasemap('osm');
    }
  });

  return layer;
}

// Proactively test if Carto Voyager API key works or is rejected
function probeVoyagerApiKey() {
  const testUrl = BASEMAP_PROVIDERS.voyager.url
    .replace('{z}', '13')
    .replace('{x}', '4812')
    .replace('{y}', '3256')
    .replace('{r}', '');

  const img = new Image();
  img.onerror = () => {
    console.warn('Carto Voyager API key rejected (401/403). Falling back to OpenStreetMap.');
    if (state.activeBasemap === 'voyager') {
      switchBasemap('osm');
    }
  };
  img.src = testUrl;
}

// Initialize on DOM ready
document.addEventListener('DOMContentLoaded', () => {
  initMap();
  setupEventListeners();
  initCalendarUI();
  initBikerCalendarUI();
  probeVoyagerApiKey();
  initSessionDialog();
  setupBottomSlicerDrawer();

  window.addEventListener('resize', () => {
    if (map) map.invalidateSize();
    if (incPlanMap) incPlanMap.invalidateSize();
  });
});

function initMap() {
  map = L.map('map', {
    zoomControl: false,
    attributionControl: false,
    preferCanvas: true,
    doubleClickZoom: false
  }).setView([32.6546, 51.6680], 12);

  // Attribution placed at bottom-left as requested
  L.control.attribution({
    position: 'bottomleft',
    prefix: '<a href="https://leafletjs.com" target="_blank" rel="noopener noreferrer">Leaflet</a>'
  }).addTo(map);

  // Zoom control (+ / -) placed at bottom-right as requested
  L.control.zoom({ position: 'bottomright' }).addTo(map);

  tileLayer = createTileLayer(state.activeBasemap).addTo(map);

  hexLayerGroup = L.layerGroup().addTo(map);
  labelLayerGroup = L.layerGroup().addTo(map);

  // Dedicated top pane for selected cell borders to ensure they are strictly on top of all hexagons
  const selPane = map.createPane('selectionBorderPane');
  selPane.style.zIndex = '620';
  selPane.style.pointerEvents = 'none';

  selectionSvgRenderer = L.svg({ pane: 'selectionBorderPane' }).addTo(map);
  selectionBorderLayerGroup = L.layerGroup([], { pane: 'selectionBorderPane' }).addTo(map);

  map.on('zoomend', () => {
    if (state.autoRes && state.data) {
      const zoom = map.getZoom();
      let targetRes = Math.min(10, Math.max(6, Math.round(zoom - 5)));
      if (targetRes !== state.currentRes) {
        setResolution(targetRes);
        return;
      }
    }
    renderLabels();
  });

  setTimeout(() => {
    map.invalidateSize();
  }, 200);
}

function setupEventListeners() {
  // DB status banner dismissal & retry
  document.getElementById('btnDismissDbBanner')?.addEventListener('click', () => {
    const banner = document.getElementById('hexmapDbStatusBanner');
    if (banner) banner.style.display = 'none';
  });
  document.getElementById('btnRetryDbConnect')?.addEventListener('click', () => {
    loadCityData(state.city, false, true);
  });

  // City search submit
  document.getElementById('searchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const city = document.getElementById('cityInput').value.trim();
    if (city) {
      const isNewCity = !state.city || (city.toLowerCase() !== state.city.toLowerCase());
      state.selectedDates = [];
      loadCityData(city, isNewCity);
    }
  });

  // City input datalist change
  document.getElementById('cityInput').addEventListener('change', () => {
    const city = document.getElementById('cityInput').value.trim();
    if (city) {
      const isNewCity = !state.city || (city.toLowerCase() !== state.city.toLowerCase());
      state.selectedDates = [];
      loadCityData(city, isNewCity);
    }
  });

  // Layer buttons (Source vs Destination)
  document.getElementById('btnLayerSrc').addEventListener('click', () => setLayer('source'));
  document.getElementById('btnLayerDest').addEventListener('click', () => setLayer('destination'));

  // Color Metric Toggle (HA30 vs Mean Duration vs City HA Share vs Biker Fare)
  document.getElementById('btnMetricHa').addEventListener('click', () => setColorMetric('ha'));
  document.getElementById('btnMetricMean').addEventListener('click', () => setColorMetric('mean'));
  const btnMetricShare = document.getElementById('btnMetricShare');
  if (btnMetricShare) {
    btnMetricShare.addEventListener('click', () => setColorMetric('share'));
  }
  const btnMetricFare = document.getElementById('btnMetricFare');
  if (btnMetricFare) {
    btnMetricFare.addEventListener('click', () => setColorMetric('fare'));
  }

  // Resolution stepper
  document.getElementById('btnResMinus').addEventListener('click', () => setResolution(state.currentRes - 1));
  document.getElementById('btnResPlus').addEventListener('click', () => setResolution(state.currentRes + 1));

  // Auto-resolution checkbox
  document.getElementById('checkAutoRes').addEventListener('change', (e) => {
    state.autoRes = e.target.checked;
    if (state.autoRes) {
      const zoom = map.getZoom();
      let targetRes = Math.min(10, Math.max(6, Math.round(zoom - 5)));
      setResolution(targetRes);
    }
  });

  // Basemap buttons
  document.querySelectorAll('.basemap-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      switchBasemap(e.target.dataset.basemap);
    });
  });

  // Hexagon Opacity slider
  document.getElementById('sliderOpacity').addEventListener('input', (e) => {
    state.opacity = parseFloat(e.target.value);
    document.getElementById('valOpacity').textContent = `${Math.round(state.opacity * 100)}%`;
    filterHexagons();
  });

  // Dynamic SLA breach filter slider & number input
  // Dynamic Metric (SLA breach / Mean duration / City HA share / Biker Fare) filter slider & number input
  const sliderBreach = document.getElementById('sliderBreachFilter');
  const numBreach = document.getElementById('numBreachFilter');
  if (sliderBreach) {
    sliderBreach.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value) || 0;
      if (state.colorMetric === 'ha') {
        state.minBreachFilter = val;
      } else if (state.colorMetric === 'mean') {
        state.minMeanFilter = val;
      } else if (state.colorMetric === 'fare') {
        state.minFareFilter = val;
      } else {
        state.minShareFilter = val;
      }
      if (numBreach) numBreach.value = val;
      updateFilterLabels();
      filterHexagons();
    });
  }
  if (numBreach) {
    ['input', 'change'].forEach(evt => {
      numBreach.addEventListener(evt, (e) => {
        let val = parseFloat(e.target.value) || 0;
        const isHa = state.colorMetric === 'ha';
        const maxVal = isHa ? 5 : (parseFloat(sliderBreach?.dataset.dataMax || sliderBreach?.max) || 100);
        val = Math.max(0, Math.min(val, maxVal));
        if (state.colorMetric === 'ha') {
          state.minBreachFilter = val;
        } else if (state.colorMetric === 'mean') {
          state.minMeanFilter = val;
        } else if (state.colorMetric === 'fare') {
          state.minFareFilter = val;
        } else {
          state.minShareFilter = val;
        }
        if (sliderBreach) sliderBreach.value = val;
        updateFilterLabels();
        filterHexagons();
      });
    });
  }

  // Dynamic Min Orders filter slider & number input
  const sliderOrders = document.getElementById('sliderOrdersFilter');
  const numOrders = document.getElementById('numOrdersFilter');
  if (sliderOrders) {
    sliderOrders.addEventListener('input', (e) => {
      state.minOrdersFilter = parseInt(e.target.value, 10) || 0;
      if (numOrders) numOrders.value = state.minOrdersFilter;
      updateFilterLabels();
      filterHexagons();
    });
  }
  if (numOrders) {
    ['input', 'change'].forEach(evt => {
      numOrders.addEventListener(evt, (e) => {
        let val = parseInt(e.target.value, 10) || 0;
        const maxVal = parseInt(sliderOrders?.dataset.dataMax || sliderOrders?.max, 10) || 10000;
        val = Math.max(0, Math.min(val, maxVal));
        state.minOrdersFilter = val;
        if (sliderOrders) sliderOrders.value = val;
        updateFilterLabels();
        filterHexagons();
      });
    });
  }

  // Show labels checkbox and mode toggles
  const checkLabels = document.getElementById('checkShowLabels');
  if (checkLabels) {
    checkLabels.checked = state.showLabels;
    checkLabels.addEventListener('change', (e) => {
      state.showLabels = e.target.checked;
      renderLabels();
    });
  }

  const btnLblHa = document.getElementById('btnLabelOrdersHa');
  const btnLblHaOnly = document.getElementById('btnLabelHaOnly');
  const btnLblOnly = document.getElementById('btnLabelOrdersOnly');

  function setCellLabelMode(mode) {
    state.cellLabelMode = mode;
    if (btnLblHa) btnLblHa.classList.toggle('active', mode === 'orders_ha');
    if (btnLblHaOnly) btnLblHaOnly.classList.toggle('active', mode === 'ha_only');
    if (btnLblOnly) btnLblOnly.classList.toggle('active', mode === 'orders_only');
    if (!state.showLabels) {
      state.showLabels = true;
      if (checkLabels) checkLabels.checked = true;
    }
    renderLabels();
  }

  if (btnLblHa) btnLblHa.addEventListener('click', () => setCellLabelMode('orders_ha'));
  if (btnLblHaOnly) btnLblHaOnly.addEventListener('click', () => setCellLabelMode('ha_only'));
  if (btnLblOnly) btnLblOnly.addEventListener('click', () => setCellLabelMode('orders_only'));

  // Multi-select mode checkbox
  const checkMulti = document.getElementById('checkMultiSelectMode');
  if (checkMulti) {
    checkMulti.addEventListener('change', (e) => {
      state.multiSelectMode = e.target.checked;
    });
  }

  // Calendar / Period Trigger & Popover
  const btnTrigger = document.getElementById('btnCalendarTrigger');
  const popover = document.getElementById('calendarPopover');
  const btnClosePopover = document.getElementById('btnCloseCalendarPopover');
  const btnCancelPopover = document.getElementById('btnCancelCalendar');
  const btnApplyPeriod = document.getElementById('btnApplyCalendarPeriod');

  if (btnTrigger && popover) {
    btnTrigger.addEventListener('click', (e) => {
      e.stopPropagation();
      popover.classList.toggle('open');
      if (popover.classList.contains('open')) {
        calState.startDate = state.startDate;
        calState.endDate = state.endDate;
        calState.pickingState = 'none';
        calState.hoverDate = null;
        if (state.startDate) {
          const parts = state.startDate.split('-');
          calState.viewYear = parseInt(parts[0], 10);
          calState.viewMonth = parseInt(parts[1], 10) - 1;
        }
        renderCalendarGrid();
      }
    });

    // Prevent clicks inside popover from closing it
    popover.addEventListener('click', (e) => {
      e.stopPropagation();
    });

    if (btnClosePopover) {
      btnClosePopover.addEventListener('click', (e) => {
        e.stopPropagation();
        popover.classList.remove('open');
      });
    }
    if (btnCancelPopover) {
      btnCancelPopover.addEventListener('click', (e) => {
        e.stopPropagation();
        popover.classList.remove('open');
      });
    }

    // Close when clicking outside
    document.addEventListener('click', (e) => {
      if (!popover.contains(e.target) && !btnTrigger.contains(e.target)) {
        popover.classList.remove('open');
      }
    });

    // Preset chips in popover
    document.querySelectorAll('.btn-preset-chip').forEach(chip => {
      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        let sDate = chip.dataset.start;
        let eDate = chip.dataset.end;

        if (chip.dataset.single === 'today') {
          const now = new Date();
          const y = now.getFullYear();
          const m = String(now.getMonth() + 1).padStart(2, '0');
          const d = String(now.getDate()).padStart(2, '0');
          sDate = `${y}-${m}-${d}`;
          eDate = sDate;
        } else if (chip.dataset.single === 'yesterday') {
          const yest = new Date();
          yest.setDate(yest.getDate() - 1);
          const y = yest.getFullYear();
          const m = String(yest.getMonth() + 1).padStart(2, '0');
          const d = String(yest.getDate()).padStart(2, '0');
          sDate = `${y}-${m}-${d}`;
          eDate = sDate;
        } else if (chip.dataset.relative) {
          const days = parseInt(chip.dataset.relative, 10);
          const rng = getRelativeDateRange(days);
          sDate = rng.start;
          eDate = rng.end;
        }

        if (sDate && eDate) {
          calState.startDate = sDate;
          calState.endDate = eDate;
          calState.pickingState = 'none';
          calState.hoverDate = null;
          const parts = sDate.split('-');
          calState.viewYear = parseInt(parts[0], 10);
          calState.viewMonth = parseInt(parts[1], 10) - 1;
          renderCalendarGrid();

          document.querySelectorAll('.btn-preset-chip').forEach(c => c.classList.remove('active'));
          chip.classList.add('active');
        }
      });
    });

    // Apply button in popover (Stages dates without auto-refreshing!)
    if (btnApplyPeriod) {
      btnApplyPeriod.addEventListener('click', (e) => {
        e.stopPropagation();
        const sDate = calState.startDate;
        const eDate = calState.endDate || calState.startDate;
        if (!sDate) {
          alert("Please select dates on the calendar.");
          return;
        }
        const minD = sDate < eDate ? sDate : eDate;
        const maxD = sDate < eDate ? eDate : sDate;

        state.stagedStartDate = minD;
        state.stagedEndDate = maxD;
        updateCalendarTriggerLabel(minD, maxD);
        popover.classList.remove('open');

        const cardStart = document.getElementById('bikerExportStartDate');
        const cardEnd = document.getElementById('bikerExportEndDate');
        if (cardStart) cardStart.value = minD;
        if (cardEnd) cardEnd.value = maxD;
        updateBikerPeriodDisplay(minD, maxD);

        if (minD !== state.startDate || maxD !== state.endDate) {
          setPendingChanges(true);
        }
      });
    }
  }

  // Shift selector dropdown listener (Updates shift instantly if date range is current)
  const shiftSelect = document.getElementById('pricingShiftSelect');
  if (shiftSelect) {
    shiftSelect.addEventListener('change', (e) => {
      const selected = e.target.value;
      state.stagedShift = selected;
      const meta = SHIFT_METADATA[selected] || SHIFT_METADATA.all;
      const badge = document.getElementById('shiftHoursBadge');
      if (badge) badge.textContent = meta.badge;

      // Sync with bottom slicer state
      if (selected === 'all') {
        shiftSlicerState.selectedShifts = new Set(SHIFT_KEYS);
      } else {
        const parts = selected.split(',').map(s => s.trim().toLowerCase());
        shiftSlicerState.selectedShifts = new Set(parts);
      }
      renderShiftSlicerUI();

      // If dates are current, update the view instantly without delay!
      if (state.stagedStartDate === state.startDate && state.stagedEndDate === state.endDate) {
        setPendingChanges(false);
        triggerFastSlicerUpdate();
      } else {
        setPendingChanges(true);
      }
    });
  }

  // Click on top Shift Widget Card expands the Bottom Slicer Drawer
  const btnShiftTrigger = document.getElementById('btnShiftSelectorTrigger');
  if (btnShiftTrigger) {
    btnShiftTrigger.addEventListener('click', () => {
      const drawer = document.getElementById('bottomSlicerDrawer');
      if (drawer) {
        drawer.classList.add('open');
        const toggleLabel = document.getElementById('slicerToggleText');
        if (toggleLabel) toggleLabel.textContent = 'Tap to Collapse';
      }
    });
  }

  // Explicit Refresh button: queries database and reloads data with selected date and shift
  const btnRefresh = document.getElementById('btnRefreshData');
  if (btnRefresh) {
    btnRefresh.addEventListener('click', async () => {
      state.startDate = state.stagedStartDate || state.startDate;
      state.endDate = state.stagedEndDate || state.endDate;
      state.shift = state.stagedShift !== undefined ? state.stagedShift : (state.shift || 'all');
      state.selectedDates = null;
      setPendingChanges(false);

      btnRefresh.classList.add('btn-loading');
      btnRefresh.disabled = true;
      const label = document.getElementById('refreshButtonText');
      const origText = label ? label.textContent : 'Refresh Data';
      if (label) label.textContent = 'Refreshing...';
      setDaysUpdating(true, 'Refreshing ClickHouse data...');

      try {
        try {
          await fetch('/api/cache/clear', { method: 'POST' });
        } catch (e) {
          console.warn('Failed to call clear cache endpoint:', e);
        }
        clientDataCache.clear();
        await loadCityData(state.city, false, true);
      } finally {
        btnRefresh.classList.remove('btn-loading');
        btnRefresh.disabled = false;
        if (label) label.textContent = origText;
        setDaysUpdating(false);
      }
    });
  }

  // Quick Day Actions (safe checks)
  const btnAllDays = document.getElementById('btnSelectAllDays');
  if (btnAllDays) btnAllDays.addEventListener('click', selectAllDays);
  const btnWeekdays = document.getElementById('btnSelectWeekdays');
  if (btnWeekdays) btnWeekdays.addEventListener('click', selectWeekdays);
  const btnWeekends = document.getElementById('btnSelectWeekends');
  if (btnWeekends) btnWeekends.addEventListener('click', selectWeekends);

  // Inspector & Merged panel close buttons
  document.getElementById('btnCloseInspector').addEventListener('click', closeSingleInspector);
  document.getElementById('btnCloseMerged').addEventListener('click', clearHexSelection);
  document.getElementById('btnClearSelection').addEventListener('click', clearHexSelection);
  document.getElementById('btnZoomToSelection').addEventListener('click', zoomToSelection);

  // KML Export for selected cell boundaries
  const btnKmlMerged = document.getElementById('btnExportKmlSelection');
  if (btnKmlMerged) {
    btnKmlMerged.addEventListener('click', () => exportSelectedCellsKml());
  }
  const btnKmlSingle = document.getElementById('btnExportKmlSingle');
  if (btnKmlSingle) {
    btnKmlSingle.addEventListener('click', () => exportSelectedCellsKml());
  }
  const btnKmlCtrl = document.getElementById('btnExportKmlFromControls');
  if (btnKmlCtrl) {
    btnKmlCtrl.addEventListener('click', () => exportSelectedCellsKml());
  }

  // Biker Boundary Ride Filter & CSV Export Panel
  const btnToggleBikerExport = document.getElementById('btnToggleBikerExport');
  const bikerExportBody = document.getElementById('bikerExportBody');
  const iconBikerArrow = document.getElementById('iconBikerExportArrow');
  if (btnToggleBikerExport && bikerExportBody) {
    btnToggleBikerExport.addEventListener('click', () => {
      const isHidden = bikerExportBody.style.display === 'none' || !bikerExportBody.style.display;
      bikerExportBody.style.display = isHidden ? 'block' : 'none';
      if (iconBikerArrow) iconBikerArrow.innerHTML = isHidden ? '&#9650;' : '&#9660;';
    });
  }

    function setBikerToggle(mode) {
    state.bikerExportToggle = mode;
    const btnLess = document.getElementById('btnToggleLess');
    const btnMore = document.getElementById('btnToggleMore');
    const modalLess = document.getElementById('bikerModalToggleLess');
    const modalMore = document.getElementById('bikerModalToggleMore');

    [btnLess, modalLess].forEach(btn => {
      if (!btn) return;
      btn.classList.toggle('active', mode === 'less');
      btn.style.background = '';
      btn.style.color = '';
    });

    [btnMore, modalMore].forEach(btn => {
      if (!btn) return;
      btn.classList.toggle('active', mode === 'more');
      btn.style.background = '';
      btn.style.color = '';
    });
  }

  const btnToggleLess = document.getElementById('btnToggleLess');
  const btnToggleMore = document.getElementById('btnToggleMore');
  if (btnToggleLess) btnToggleLess.addEventListener('click', () => setBikerToggle('less'));
  if (btnToggleMore) btnToggleMore.addEventListener('click', () => setBikerToggle('more'));

  const bikerModalToggleLess = document.getElementById('bikerModalToggleLess');
  const bikerModalToggleMore = document.getElementById('bikerModalToggleMore');
  if (bikerModalToggleLess) bikerModalToggleLess.addEventListener('click', () => setBikerToggle('less'));
  if (bikerModalToggleMore) bikerModalToggleMore.addEventListener('click', () => setBikerToggle('more'));

  const btnExportBikersCsv = document.getElementById('btnExportBikersCsv');
  if (btnExportBikersCsv) {
    btnExportBikersCsv.addEventListener('click', () => exportBikersBoundaryCsv());
  }

  const btnOpenBikerModal = document.getElementById('btnOpenBikerModal');
  if (btnOpenBikerModal) {
    btnOpenBikerModal.addEventListener('click', openBikerModal);
  }

  // Hexagon Resolution Export buttons & select listener
  const btnExportHexCsv = document.getElementById('btnExportHexCsv');
  if (btnExportHexCsv) {
    btnExportHexCsv.addEventListener('click', () => exportHexagonsByResolution('csv'));
  }

  const btnExportHexTxt = document.getElementById('btnExportHexTxt');
  if (btnExportHexTxt) {
    btnExportHexTxt.addEventListener('click', () => exportHexagonsByResolution('txt'));
  }

  const btnCopyHexList = document.getElementById('btnCopyHexList');
  if (btnCopyHexList) {
    btnCopyHexList.addEventListener('click', () => exportHexagonsByResolution('copy'));
  }

  const selectHexExportRes = document.getElementById('selectHexExportRes');
  if (selectHexExportRes) {
    selectHexExportRes.addEventListener('change', updateHexExportBadge);
  }

  // Sync random sample input between card and modal
  const bikerExportSample = document.getElementById('bikerExportSample');
  const bikerModalSample = document.getElementById('bikerModalSample');
  if (bikerExportSample && bikerModalSample) {
    bikerExportSample.addEventListener('input', () => {
      bikerModalSample.value = bikerExportSample.value;
    });
    bikerModalSample.addEventListener('input', () => {
      bikerExportSample.value = bikerModalSample.value;
    });
  }

  const btnCloseBikerModal = document.getElementById('btnCloseBikerModal');
  const btnBikerModalClose = document.getElementById('btnBikerModalClose');
  if (btnCloseBikerModal) btnCloseBikerModal.addEventListener('click', closeBikerModal);
  if (btnBikerModalClose) btnBikerModalClose.addEventListener('click', closeBikerModal);

  const btnBikerModalApply = document.getElementById('btnBikerModalApply');
  if (btnBikerModalApply) {
    btnBikerModalApply.addEventListener('click', () => loadBikerModalPreview());
  }

  const btnBikerModalExportCsv = document.getElementById('btnBikerModalExportCsv');
  if (btnBikerModalExportCsv) {
    btnBikerModalExportCsv.addEventListener('click', () => exportBikersBoundaryCsv());
  }

  const bikerModalSearch = document.getElementById('bikerModalSearch');
  if (bikerModalSearch) {
    bikerModalSearch.addEventListener('input', (e) => {
      const q = e.target.value.trim().toLowerCase();
      if (!state.bikerPreviewRecords || state.bikerPreviewRecords.length === 0) return;
      const filtered = q
        ? state.bikerPreviewRecords.filter(r => String(r.biker_id).toLowerCase().includes(q))
        : state.bikerPreviewRecords;
      renderBikerModalTable(filtered);
    });
  }

  // Column header sorting
  document.querySelectorAll('.sortable-th').forEach(th => {
    th.addEventListener('click', () => {
      const col = th.dataset.col;
      if (col) sortBikerTableBy(col);
    });
  });

  // Preset chips click listeners
  document.querySelectorAll('[data-biker-preset]').forEach(chip => {
    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      const preset = chip.dataset.bikerPreset;
      const isInsideModal = !!chip.closest('#bikerModal');
      handleBikerPresetClick(preset, isInsideModal ? 'modal' : 'card');
    });
  });

  // Date inputs change listeners for two-way sync
  ['bikerExportStartDate', 'bikerExportEndDate', 'bikerModalStartDate', 'bikerModalEndDate'].forEach(id => {
    const input = document.getElementById(id);
    if (input) {
      input.addEventListener('change', () => {
        const isModal = id.startsWith('bikerModal');
        const s = isModal ? document.getElementById('bikerModalStartDate').value : document.getElementById('bikerExportStartDate').value;
        const e = isModal ? document.getElementById('bikerModalEndDate').value : document.getElementById('bikerExportEndDate').value;
        if (isModal) {
          const cardStart = document.getElementById('bikerExportStartDate');
          const cardEnd = document.getElementById('bikerExportEndDate');
          if (cardStart) cardStart.value = s;
          if (cardEnd) cardEnd.value = e;
        } else {
          const modalStart = document.getElementById('bikerModalStartDate');
          const modalEnd = document.getElementById('bikerModalEndDate');
          if (modalStart) modalStart.value = s;
          if (modalEnd) modalEnd.value = e;
        }
        updateBikerPeriodDisplay(s, e);
        document.querySelectorAll('[data-biker-preset]').forEach(c => c.classList.remove('active'));
      });
    }
  });

  // Citywide Report Modal
  document.getElementById('btnOpenCityModal').addEventListener('click', openCityModal);
  document.getElementById('kpiCardCityOverview').addEventListener('click', openCityModal);
  const kpiCardFare = document.getElementById('kpiCardFare');
  if (kpiCardFare) {
    kpiCardFare.addEventListener('click', openCityModal);
  }
  document.getElementById('btnCloseCityModal').addEventListener('click', closeCityModal);
  document.getElementById('btnModalCloseDone').addEventListener('click', closeCityModal);

  // Filter settings modal
  document.getElementById('btnOpenFilters').addEventListener('click', () => {
    document.getElementById('filterModal').classList.add('open');
  });
  document.getElementById('btnCloseFilters').addEventListener('click', () => {
    document.getElementById('filterModal').classList.remove('open');
  });
  document.getElementById('filterForm').addEventListener('submit', (e) => {
    e.preventDefault();
    state.threshold = parseInt(document.getElementById('inputThreshold').value, 10) || 30;
    state.minOrders = parseInt(document.getElementById('inputMinOrders').value, 10) || 5;
    state.customerId = parseInt(document.getElementById('inputCustomerId').value, 10) || 2;
    state.startDate = document.getElementById('inputStartDate').value || defaultInitialRange.start;
    state.endDate = document.getElementById('inputEndDate').value || defaultInitialRange.end;
    state.selectedDates = [];
    document.getElementById('filterModal').classList.remove('open');
    updateCalendarTriggerLabel();
    loadCityData(state.city, false);
  });

  // Map Only Mode toggle handlers
  let mapOnlyMode = false;
  function setMapOnlyMode(enabled) {
    mapOnlyMode = enabled;
    document.body.classList.toggle('map-only-mode', mapOnlyMode);

    const labelEl = document.getElementById('btnMapOnlyLabel');
    if (labelEl) {
      labelEl.textContent = mapOnlyMode ? 'Show Controls' : 'Map Only';
    }

    const btnHeader = document.getElementById('btnToggleMapOnly');
    if (btnHeader) {
      btnHeader.classList.toggle('active', mapOnlyMode);
    }

    if (map) {
      setTimeout(() => map.invalidateSize(), 240);
    }
  }

  const btnMapOnly = document.getElementById('btnToggleMapOnly');
  if (btnMapOnly) {
    btnMapOnly.addEventListener('click', () => setMapOnlyMode(!mapOnlyMode));
  }

  const btnExitMapOnly = document.getElementById('btnExitMapOnly');
  if (btnExitMapOnly) {
    btnExitMapOnly.addEventListener('click', () => setMapOnlyMode(false));
  }

  const btnHideFromPanel = document.getElementById('btnHideControlsFromPanel');
  if (btnHideFromPanel) {
    btnHideFromPanel.addEventListener('click', () => setMapOnlyMode(true));
  }

  // Keyboard shortcut: 'm' or 'M' toggles Map Only mode
  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    if (e.key === 'm' || e.key === 'M') {
      setMapOnlyMode(!mapOnlyMode);
    }
  });

  // Center Map button
  document.getElementById('btnFitBounds').addEventListener('click', () => centerAndZoomMap(true));

  // Export buttons
  document.getElementById('btnExportHtml').addEventListener('click', exportStandaloneHtml);

  // CSV file upload handler
  const btnUpload = document.getElementById('btnOpenUpload');
  const fileInput = document.getElementById('csvFileInput');
  if (btnUpload && fileInput) {
    btnUpload.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;

      const formData = new FormData();
      formData.append('file', file);

      showLoading(true, `Uploading & analyzing ${file.name}...`);
      try {
        const res = await fetch(`/api/upload-csv?threshold=${state.threshold}&min_orders=${state.minOrders}`, {
          method: 'POST',
          body: formData
        });
        if (!res.ok) throw new Error('Upload failed');
        const data = await res.json();
        state.data = data;
        state.city = 'Uploaded CSV';
        state.allDates = [];
        state.selectedDates = [];
        state.dailyStats = [];

        clearHexSelection();
        updateKpis(data.kpis, 'Uploaded CSV', data.data_source);
        renderDaysSelector([], [], []);
        renderMapHexagons();
        resizeFilterSliders();
        renderBottlenecks(data.bottlenecks);
        centerAndZoomMap(true);
        updateLegend();
        updateResolutionUI();
      } catch (err) {
        alert('Could not parse CSV: ' + err.message);
      } finally {
        showLoading(false);
      }
    });
  }

  // Setup redesigned Control Panel Tabs, Collapse & Presets
  setupControlPanelTabs();

  // Setup Zone-Based Incentive Plan Results & Evaluation Tab
  setupIncentivePlanTab();
}

// Redesigned Control Panel Tabs, Collapse & Filter Presets
function setupControlPanelTabs() {
  const tabs = document.querySelectorAll('.ctrl-tab-btn');
  const sections = document.querySelectorAll('.ctrl-section');
  const panel = document.getElementById('controlPanel');
  const headerBar = document.getElementById('panelHeaderBar');
  const btnCollapse = document.getElementById('btnToggleCollapsePanel');

  tabs.forEach(tab => {
    tab.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = tab.dataset.tab;
      tabs.forEach(t => t.classList.toggle('active', t === tab));

      sections.forEach(sec => {
        if (target === 'all') {
          sec.style.display = 'block';
        } else {
          sec.style.display = sec.dataset.section === target ? 'block' : 'none';
        }
      });

      // If panel was collapsed, expand it when clicking a tab
      if (panel && panel.classList.contains('is-collapsed')) {
        panel.classList.remove('is-collapsed');
      }
    });
  });

  // Collapse / Expand toggle
  function togglePanelCollapse(e) {
    if (e) e.stopPropagation();
    if (panel) {
      panel.classList.toggle('is-collapsed');
    }
  }

  if (btnCollapse) {
    btnCollapse.addEventListener('click', togglePanelCollapse);
  }
  if (headerBar) {
    headerBar.addEventListener('click', (e) => {
      // Don't trigger if clicked on hide button or other action buttons
      if (e.target.closest('#btnHideControlsFromPanel') || e.target.closest('#btnToggleCollapsePanel')) return;
      togglePanelCollapse(e);
    });
  }

  // Reset all filters button
  const btnResetAll = document.getElementById('btnResetAllFilters');
  if (btnResetAll) {
    btnResetAll.addEventListener('click', () => {
      state.minBreachFilter = 0;
      state.minMeanFilter = 0;
      state.minShareFilter = 0;
      state.minOrdersFilter = 0;
      const sliderBreach = document.getElementById('sliderBreachFilter');
      const numBreach = document.getElementById('numBreachFilter');
      const sliderOrders = document.getElementById('sliderOrdersFilter');
      const numOrders = document.getElementById('numOrdersFilter');
      if (sliderBreach) sliderBreach.value = 0;
      if (numBreach) numBreach.value = 0;
      if (sliderOrders) sliderOrders.value = 0;
      if (numOrders) numOrders.value = 0;
      updateFilterLabels();
      filterHexagons();
    });
  }
}

// Format date nicely: YYYY-MM-DD -> "Oct 22, 2026"
function formatDateReadable(dateStr) {
  if (!dateStr) return '';
  const parts = dateStr.split('-');
  if (parts.length !== 3) return dateStr;
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthIdx = parseInt(parts[1], 10) - 1;
  const monthName = monthNames[monthIdx] || parts[1];
  return `${monthName} ${parseInt(parts[2], 10)}`;
}

function updateCalendarTriggerLabel(sDate, eDate) {
  const lbl = document.getElementById('calendarTriggerLabel');
  const badge = document.getElementById('datePeriodBadge');
  const s = sDate || state.stagedStartDate || state.startDate;
  const e = eDate || state.stagedEndDate || state.endDate;
  if (!lbl) return;

  if (!s) {
    lbl.textContent = 'Select Date';
    if (badge) badge.textContent = 'None';
    return;
  }

  const startFmt = formatDateReadable(s);
  const endFmt = formatDateReadable(e);
  const year = (e || s || '').split('-')[0] || '2026';

  if (!e || s === e) {
    lbl.textContent = `${startFmt}, ${year}`;
    if (badge) badge.textContent = 'Single Day';
  } else {
    lbl.textContent = `${startFmt} – ${endFmt}, ${year}`;
    const d1 = new Date(s + 'T00:00:00');
    const d2 = new Date(e + 'T00:00:00');
    const diff = Math.round(Math.abs(d2 - d1) / (1000 * 60 * 60 * 24)) + 1;
    if (badge) badge.textContent = `${diff} Days`;
  }
}

// Interactive Visual Calendar & Cache State
const defaultCalRangeParts = defaultInitialRange.end.split('-');
const calState = {
  viewYear: parseInt(defaultCalRangeParts[0], 10),
  viewMonth: parseInt(defaultCalRangeParts[1], 10) - 1,
  startDate: defaultInitialRange.start,
  endDate: defaultInitialRange.end,
  pickingState: 'none', // 'none' or 'picking_end'
  hoverDate: null
};

// Initial Modal Calendar State (Defaults to Last Week: 7 days ending yesterday)
const initCalState = {
  viewYear: parseInt(defaultCalRangeParts[0], 10),
  viewMonth: parseInt(defaultCalRangeParts[1], 10) - 1,
  startDate: defaultInitialRange.start,
  endDate: defaultInitialRange.end,
  pickingState: 'none', // 'none' or 'picking_end'
  hoverDate: null
};

function renderInitCalendarGrid() {
  const container = document.getElementById('initCalDaysGrid');
  const monthTitle = document.getElementById('initCalMonthTitle');
  if (!container || !monthTitle) return;

  const monthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];
  monthTitle.textContent = `${monthNames[initCalState.viewMonth]} ${initCalState.viewYear}`;

  container.innerHTML = '';

  const y = initCalState.viewYear;
  const m = initCalState.viewMonth;

  // First day of month (0 = Sun, 1 = Mon ... 6 = Sat)
  const firstDay = new Date(y, m, 1);
  let startDayOfWeek = firstDay.getDay();
  // Monday is 0, Sunday is 6
  let firstCol = (startDayOfWeek + 6) % 7;

  // Days in current and previous months
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const prevMonthDays = new Date(y, m, 0).getDate();

  // Trailing days from previous month
  for (let i = firstCol - 1; i >= 0; i--) {
    const dayNum = prevMonthDays - i;
    const prevMonthIdx = m === 0 ? 11 : m - 1;
    const prevYear = m === 0 ? y - 1 : y;
    const dateStr = `${prevYear}-${String(prevMonthIdx + 1).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
    container.appendChild(createInitCalendarCell(dayNum, dateStr, true));
  }

  // Days in current month
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    container.appendChild(createInitCalendarCell(d, dateStr, false));
  }

  // Remaining slots to fill up grid row (multiples of 7)
  const totalCells = firstCol + daysInMonth;
  const nextMonthSlots = (7 - (totalCells % 7)) % 7;
  for (let n = 1; n <= nextMonthSlots; n++) {
    const nextMonthIdx = m === 11 ? 0 : m + 1;
    const nextYear = m === 11 ? y + 1 : y;
    const dateStr = `${nextYear}-${String(nextMonthIdx + 1).padStart(2, '0')}-${String(n).padStart(2, '0')}`;
    container.appendChild(createInitCalendarCell(n, dateStr, true));
  }

  updateInitCalHintAndBadge();
}

function createInitCalendarCell(dayNum, dateStr, isOtherMonth) {
  const cell = document.createElement('div');
  cell.className = 'cal-day-cell';
  cell.dataset.date = dateStr;

  if (isOtherMonth) {
    cell.classList.add('other-month');
  }

  cell.textContent = dayNum;

  const s = initCalState.startDate;
  const e = initCalState.endDate;

  const minD = (s && e) ? (s < e ? s : e) : (s || e);
  const maxD = (s && e) ? (s < e ? e : s) : (s || e);

  if (dateStr === initCalState.startDate) {
    cell.classList.add('range-start');
  }
  if (dateStr === initCalState.endDate && initCalState.pickingState !== 'picking_end') {
    cell.classList.add('range-end');
  }
  if (initCalState.startDate && (!initCalState.endDate || initCalState.pickingState === 'picking_end') && dateStr === initCalState.startDate) {
    cell.classList.add('single-day');
  }
  if (minD && maxD && dateStr >= minD && dateStr <= maxD && initCalState.pickingState !== 'picking_end') {
    cell.classList.add('in-range');
  }

  cell.addEventListener('click', (ev) => {
    ev.stopPropagation();
    // Clear active status on presets
    document.querySelectorAll('.init-preset-btn').forEach(b => b.classList.remove('active'));

    if (initCalState.pickingState === 'none' || !initCalState.startDate) {
      initCalState.startDate = dateStr;
      initCalState.endDate = null;
      initCalState.pickingState = 'picking_end';
      initCalState.hoverDate = null;
      renderInitCalendarGrid();
    } else {
      if (dateStr < initCalState.startDate) {
        initCalState.endDate = initCalState.startDate;
        initCalState.startDate = dateStr;
      } else {
        initCalState.endDate = dateStr;
      }
      initCalState.pickingState = 'none';
      initCalState.hoverDate = null;
      renderInitCalendarGrid();
    }
  });

  cell.addEventListener('mouseenter', () => {
    if (initCalState.pickingState === 'picking_end' && initCalState.startDate) {
      updateInitHoverRange(dateStr);
    }
  });

  return cell;
}

function updateInitHoverRange(hoverDateStr) {
  if (initCalState.pickingState !== 'picking_end' || !initCalState.startDate) return;

  const minD = hoverDateStr < initCalState.startDate ? hoverDateStr : initCalState.startDate;
  const maxD = hoverDateStr < initCalState.startDate ? initCalState.startDate : hoverDateStr;

  const container = document.getElementById('initCalDaysGrid');
  if (!container) return;

  container.querySelectorAll('.cal-day-cell').forEach(c => {
    const d = c.dataset.date;
    if (!d) return;
    const inRange = d >= minD && d <= maxD;
    c.classList.toggle('in-range', inRange);

    if (d === minD && d === maxD) {
      c.classList.add('range-start', 'single-day');
      c.classList.remove('range-end');
    } else if (d === minD) {
      c.classList.add('range-start');
      c.classList.remove('range-end', 'single-day');
    } else if (d === maxD) {
      c.classList.add('range-end');
      c.classList.remove('range-start', 'single-day');
    } else {
      c.classList.remove('range-start', 'range-end', 'single-day');
    }
  });

  const hintEl = document.getElementById('initCalSelectionHint');
  if (hintEl) {
    hintEl.textContent = `Click to select end date: ${formatDateReadable(minD)} → ${formatDateReadable(maxD)}`;
    hintEl.style.color = '#38bdf8';
  }
}

function clearInitHoverRange() {
  if (initCalState.pickingState !== 'picking_end' || !initCalState.startDate) return;

  const container = document.getElementById('initCalDaysGrid');
  if (!container) return;

  container.querySelectorAll('.cal-day-cell').forEach(c => {
    const d = c.dataset.date;
    const isStart = d === initCalState.startDate;
    c.classList.toggle('range-start', isStart);
    c.classList.toggle('single-day', isStart);
    c.classList.remove('range-end');
    c.classList.remove('in-range');
  });

  updateInitCalHintAndBadge();
}

function updateInitCalHintAndBadge() {
  const hintEl = document.getElementById('initCalSelectionHint');
  const badgeEl = document.getElementById('initPeriodDaysBadge');

  const s = initCalState.startDate;
  const e = initCalState.endDate;

  if (hintEl) {
    if (initCalState.pickingState === 'picking_end') {
      hintEl.textContent = `Start date selected (${formatDateReadable(s)}). Now click a date to select end date.`;
      hintEl.style.color = '#38bdf8';
    } else if (s && e) {
      hintEl.textContent = `Selected: ${formatDateReadable(s)} – ${formatDateReadable(e)}`;
      hintEl.style.color = '#cbd5e1';
    } else if (s) {
      hintEl.textContent = `Selected: ${formatDateReadable(s)}`;
      hintEl.style.color = '#cbd5e1';
    } else {
      hintEl.textContent = 'Click start date, then click end date';
      hintEl.style.color = '#94a3b8';
    }
  }

  if (badgeEl && s) {
    const activeE = e || s;
    const minD = s < activeE ? s : activeE;
    const maxD = s < activeE ? activeE : s;
    const d1 = new Date(minD);
    const d2 = new Date(maxD);
    const diff = Math.round((d2 - d1) / (1000 * 60 * 60 * 24)) + 1;
    badgeEl.textContent = `${formatDateReadable(minD)} – ${formatDateReadable(maxD)} (${diff} Day${diff > 1 ? 's' : ''})`;
  }
}

// Initial City & Period Setup Modal Logic
function initSessionDialog() {
  const modal = document.getElementById('initSessionModal');
  const form = document.getElementById('initSessionForm');
  const cityButtons = document.querySelectorAll('.init-city-btn');
  const customCityInput = document.getElementById('initCustomCityInput');
  const selectedLabel = document.getElementById('initSelectedCityLabel');
  const presetButtons = document.querySelectorAll('.init-preset-btn');
  const prevBtn = document.getElementById('initCalPrevMonth');
  const nextBtn = document.getElementById('initCalNextMonth');
  const grid = document.getElementById('initCalDaysGrid');
  const btnClose = document.getElementById('btnCloseInitModal');
  const btnOpenModal = document.getElementById('btnOpenInitModal');

  if (!modal || !form) return;

  let currentChosenCity = state.city || 'isfahan';

  // Wire up the 4 primary cities
  cityButtons.forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      cityButtons.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentChosenCity = btn.dataset.city;
      const cityName = btn.querySelector('.city-name') ? btn.querySelector('.city-name').textContent : btn.dataset.city;
      if (selectedLabel) selectedLabel.textContent = cityName;
      if (customCityInput) customCityInput.value = '';
    });
  });

  // Wire up custom city input
  if (customCityInput) {
    customCityInput.addEventListener('input', () => {
      const val = customCityInput.value.trim();
      if (val) {
        cityButtons.forEach(b => b.classList.remove('active'));
        currentChosenCity = val.toLowerCase();
        if (selectedLabel) selectedLabel.textContent = val;
      } else {
        // Fall back to active button if any
        const activeBtn = document.querySelector('.init-city-btn.active');
        if (activeBtn) {
          currentChosenCity = activeBtn.dataset.city;
          const cityName = activeBtn.querySelector('.city-name') ? activeBtn.querySelector('.city-name').textContent : activeBtn.dataset.city;
          if (selectedLabel) selectedLabel.textContent = cityName;
        } else {
          // Select isfahan by default
          const isfahanBtn = document.querySelector('.init-city-btn[data-city="isfahan"]');
          if (isfahanBtn) isfahanBtn.classList.add('active');
          currentChosenCity = 'isfahan';
          if (selectedLabel) selectedLabel.textContent = 'Isfahan';
        }
      }
    });
  }

  // Wire up visual calendar navigation
  if (prevBtn) {
    prevBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      initCalState.viewMonth--;
      if (initCalState.viewMonth < 0) {
        initCalState.viewMonth = 11;
        initCalState.viewYear--;
      }
      renderInitCalendarGrid();
    });
  }

  if (nextBtn) {
    nextBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      initCalState.viewMonth++;
      if (initCalState.viewMonth > 11) {
        initCalState.viewMonth = 0;
        initCalState.viewYear++;
      }
      renderInitCalendarGrid();
    });
  }

  if (grid) {
    grid.addEventListener('mouseleave', () => {
      clearInitHoverRange();
    });
  }

  // Wire up presets
  presetButtons.forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      presetButtons.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');

      let sDate = btn.dataset.start;
      let eDate = btn.dataset.end;

      if (btn.dataset.single === 'yesterday') {
        const yest = new Date();
        yest.setDate(yest.getDate() - 1);
        const y = yest.getFullYear();
        const m = String(yest.getMonth() + 1).padStart(2, '0');
        const d = String(yest.getDate()).padStart(2, '0');
        sDate = `${y}-${m}-${d}`;
        eDate = sDate;
      } else if (btn.dataset.relative) {
        const days = parseInt(btn.dataset.relative, 10);
        const rng = getRelativeDateRange(days);
        sDate = rng.start;
        eDate = rng.end;
      }

      if (sDate && eDate) {
        initCalState.startDate = sDate;
        initCalState.endDate = eDate;
        initCalState.pickingState = 'none';
        initCalState.hoverDate = null;
        const parts = sDate.split('-');
        initCalState.viewYear = parseInt(parts[0], 10);
        initCalState.viewMonth = parseInt(parts[1], 10) - 1;
        renderInitCalendarGrid();
      }
    });
  });

  // Default to Last Week (7 days ending yesterday)
  const defaultLastWeek = getRelativeDateRange(7);
  initCalState.startDate = defaultLastWeek.start;
  initCalState.endDate = defaultLastWeek.end;
  initCalState.pickingState = 'none';
  initCalState.hoverDate = null;
  const initEndParts = defaultLastWeek.end.split('-');
  initCalState.viewYear = parseInt(initEndParts[0], 10);
  initCalState.viewMonth = parseInt(initEndParts[1], 10) - 1;

  presetButtons.forEach(b => {
    b.classList.toggle('active', b.dataset.preset === 'last_week');
  });

  // Render initial calendar
  renderInitCalendarGrid();

  // Form submit -> Load data & open map
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const defaultRng = getRelativeDateRange(7);
    const s = initCalState.startDate || defaultRng.start;
    const end = initCalState.endDate || initCalState.startDate || defaultRng.end;
    const minD = s < end ? s : end;
    const maxD = s < end ? end : s;

    state.city = currentChosenCity;
    state.startDate = minD;
    state.endDate = maxD;
    state.selectedDates = [];

    // Sync calState for the top-bar calendar popover
    calState.startDate = minD;
    calState.endDate = maxD;
    calState.pickingState = 'none';
    calState.hoverDate = null;
    const parts = minD.split('-');
    calState.viewYear = parseInt(parts[0], 10);
    calState.viewMonth = parseInt(parts[1], 10) - 1;

    // Sync input fields & trigger label
    const cityInp = document.getElementById('cityInput');
    if (cityInp) cityInp.value = currentChosenCity;
    const inpStart = document.getElementById('inputStartDate');
    if (inpStart) inpStart.value = minD;
    const inpEnd = document.getElementById('inputEndDate');
    if (inpEnd) inpEnd.value = maxD;

    updateCalendarTriggerLabel();

    const submitBtn = document.getElementById('btnInitLoadMap');
    if (submitBtn) {
      submitBtn.classList.add('btn-loading');
      submitBtn.disabled = true;
    }

    modal.classList.remove('open');
    setTimeout(() => { if (map) map.invalidateSize(); }, 60);
    setTimeout(() => { if (map) map.invalidateSize(); }, 350);

    // Fetch city fleet data and open map
    try {
      await loadCityData(state.city, true);
    } finally {
      if (submitBtn) {
        submitBtn.classList.remove('btn-loading');
        submitBtn.disabled = false;
      }
    }
  });

  const btnInitGoToIncentive = document.getElementById('btnInitGoToIncentive');
  if (btnInitGoToIncentive) {
    btnInitGoToIncentive.addEventListener('click', (e) => {
      e.preventDefault();
      modal.classList.remove('open');
      const targetCity = (currentChosenCity || state.city || 'isfahan').trim();
      state.city = targetCity;
      const defaultRng = getRelativeDateRange(7);
      const targetDate = initCalState.endDate || initCalState.startDate || state.endDate || defaultRng.end;

      const cityInp = document.getElementById('cityInput');
      if (cityInp) cityInp.value = targetCity;
      const incCityInput = document.getElementById('incPlanCity');
      if (incCityInput) incCityInput.value = targetCity;
      const incDateInput = document.getElementById('incPlanDate');
      if (incDateInput) incDateInput.value = targetDate;

      if (typeof switchMainTab === 'function') {
        switchMainTab('incentivePlan');
      }
      if (typeof setIncEvaluationDate === 'function') {
        setIncEvaluationDate(targetDate);
      }
    });
  }

  if (btnOpenModal) {
    btnOpenModal.addEventListener('click', (e) => {
      e.preventDefault();
      // Sync dialog with current state before opening
      const defaultRng = getRelativeDateRange(7);
      initCalState.startDate = state.startDate || defaultRng.start;
      initCalState.endDate = state.endDate || defaultRng.end;
      initCalState.pickingState = 'none';
      initCalState.hoverDate = null;
      if (initCalState.startDate) {
        const parts = (initCalState.endDate || initCalState.startDate).split('-');
        initCalState.viewYear = parseInt(parts[0], 10);
        initCalState.viewMonth = parseInt(parts[1], 10) - 1;
      }
      renderInitCalendarGrid();

      presetButtons.forEach(b => {
        let isMatch = false;
        if (b.dataset.single === 'yesterday') {
          const yRng = getRelativeDateRange(1);
          isMatch = (initCalState.startDate === yRng.start && initCalState.endDate === yRng.end);
        } else if (b.dataset.relative) {
          const days = parseInt(b.dataset.relative, 10);
          const rng = getRelativeDateRange(days);
          isMatch = (initCalState.startDate === rng.start && initCalState.endDate === rng.end);
        }
        b.classList.toggle('active', isMatch);
      });

      let matched = false;
      cityButtons.forEach(b => {
        if (b.dataset.city.toLowerCase() === (state.city || '').toLowerCase()) {
          b.classList.add('active');
          matched = true;
          const cityName = b.querySelector('.city-name') ? b.querySelector('.city-name').textContent : b.dataset.city;
          if (selectedLabel) selectedLabel.textContent = cityName;
        } else {
          b.classList.remove('active');
        }
      });

      if (!matched && customCityInput) {
        customCityInput.value = state.city || '';
        if (selectedLabel) selectedLabel.textContent = state.city || '';
      } else if (customCityInput) {
        customCityInput.value = '';
      }

      modal.classList.add('open');
    });
  }

  if (btnClose) {
    btnClose.addEventListener('click', () => {
      modal.classList.remove('open');
      setTimeout(() => { if (map) map.invalidateSize(); }, 60);
      setTimeout(() => { if (map) map.invalidateSize(); }, 350);
      if (!state.data) {
        state.startDate = initCalState.startDate;
        state.endDate = initCalState.endDate;
        loadCityData(state.city || 'isfahan', true);
      }
    });
  }
}

function initCalendarUI() {
  calState.startDate = state.startDate;
  calState.endDate = state.endDate;
  if (state.endDate || state.startDate) {
    const parts = (state.endDate || state.startDate).split('-');
    calState.viewYear = parseInt(parts[0], 10);
    calState.viewMonth = parseInt(parts[1], 10) - 1;
  }
  const inpStart = document.getElementById('inputStartDate');
  if (inpStart) inpStart.value = state.startDate;
  const inpEnd = document.getElementById('inputEndDate');
  if (inpEnd) inpEnd.value = state.endDate;

  updateCalendarTriggerLabel();

  const prevBtn = document.getElementById('calPrevMonth');
  const nextBtn = document.getElementById('calNextMonth');
  if (prevBtn) {
    prevBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      calState.viewMonth--;
      if (calState.viewMonth < 0) {
        calState.viewMonth = 11;
        calState.viewYear--;
      }
      renderCalendarGrid();
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      calState.viewMonth++;
      if (calState.viewMonth > 11) {
        calState.viewMonth = 0;
        calState.viewYear++;
      }
      renderCalendarGrid();
    });
  }

  // Mouseleave on grid to clear hover preview back to start date
  const daysGrid = document.getElementById('calDaysGrid');
  if (daysGrid) {
    daysGrid.addEventListener('mouseleave', () => {
      clearHoverRange();
    });
  }

  // Refresh cache button in calendar popover
  const btnCalRefresh = document.getElementById('btnCalRefreshCache');
  if (btnCalRefresh) {
    btnCalRefresh.addEventListener('click', (e) => {
      e.stopPropagation();
      const popover = document.getElementById('calendarPopover');
      if (popover) popover.classList.remove('open');
      loadCityData(state.city, false, true);
    });
  }
}

function renderCalendarGrid() {
  const container = document.getElementById('calDaysGrid');
  const monthTitle = document.getElementById('calMonthTitle');
  if (!container || !monthTitle) return;

  const monthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];
  monthTitle.textContent = `${monthNames[calState.viewMonth]} ${calState.viewYear}`;

  container.innerHTML = '';

  const y = calState.viewYear;
  const m = calState.viewMonth;

  // First day of month (0 = Sun, 1 = Mon ... 6 = Sat)
  const firstDay = new Date(y, m, 1);
  let startDayOfWeek = firstDay.getDay();
  // Monday is 0, Sunday is 6
  let firstCol = (startDayOfWeek + 6) % 7;

  // Days in current and previous months
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const prevMonthDays = new Date(y, m, 0).getDate();

  // Trailing days from previous month
  for (let i = firstCol - 1; i >= 0; i--) {
    const dayNum = prevMonthDays - i;
    const prevMonthIdx = m === 0 ? 11 : m - 1;
    const prevYear = m === 0 ? y - 1 : y;
    const dateStr = `${prevYear}-${String(prevMonthIdx + 1).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
    const cell = createCalendarDayCell(dayNum, dateStr, true);
    container.appendChild(cell);
  }

  // Days in current month
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const cell = createCalendarDayCell(d, dateStr, false);
    container.appendChild(cell);
  }

  // Remaining slots to fill up grid row (multiples of 7)
  const totalCells = firstCol + daysInMonth;
  const nextMonthSlots = (7 - (totalCells % 7)) % 7;
  for (let n = 1; n <= nextMonthSlots; n++) {
    const nextMonthIdx = m === 11 ? 0 : m + 1;
    const nextYear = m === 11 ? y + 1 : y;
    const dateStr = `${nextYear}-${String(nextMonthIdx + 1).padStart(2, '0')}-${String(n).padStart(2, '0')}`;
    const cell = createCalendarDayCell(n, dateStr, true);
    container.appendChild(cell);
  }

  updateCalendarCacheStats();
}

function createCalendarDayCell(dayNum, dateStr, isOtherMonth) {
  const cell = document.createElement('div');
  cell.className = 'cal-day-cell';
  cell.dataset.date = dateStr;

  if (isOtherMonth) {
    cell.classList.add('other-month');
  }

  cell.textContent = dayNum;

  // Dot indicator if date is already in state.allDates (cached)
  const isCached = state.allDates && state.allDates.includes(dateStr);
  if (isCached) {
    const dot = document.createElement('span');
    dot.className = 'cal-day-cache-dot';
    dot.title = 'Cached in memory';
    cell.appendChild(dot);
  }

  // Selection states
  const s = calState.startDate;
  const e = calState.endDate;

  const minD = (s && e) ? (s < e ? s : e) : (s || e);
  const maxD = (s && e) ? (s < e ? e : s) : (s || e);

  if (dateStr === calState.startDate) {
    cell.classList.add('range-start');
  }
  if (dateStr === calState.endDate && calState.pickingState !== 'picking_end') {
    cell.classList.add('range-end');
  }
  if (calState.startDate && (!calState.endDate || calState.pickingState === 'picking_end') && dateStr === calState.startDate) {
    cell.classList.add('single-day');
  }
  if (minD && maxD && dateStr >= minD && dateStr <= maxD && calState.pickingState !== 'picking_end') {
    cell.classList.add('in-range');
  }

  // Click handler: Click 1 selects start, Click 2 selects end, next click starts fresh
  cell.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (calState.pickingState === 'none' || !calState.startDate) {
      // First click: select start date
      calState.startDate = dateStr;
      calState.endDate = null;
      calState.pickingState = 'picking_end';
      calState.hoverDate = null;
      renderCalendarGrid();
    } else {
      // Second click: select end date
      if (dateStr < calState.startDate) {
        calState.endDate = calState.startDate;
        calState.startDate = dateStr;
      } else {
        calState.endDate = dateStr;
      }
      calState.pickingState = 'none';
      calState.hoverDate = null;
      renderCalendarGrid();
    }
  });

  // Hover handler for range preview without recreating DOM nodes
  cell.addEventListener('mouseenter', () => {
    if (calState.pickingState === 'picking_end' && calState.startDate) {
      updateHoverRange(dateStr);
    }
  });

  return cell;
}

function updateHoverRange(hoverDateStr) {
  if (calState.pickingState !== 'picking_end' || !calState.startDate) return;

  const minD = hoverDateStr < calState.startDate ? hoverDateStr : calState.startDate;
  const maxD = hoverDateStr < calState.startDate ? calState.startDate : hoverDateStr;

  const container = document.getElementById('calDaysGrid');
  if (!container) return;

  container.querySelectorAll('.cal-day-cell').forEach(c => {
    const d = c.dataset.date;
    if (!d) return;
    const inRange = d >= minD && d <= maxD;
    c.classList.toggle('in-range', inRange);

    if (d === minD && d === maxD) {
      c.classList.add('range-start');
      c.classList.add('single-day');
      c.classList.remove('range-end');
    } else if (d === minD) {
      c.classList.add('range-start');
      c.classList.remove('range-end');
      c.classList.remove('single-day');
    } else if (d === maxD) {
      c.classList.add('range-end');
      c.classList.remove('range-start');
      c.classList.remove('single-day');
    } else {
      c.classList.remove('range-start');
      c.classList.remove('range-end');
      c.classList.remove('single-day');
    }
  });

  updateCalendarCacheStats(hoverDateStr);
}

function clearHoverRange() {
  if (calState.pickingState !== 'picking_end' || !calState.startDate) return;

  const container = document.getElementById('calDaysGrid');
  if (!container) return;

  container.querySelectorAll('.cal-day-cell').forEach(c => {
    const d = c.dataset.date;
    const isStart = d === calState.startDate;
    c.classList.toggle('range-start', isStart);
    c.classList.toggle('single-day', isStart);
    c.classList.remove('range-end');
    c.classList.remove('in-range');
  });

  updateCalendarCacheStats(null);
}

function updateCalendarCacheStats(previewEndDate = null) {
  const daysText = document.getElementById('calCacheDaysText');
  const desc = document.getElementById('calCacheDesc');
  const hintEl = document.getElementById('calSelectionHint');

  // Update selection hint text
  if (hintEl) {
    if (calState.pickingState === 'picking_end') {
      if (previewEndDate) {
        const minD = calState.startDate < previewEndDate ? calState.startDate : previewEndDate;
        const maxD = calState.startDate < previewEndDate ? previewEndDate : calState.startDate;
        hintEl.textContent = `Click to select end date: ${formatDateReadable(minD)} → ${formatDateReadable(maxD)}`;
        hintEl.style.color = '#38bdf8';
      } else {
        hintEl.textContent = `Start date selected (${formatDateReadable(calState.startDate)}). Now click a date to select end date.`;
        hintEl.style.color = '#38bdf8';
      }
    } else if (calState.startDate && calState.endDate) {
      hintEl.textContent = `Selected: ${formatDateReadable(calState.startDate)} – ${formatDateReadable(calState.endDate)}`;
      hintEl.style.color = '#cbd5e1';
    } else if (calState.startDate) {
      hintEl.textContent = `Selected: ${formatDateReadable(calState.startDate)}`;
      hintEl.style.color = '#cbd5e1';
    } else {
      hintEl.textContent = `Click start date, then click end date`;
      hintEl.style.color = '#94a3b8';
    }
  }

  if (!daysText) return;

  if (!state.allDates || state.allDates.length === 0) {
    daysText.textContent = 'No cached data';
    return;
  }

  let selectedList = [];
  const activeEnd = previewEndDate || calState.endDate || calState.startDate;
  if (calState.startDate && activeEnd) {
    const minD = calState.startDate < activeEnd ? calState.startDate : activeEnd;
    const maxD = calState.startDate < activeEnd ? activeEnd : calState.startDate;
    let curr = new Date(minD);
    const end = new Date(maxD);
    while (curr <= end) {
      selectedList.push(curr.toISOString().split('T')[0]);
      curr.setDate(curr.getDate() + 1);
    }
  }

  const cachedCount = selectedList.filter(d => state.allDates.includes(d)).length;
  const missingCount = selectedList.length - cachedCount;

  if (missingCount === 0 && selectedList.length > 0) {
    daysText.textContent = `⚡ All ${selectedList.length} days cached (0ms)`;
    daysText.style.color = '#10b981';
    if (desc) desc.textContent = 'Selected range is fully cached in memory.';
  } else if (missingCount > 0) {
    daysText.textContent = `⏳ ${cachedCount} cached, ${missingCount} missing`;
    daysText.style.color = '#f59e0b';
    if (desc) desc.textContent = `Only ${missingCount} missing days will be fetched from database.`;
  } else {
    daysText.textContent = `${state.allDates.length} days cached`;
    daysText.style.color = '#38bdf8';
  }
}

function updateCacheStatusUI(data) {
  const pill = document.getElementById('cacheStatusPill');
  const text = document.getElementById('cacheStatusText');
  if (!pill || !text) return;

  const src = data.data_source || '';

  if (src.includes('Cached') || src.includes('0ms')) {
    pill.className = 'cache-status-pill live';
    text.textContent = '⚡ ClickHouse Cached (0ms)';
    pill.title = src;
  } else if (src.includes('Live')) {
    pill.className = 'cache-status-pill live';
    text.textContent = '🟢 ClickHouse Live';
    pill.title = src;
  } else {
    pill.className = 'cache-status-pill live';
    text.textContent = '⚡ In-Memory Cache';
    pill.title = src;
  }

  // Update bottom drawer badge
  const slicerBadge = document.getElementById('slicerCacheBadge');
  if (slicerBadge) {
    slicerBadge.textContent = '⚡ DB Connected';
    slicerBadge.className = 'slicer-cache-badge';
    slicerBadge.title = 'Live ClickHouse database connected.';
  }

  updateCalendarCacheStats();
}

// Circle spinner & locking state management when adding or removing days
function setDaysUpdating(isUpdating, message = 'Updating selected days...') {
  state.isUpdatingDays = isUpdating;

  const spinnerEl = document.getElementById('daysUpdatingSpinner');
  if (spinnerEl) {
    spinnerEl.style.display = isUpdating ? 'inline-flex' : 'none';
    if (isUpdating && message) {
      const label = spinnerEl.querySelector('.days-updating-label');
      if (label) label.textContent = message;
    }
  }

  const daysBar = document.querySelector('.days-bar');
  if (daysBar) daysBar.classList.toggle('is-updating', isUpdating);

  const pillsContainer = document.getElementById('daysPillsContainer');
  if (pillsContainer) pillsContainer.classList.toggle('is-updating', isUpdating);

  const quickActions = document.querySelector('.days-quick-actions');
  if (quickActions) quickActions.classList.toggle('is-updating', isUpdating);

  showLoading(isUpdating, message);
}

async function applyNewDatePeriod(startDate, endDate) {
  if (state.isUpdatingDays) return;
  state.startDate = startDate;
  state.endDate = endDate;
  state.selectedDates = null; // Reset to select all dates in new period
  updateCalendarTriggerLabel();
  const cardStart = document.getElementById('bikerExportStartDate');
  const cardEnd = document.getElementById('bikerExportEndDate');
  if (cardStart) cardStart.value = startDate;
  if (cardEnd) cardEnd.value = endDate;
  updateBikerPeriodDisplay(startDate, endDate);

  setDaysUpdating(true, 'Applying date range...');
  await new Promise(r => setTimeout(r, 80));
  try {
    await loadCityData(state.city, false);
  } finally {
    setTimeout(() => {
      setDaysUpdating(false);
    }, 120);
  }
}

// Client-side fast memory cache for analyzed city data
const clientDataCache = new Map();
let currentFetchController = null;

function buildClientCacheKey(city, threshold, minOrders, customerId, startDate, endDate, selectedDates, shift = 'all') {
  let datesPart = 'ALL';
  const allCount = (state.allDates || []).length;
  if (selectedDates && selectedDates.length > 0) {
    if (allCount === 0 || selectedDates.length < allCount) {
      datesPart = selectedDates.slice().sort().join(',');
    }
  }
  let shiftPart = 'all';
  if (shift && shift !== 'all') {
    const list = Array.isArray(shift) ? shift : String(shift).split(',');
    const norm = list.map(s => String(s).trim().toLowerCase()).filter(s => s && s !== 'all');
    if (norm.length > 0 && norm.length < 7) {
      shiftPart = norm.sort().join(',');
    }
  }
  return `${city}_${threshold}_${minOrders}_${customerId}_${startDate}_${endDate}_${datesPart}_${shiftPart}`;
}

// Pre-warm client cache with individual shifts and single days in background for 0ms instant switching
function preWarmClientCache(data) {
  if (!data || !data.all_dates || data.all_dates.length === 0) return;

  const targetShifts = [
    'shift_1', 'shift_2', 'shift_3', 'shift_4', 'shift_5', 'shift_6', 'shift_7',
    'shift_3,shift_6', 'shift_2,shift_3,shift_4,shift_5', 'shift_1,shift_7'
  ];

  // Warm all individual shifts and presets in parallel
  targetShifts.forEach(sId => {
    const sKey = buildClientCacheKey(
      state.city,
      state.threshold,
      state.minOrders,
      state.customerId,
      state.startDate,
      state.endDate,
      null,
      sId
    );
    if (!clientDataCache.has(sKey)) {
      const p = new URLSearchParams({
        city: state.city,
        threshold: state.threshold,
        min_orders: state.minOrders,
        customer_id: state.customerId,
        start_date: state.startDate,
        end_date: state.endDate,
        shift: sId,
      });
      fetch(`/api/data?${p.toString()}`)
        .then(r => r.ok ? r.json() : null)
        .then(res => {
          if (res) {
            clientDataCache.set(sKey, res);
          }
        })
        .catch(() => {});
    }
  });

  // Warm individual dates in parallel
  (data.all_dates || []).forEach(d => {
    const dKey = buildClientCacheKey(
      state.city,
      state.threshold,
      state.minOrders,
      state.customerId,
      state.startDate,
      state.endDate,
      [d],
      'all'
    );
    if (!clientDataCache.has(dKey)) {
      const p = new URLSearchParams({
        city: state.city,
        threshold: state.threshold,
        min_orders: state.minOrders,
        customer_id: state.customerId,
        start_date: state.startDate,
        end_date: state.endDate,
        shift: 'all',
        dates: d,
      });
      fetch(`/api/data?${p.toString()}`)
        .then(r => r.ok ? r.json() : null)
        .then(res => {
          if (res) {
            clientDataCache.set(dKey, res);
          }
        })
        .catch(() => {});
    }
  });
}

// Apply fetched or cached city data to state and UI
function applyCityData(data, isNewCity = false) {
  state.data = data;
  state.allDates = data.all_dates || [];
  state.selectedDates = data.selected_dates || data.all_dates || [];
  state.dailyStats = data.daily_stats || [];
  state.shift = data.shift ? data.shift.id : (state.shift || 'all');
  state.stagedShift = state.shift;
  state.stagedStartDate = state.startDate;
  state.stagedEndDate = state.endDate;
  setPendingChanges(false);

  updateCalendarTriggerLabel();

  const shiftSelect = document.getElementById('pricingShiftSelect');
  if (shiftSelect && shiftSelect.value !== state.shift) {
    shiftSelect.value = state.shift;
  }
  const shiftBadge = document.getElementById('shiftHoursBadge');
  if (shiftBadge) {
    const meta = SHIFT_METADATA[state.shift] || SHIFT_METADATA.all;
    shiftBadge.textContent = meta.badge;
  }

  const activePillText = document.getElementById('activeFilterText');
  if (activePillText) {
    const sName = (data.shift && data.shift.label) ? data.shift.label : 'All Day';
    const ordCount = data.total_orders_in_shift !== undefined ? data.total_orders_in_shift : (data.kpis ? data.kpis.total_orders : 0);
    activePillText.innerHTML = `Active: <b>${formatDateDisplay(state.startDate, state.endDate)}</b> &bull; <b>${sName}</b> (${ordCount.toLocaleString()} ord)`;
  }

  const modalStart = document.getElementById('inputStartDate');
  const modalEnd = document.getElementById('inputEndDate');
  if (modalStart) modalStart.value = state.startDate;
  if (modalEnd) modalEnd.value = state.endDate;

  // Clear selections only when switching to an entirely different city
  // Adding or removing dates retains multi-selected cells!
  if (isNewCity) {
    clearHexSelection();
    closeSingleInspector();
  }

  // Hide database connection alert banner if previously shown
  const banner = document.getElementById('hexmapDbStatusBanner');
  if (banner) {
    banner.style.display = 'none';
  }

  updateKpis(data.kpis, state.city, data.data_source);
  updateCacheStatusUI(data);
  renderDaysSelector(state.dailyStats, state.allDates, state.selectedDates);
  renderMapHexagons();
  resizeFilterSliders();
  renderBottlenecks(data.bottlenecks);

  if (isNewCity) {
    centerAndZoomMap(false);
  }

  syncSlicerFromData(data);
  updateLegend();
  updateResolutionUI();
}

// Fetch city data from API with client-side & server-side caching
async function loadCityData(city, isNewCity = false, forceRefresh = false, isSilent = false) {
  state.city = city;

  if (forceRefresh) {
    clientDataCache.clear();
  }

  const cacheKey = buildClientCacheKey(
    city,
    state.threshold,
    state.minOrders,
    state.customerId,
    state.startDate,
    state.endDate,
    state.selectedDates,
    state.shift || 'all'
  );

  // Instant response if already cached in client memory
  if (!forceRefresh && clientDataCache.has(cacheKey)) {
    const cachedData = clientDataCache.get(cacheKey);
    applyCityData(cachedData, isNewCity);
    return;
  }

  // Cancel any prior in-flight fetch to avoid stale out-of-order responses
  if (currentFetchController) {
    currentFetchController.abort();
  }
  currentFetchController = new AbortController();

  if (!isSilent) {
    showLoading(true, `Analyzing ${city.toUpperCase()} Fleet HA${state.threshold}% SLA...`);
  }

  try {
    const params = new URLSearchParams({
      city: city,
      threshold: state.threshold,
      min_orders: state.minOrders,
      customer_id: state.customerId,
      start_date: state.startDate,
      end_date: state.endDate,
      shift: state.shift || 'all',
    });

    if (forceRefresh) {
      params.append('force_refresh', 'true');
    }

    if (state.selectedDates && state.selectedDates.length > 0) {
      params.append('dates', state.selectedDates.join(','));
    }

    const res = await fetch(`/api/data?${params.toString()}`, {
      signal: currentFetchController.signal,
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      const errorMsg = errJson.detail || `Server returned ${res.status}`;
      throw new Error(errorMsg);
    }
    const data = await res.json();

    // Cache in client memory (keep up to 256 recent combinations)
    clientDataCache.set(cacheKey, data);
    if (clientDataCache.size > 256) {
      const oldestKey = clientDataCache.keys().next().value;
      clientDataCache.delete(oldestKey);
    }

    // Hide any previous error banners
    const banner = document.getElementById('hexmapDbStatusBanner');
    if (banner) banner.style.display = 'none';
    const initBanner = document.getElementById('initDbStatusBanner');
    if (initBanner) initBanner.style.display = 'none';

    applyCityData(data, isNewCity);
    preWarmClientCache(data);
  } catch (err) {
    if (err.name === 'AbortError') return;
    console.error('Error loading city data:', err);

    let msg = err.message || 'Connection failed';
    if (msg.startsWith('Cannot connect to ClickHouse database: Cannot connect')) {
      msg = msg.replace('Cannot connect to ClickHouse database: ', '');
    }

    // Show prominent database connection error banner on map
    const banner = document.getElementById('hexmapDbStatusBanner');
    const bannerTitle = document.getElementById('hexmapDbStatusTitle');
    const bannerDetail = document.getElementById('hexmapDbStatusDetail');
    if (banner) {
      banner.style.display = 'flex';
      if (bannerTitle) bannerTitle.textContent = 'Cannot Connect to Database';
      if (bannerDetail) bannerDetail.textContent = msg;
    }

    // Also update setup modal banner
    const initBanner = document.getElementById('initDbStatusBanner');
    const initTitle = document.getElementById('initDbStatusTitle');
    const initDetail = document.getElementById('initDbStatusDetail');
    if (initBanner) {
      initBanner.style.display = 'block';
      if (initTitle) initTitle.textContent = 'Cannot Connect to Database';
      if (initDetail) initDetail.textContent = msg;
    }

    // Update Top Cache Status Pill to Error
    const pill = document.getElementById('cacheStatusPill');
    const text = document.getElementById('cacheStatusText');
    if (pill && text) {
      pill.className = 'cache-status-pill error';
      text.textContent = '❌ Cannot Connect';
      pill.title = err.message;
    }

    // Update bottom drawer badge to Error
    const slicerBadge = document.getElementById('slicerCacheBadge');
    if (slicerBadge) {
      slicerBadge.className = 'slicer-cache-badge error';
      slicerBadge.textContent = '❌ Cannot Connect';
      slicerBadge.title = err.message;
    }

    // Clear any previous hexagon layers from map so no fake/stale data is visible
    if (hexLayerGroup) hexLayerGroup.clearLayers();
    if (labelLayerGroup) labelLayerGroup.clearLayers();
    if (selectionBorderLayerGroup) selectionBorderLayerGroup.clearLayers();
    state.polygons = [];
    state.data = null;

    resetKpisToDisconnected();

    if (typeof showIncentiveToast === 'function') {
      showIncentiveToast(`Database Connection Failed: ${err.message}`, 'error');
    }
  } finally {
    if (!isSilent) {
      showLoading(false);
    }
  }
}

// Reset KPI cards and controls when database is disconnected
function resetKpisToDisconnected() {
  const haEl = document.getElementById('kpiHaPct');
  if (haEl) {
    haEl.textContent = '--%';
    haEl.className = 'kpi-val';
  }
  const badgeEl = document.getElementById('citySlaBadge');
  if (badgeEl) badgeEl.style.display = 'none';

  const kpiSlowRatio = document.getElementById('kpiSlowRatio');
  if (kpiSlowRatio) kpiSlowRatio.textContent = 'Disconnected';

  const cityTotalOrdersLabel = document.getElementById('cityTotalOrdersLabel');
  if (cityTotalOrdersLabel) cityTotalOrdersLabel.textContent = '0 Orders';

  const haOrdersCountEl = document.getElementById('kpiHaOrdersCount');
  if (haOrdersCountEl) haOrdersCountEl.textContent = '0';

  const totalOrdersEl = document.getElementById('kpiTotalOrdersVal');
  if (totalOrdersEl) totalOrdersEl.textContent = '0';

  const meanDurEl = document.getElementById('kpiMeanDuration');
  if (meanDurEl) meanDurEl.textContent = '-- min';

  const meanFareEl = document.getElementById('kpiMeanFare');
  if (meanFareEl) meanFareEl.textContent = '0';

  const meanIncEl = document.getElementById('kpiMeanIncentive');
  if (meanIncEl) meanIncEl.textContent = '+0 inc';

  const fareSurgeEl = document.getElementById('kpiFareSurge');
  if (fareSurgeEl) fareSurgeEl.textContent = '(Surge: --)';

  const bottlenecksList = document.getElementById('bottlenecksList');
  if (bottlenecksList) bottlenecksList.innerHTML = '<div style="font-size:11px;color:#ef4444;padding:8px">Cannot connect to database</div>';

  const daysRow = document.getElementById('slicerDaysRow');
  if (daysRow) daysRow.innerHTML = '<span style="font-size:11px;color:#ef4444;padding:8px">Cannot connect to ClickHouse database</span>';
}

// Dynamically rescale Primary Metric (SLA breach / Mean duration / City HA share / Biker Fare) and Min Orders filter sliders to the max in active data
function resizeFilterSliders() {
  if (!state.data) return;
  const layerData = state.data.layers?.[state.currentLayer]?.res?.[state.currentRes];
  const hexes = layerData?.hexes || [];

  let maxSla = 0;
  let maxMean = 0;
  let maxOrders = 0;
  let maxShare = 0;
  let maxFare = 0;
  hexes.forEach(h => {
    if (h.pct > maxSla) maxSla = h.pct;
    if (h.mean > maxMean) maxMean = h.mean;
    if (h.orders > maxOrders) maxOrders = h.orders;
    if (h.avg_fare && h.avg_fare > maxFare) maxFare = h.avg_fare;
    const s = getHexSharePct(h);
    if (s > maxShare) maxShare = s;
  });

  const isHa = state.colorMetric === 'ha';
  const isMean = state.colorMetric === 'mean';
  const isShare = state.colorMetric === 'share';
  const isFare = state.colorMetric === 'fare';

  // Scale Primary Metric Filter slider (HA%, Mean Duration, City HA Share, or Biker Fare)
  const breachSlider = document.getElementById('sliderBreachFilter');
  if (breachSlider) {
    if (isHa) {
      breachSlider.min = 0;
      breachSlider.max = 5;
      breachSlider.step = 0.1;
      if (state.minBreachFilter > 5) {
        state.minBreachFilter = 0;
      }
      breachSlider.value = state.minBreachFilter;
      breachSlider.dataset.dataMax = '5';
    } else if (isMean) {
      const ceilMean = Math.ceil(maxMean);
      const sliderMax = Math.max(ceilMean, 10);
      breachSlider.min = 0;
      breachSlider.max = sliderMax;
      breachSlider.step = sliderMax > 20 ? 1 : 0.5;
      if ((state.minMeanFilter || 0) > sliderMax) {
        state.minMeanFilter = 0;
      }
      breachSlider.value = state.minMeanFilter || 0;
      breachSlider.dataset.dataMax = ceilMean;
    } else if (isFare) {
      const ceilFare = Math.ceil(maxFare / 1000) * 1000 || 80000;
      const sliderMax = Math.max(ceilFare, 10000);
      breachSlider.min = 0;
      breachSlider.max = sliderMax;
      breachSlider.step = 1000;
      if ((state.minFareFilter || 0) > sliderMax) {
        state.minFareFilter = 0;
      }
      breachSlider.value = state.minFareFilter || 0;
      breachSlider.dataset.dataMax = Math.round(maxFare).toString();
    } else {
      const ceilShare = Math.ceil(maxShare * 1.05) || 5;
      const sliderMax = Math.max(ceilShare, 2);
      breachSlider.min = 0;
      breachSlider.max = sliderMax;
      breachSlider.step = 0.1;
      if ((state.minShareFilter || 0) > sliderMax) {
        state.minShareFilter = 0;
      }
      breachSlider.value = state.minShareFilter || 0;
      breachSlider.dataset.dataMax = maxShare.toFixed(1);
    }
  }

  // Scale Min Orders in Cell slider
  const ordersSlider = document.getElementById('sliderOrdersFilter');
  if (ordersSlider) {
    const sliderMax = Math.max(maxOrders, 10);
    ordersSlider.max = sliderMax;
    ordersSlider.step = 1;
    if (state.minOrdersFilter > sliderMax) {
      state.minOrdersFilter = 0;
    }
    ordersSlider.value = state.minOrdersFilter;
    ordersSlider.dataset.dataMax = maxOrders;
  }

  updateFilterLabels();
}

function updateFilterLabels() {
  const isHa = state.colorMetric === 'ha';
  const isMean = state.colorMetric === 'mean';
  const isShare = state.colorMetric === 'share';
  const isFare = state.colorMetric === 'fare';
  const titleEl = document.getElementById('titleMetricFilter');
  const unitEl = document.getElementById('unitBreachFilter');
  const minScaleEl = document.getElementById('minScaleMetricFilter');
  const breachSlider = document.getElementById('sliderBreachFilter');
  const breachVal = document.getElementById('valBreachFilter');
  const breachNum = document.getElementById('numBreachFilter');

  if (titleEl) {
    if (isHa) titleEl.textContent = 'Min SLA Breach Filter';
    else if (isMean) titleEl.textContent = 'Min Mean Duration Filter';
    else if (isFare) titleEl.textContent = 'Min Mean Fare Filter';
    else titleEl.textContent = 'Min HA Share Filter';
  }
  if (unitEl) {
    unitEl.textContent = isMean ? 'min' : (isFare ? 'Rial' : '%');
  }
  if (minScaleEl) {
    minScaleEl.textContent = isMean ? '0 min' : (isFare ? '0' : (isShare ? '0.0%' : '0%'));
  }

  if (breachSlider) {
    const maxVal = breachSlider.dataset.dataMax || breachSlider.max;
    if (breachVal) {
      if (isHa) breachVal.textContent = `max: ${maxVal}%`;
      else if (isMean) breachVal.textContent = `max: ${maxVal} min`;
      else if (isFare) breachVal.textContent = `max: ${Number(maxVal).toLocaleString()}`;
      else breachVal.textContent = `max: ${maxVal}%`;
    }
    if (breachNum) {
      let curVal = 0;
      if (isHa) curVal = state.minBreachFilter;
      else if (isMean) curVal = state.minMeanFilter || 0;
      else if (isFare) curVal = state.minFareFilter || 0;
      else curVal = state.minShareFilter || 0;

      breachNum.value = curVal;
      breachNum.max = maxVal;
      breachNum.step = isFare ? '1000' : (isShare ? '0.1' : (isMean ? '0.5' : (isHa ? '0.1' : '1')));
      breachNum.title = isHa
        ? 'Type minimum SLA breach percentage (0 to 5%)'
        : (isMean ? 'Type minimum mean accept duration in minutes' : (isFare ? 'Type minimum average biker fare in Rial' : 'Type minimum citywide HA share percentage'));
    }
  }

  const ordersSlider = document.getElementById('sliderOrdersFilter');
  const ordersVal = document.getElementById('valOrdersFilter');
  const ordersNum = document.getElementById('numOrdersFilter');
  if (ordersSlider) {
    const maxVal = ordersSlider.dataset.dataMax || ordersSlider.max;
    if (ordersVal) ordersVal.textContent = `max: ${Number(maxVal).toLocaleString()} ord`;
    if (ordersNum) {
      ordersNum.value = state.minOrdersFilter;
      ordersNum.max = maxVal;
    }
  }

  // Update cell numbers button labels, badge, and checkbox text
  const btnLabelOrdersHa = document.getElementById('btnLabelOrdersHa');
  const btnLabelHaOnly = document.getElementById('btnLabelHaOnly');
  const btnLabelOrdersOnly = document.getElementById('btnLabelOrdersOnly');
  const labelCheckboxText = document.getElementById('labelCheckboxText');

  if (btnLabelOrdersHa) {
    if (isHa) btnLabelOrdersHa.textContent = 'HA% + Orders';
    else if (isMean) btnLabelOrdersHa.textContent = 'Mean + Orders';
    else if (isFare) btnLabelOrdersHa.textContent = 'Fare + Inc';
    else btnLabelOrdersHa.textContent = 'Share + HA';
  }
  if (btnLabelHaOnly) {
    if (isHa) btnLabelHaOnly.textContent = 'HA% Only';
    else if (isMean) btnLabelHaOnly.textContent = 'Mean Only';
    else if (isFare) btnLabelHaOnly.textContent = 'Fare Only';
    else btnLabelHaOnly.textContent = 'Share Only';
  }
  if (btnLabelOrdersOnly) {
    if (isShare) btnLabelOrdersOnly.textContent = 'HA Only';
    else btnLabelOrdersOnly.textContent = 'Orders Only';
  }
  if (labelCheckboxText) {
    if (isHa) labelCheckboxText.textContent = 'Cell Numbers (HA% & Orders)';
    else if (isMean) labelCheckboxText.textContent = 'Cell Numbers (Mean & Orders)';
    else if (isFare) labelCheckboxText.textContent = 'Cell Numbers (Biker Fare)';
    else labelCheckboxText.textContent = 'Cell Numbers (HA Share)';
  }

  // Update indicator dot on filters tab
  const tabFilterDot = document.getElementById('tabFilterDot');
  let activeMetricVal = 0;
  if (isHa) activeMetricVal = state.minBreachFilter;
  else if (isMean) activeMetricVal = state.minMeanFilter || 0;
  else if (isFare) activeMetricVal = state.minFareFilter || 0;
  else activeMetricVal = state.minShareFilter || 0;

  const isFiltered = (activeMetricVal > 0) || (state.minOrdersFilter > 0);
  if (tabFilterDot) {
    tabFilterDot.style.display = isFiltered ? 'inline-block' : 'none';
  }
}

// Update Top Floating Citywide HA30 Overview & KPI Cards
function updateKpis(kpis, city, dataSource) {
  document.getElementById('headerCityLabel').textContent = `${city.toUpperCase()}`;
  document.getElementById('headerThresholdLabel').textContent = state.colorMetric === 'ha'
    ? `HA${kpis.threshold}%`
    : (state.colorMetric === 'mean' ? 'MEAN DURATION' : (state.colorMetric === 'fare' ? 'BIKER FARE' : 'HA SHARE'));
  document.getElementById('kpiThresholdVal').textContent = kpis.threshold;

  // Citywide HA30 Overview Card
  const haEl = document.getElementById('kpiHaPct');
  haEl.textContent = `${kpis.overall_ha_pct.toFixed(1)}%`;
  haEl.className = 'kpi-val ' + (kpis.overall_ha_pct > 25 ? 'highlight-breach' : 'highlight-success');

  const badgeEl = document.getElementById('citySlaBadge');
  if (badgeEl) {
    if (kpis.overall_ha_pct > 30) {
      badgeEl.textContent = 'CRITICAL BREACH';
      badgeEl.className = 'badge badge-critical';
      badgeEl.style.display = 'inline-block';
    } else if (kpis.overall_ha_pct > 20) {
      badgeEl.textContent = 'ELEVATED RISK';
      badgeEl.className = 'badge badge-warning';
      badgeEl.style.display = 'inline-block';
    } else {
      badgeEl.style.display = 'none';
    }
  }

  document.getElementById('kpiSlowRatio').textContent = `${(kpis.ha30_count || kpis.total_slow || 0).toLocaleString()} of ${kpis.total_orders.toLocaleString()}`;
  document.getElementById('cityTotalOrdersLabel').textContent = `${kpis.total_orders.toLocaleString()} Delivered`;

  const haOrdersCountEl = document.getElementById('kpiHaOrdersCount');
  if (haOrdersCountEl) {
    haOrdersCountEl.textContent = (kpis.ha30_count || kpis.total_slow || 0).toLocaleString();
  }
  const kpiCardThreshold = document.getElementById('kpiCardThreshold');
  if (kpiCardThreshold) {
    kpiCardThreshold.textContent = state.threshold;
  }

  // Total Delivered Orders card
  const totalOrdersVal = document.getElementById('kpiTotalOrdersVal');
  if (totalOrdersVal) {
    totalOrdersVal.textContent = kpis.total_orders.toLocaleString();
  }

  // Duration metrics (minutes)
  document.getElementById('kpiMeanDuration').textContent = `${kpis.overall_mean_duration.toFixed(1)} min`;
  document.getElementById('kpiP90Duration').textContent = `P90: ${kpis.p90_duration || 0} min`;
  document.getElementById('kpiP50Duration').textContent = `Med: ${kpis.p50_duration || 0} min`;

  // Citywide Fare & Incentive metrics
  const meanFareEl = document.getElementById('kpiMeanFare');
  if (meanFareEl) {
    const rawFare = kpis.avg_biker_fare !== undefined ? kpis.avg_biker_fare : 0;
    meanFareEl.textContent = formatFareFull(rawFare);
  }
  const meanIncEl = document.getElementById('kpiMeanIncentive');
  if (meanIncEl) {
    const rawInc = kpis.avg_incentive !== undefined ? kpis.avg_incentive : 0;
    meanIncEl.textContent = `+${formatFareFull(rawInc)} inc`;
  }
  const fareSurgeEl = document.getElementById('kpiFareSurge');
  if (fareSurgeEl) {
    const rawSurge = (kpis && (kpis.avg_surge !== undefined ? kpis.avg_surge : kpis.avg_surge_amount)) || 0;
    fareSurgeEl.textContent = `(Surge: ${formatFareFull(rawSurge)})`;
  }
}

// Synchronize .active CSS class on all day pills in DOM without destroying container HTML
function syncDayPillsActiveClasses() {
  const container = document.getElementById('daysPillsContainer');
  if (!container) return;
  const selectedSet = new Set(state.selectedDates || state.allDates);
  container.querySelectorAll('.day-pill').forEach(pill => {
    const d = pill.dataset.date;
    pill.classList.toggle('active', selectedSet.has(d));
  });
}

let dayToggleTimer = null;

// Render Interactive Day Selector Strip with 1-float precision HA30 for each date
function renderDaysSelector(dailyStats, allDates, selectedDates) {
  const container = document.getElementById('daysPillsContainer');
  if (!container) return;

  if (!dailyStats || dailyStats.length === 0) {
    container.innerHTML = '<span style="font-size:11px;color:#64748b;padding:4px">No day breakdown for active data</span>';
    return;
  }

  const selectedSet = new Set(selectedDates);

  // Fast-path: if pills for identical dates already exist in DOM, just update active states in 0.05ms!
  const existingPills = container.querySelectorAll('.day-pill');
  if (existingPills.length === dailyStats.length) {
    let same = true;
    for (let i = 0; i < existingPills.length; i++) {
      if (existingPills[i].dataset.date !== dailyStats[i].date) {
        same = false;
        break;
      }
    }
    if (same) {
      existingPills.forEach(pill => {
        pill.classList.toggle('active', selectedSet.has(pill.dataset.date));
      });
      return;
    }
  }

  container.innerHTML = dailyStats.map(d => {
    const isSelected = selectedSet.has(d.date);
    const breachColor = d.pct > 35 ? '#ef4444' : d.pct > 20 ? '#f59e0b' : '#10b981';
    const haPrecise = `${d.pct.toFixed(1)}%`;
    const farePart = d.avg_fare ? `<span class="day-pill-sep">&bull;</span><span style="color:#2563eb;font-weight:600">${formatFare(d.avg_fare)}</span>` : '';
    const incPart = (d.avg_incentive && d.avg_incentive > 0) ? `<span style="color:#059669;font-size:9.5px;font-weight:600;margin-left:2px">+${formatFare(d.avg_incentive)}</span>` : '';
    return `
      <div class="day-pill ${isSelected ? 'active' : ''}" data-date="${d.date}" title="${d.label}: ${d.orders} orders, HA${state.threshold}: ${haPrecise}, Mean Fare: ${formatFareFull(d.avg_fare)} Rial, Incentive: +${formatFareFull(d.avg_incentive)} Rial">
        <div class="day-pill-date">${d.label}</div>
        <div class="day-pill-meta">
          <span class="day-pill-ha" style="color:${breachColor}">HA${state.threshold}: <b>${haPrecise}</b></span>
          <span class="day-pill-sep">&bull;</span>
          <span>${d.orders.toLocaleString()} ord</span>
          ${farePart}
          ${incPart}
        </div>
      </div>
    `;
  }).join('');

  // Attach toggle listeners
  container.querySelectorAll('.day-pill').forEach(pill => {
    pill.addEventListener('click', (e) => {
      const dateStr = e.currentTarget.dataset.date;
      toggleDaySelection(dateStr);
    });
  });
}

async function toggleDaySelection(dateStr) {
  if (state.isUpdatingDays) return;

  const set = new Set(state.selectedDates || state.allDates);
  if (set.has(dateStr)) {
    if (set.size <= 1) {
      alert("At least one day must remain selected.");
      return;
    }
    set.delete(dateStr);
  } else {
    set.add(dateStr);
  }
  state.selectedDates = Array.from(set).sort();

  // Instantly reflect active state on DOM pill for zero-latency user feedback
  syncDayPillsActiveClasses();

  // Show circle spinner & lock days bar so user cannot click another day while updating
  setDaysUpdating(true, 'Updating selected days...');

  // Yield to browser to guarantee rendering the circle spinner
  await new Promise(r => setTimeout(r, 80));

  try {
    await loadCityData(state.city, false, false, false);
  } finally {
    setTimeout(() => {
      setDaysUpdating(false);
    }, 120);
  }
}

async function selectAllDays() {
  if (state.isUpdatingDays) return;
  state.selectedDates = [...state.allDates];
  syncDayPillsActiveClasses();
  setDaysUpdating(true, 'Applying all days...');
  await new Promise(r => setTimeout(r, 80));
  try {
    await loadCityData(state.city, false, false, false);
  } finally {
    setTimeout(() => {
      setDaysUpdating(false);
    }, 120);
  }
}

async function selectWeekdays() {
  if (state.isUpdatingDays) return;
  const weekdays = state.dailyStats
    .filter(d => ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(d.day_name))
    .map(d => d.date);
  if (weekdays.length > 0) {
    state.selectedDates = weekdays;
    syncDayPillsActiveClasses();
    setDaysUpdating(true, 'Applying weekdays...');
    await new Promise(r => setTimeout(r, 80));
    try {
      await loadCityData(state.city, false, false, false);
    } finally {
      setTimeout(() => {
        setDaysUpdating(false);
      }, 120);
    }
  }
}

async function selectWeekends() {
  if (state.isUpdatingDays) return;
  const weekends = state.dailyStats
    .filter(d => ['Sat', 'Sun'].includes(d.day_name))
    .map(d => d.date);
  if (weekends.length > 0) {
    state.selectedDates = weekends;
    syncDayPillsActiveClasses();
    setDaysUpdating(true, 'Applying weekends...');
    await new Promise(r => setTimeout(r, 80));
    try {
      await loadCityData(state.city, false, false, false);
    } finally {
      setTimeout(() => {
        setDaysUpdating(false);
      }, 120);
    }
  }
}

// =========================================================================
// Power BI Style Bottom Slicer Panel (Tehran Shifts & Analysis Days)
// =========================================================================
const SHIFT_KEYS = ['shift_1', 'shift_2', 'shift_3', 'shift_4', 'shift_5', 'shift_6', 'shift_7'];

const PRICING_SHIFTS_CLIENT = {
  shift_1: { duration: 9 },
  shift_2: { duration: 3 },
  shift_3: { duration: 3 },
  shift_4: { duration: 2 },
  shift_5: { duration: 2 },
  shift_6: { duration: 3 },
  shift_7: { duration: 2 },
};

let shiftSlicerState = {
  selectedShifts: new Set(SHIFT_KEYS), // Default all shifts selected
  lastClickedShiftIndex: 0,
};

let daySlicerState = {
  selectedDays: new Set(), // Default no pre-selected days
  lastClickedDayIndex: 0,
};

let slicerUpdateDebounceTimer = null;

function formatShiftSummary() {
  const count = shiftSlicerState.selectedShifts.size;
  if (count === 7 || count === 0) {
    return 'All Shifts (24h)';
  }
  if (count === 1) {
    const sId = Array.from(shiftSlicerState.selectedShifts)[0];
    const meta = SHIFT_METADATA[sId];
    return meta ? `${meta.badge}` : sId;
  }
  // Multiple selected
  let totalHours = 0;
  const numList = [];
  SHIFT_KEYS.forEach(k => {
    if (shiftSlicerState.selectedShifts.has(k)) {
      numList.push(k.replace('shift_', ''));
      const meta = PRICING_SHIFTS_CLIENT[k];
      if (meta) totalHours += meta.duration;
    }
  });
  return `${count} Shifts: S${numList.join(',S')} (${totalHours}h)`;
}

function renderShiftSlicerUI() {
  const container = document.getElementById('slicerShiftsRow');
  if (!container) return;

  const count = shiftSlicerState.selectedShifts.size;
  const allSelected = count === 7 || count === 0;

  container.querySelectorAll('.slicer-card.shift-box').forEach(card => {
    const sId = card.dataset.shift;
    const isAct = allSelected || shiftSlicerState.selectedShifts.has(sId);
    card.classList.toggle('active', isAct);
    const ind = card.querySelector('.slicer-check-icon');
    if (ind) ind.textContent = isAct ? '✓' : '';
  });

  const sumPill = document.getElementById('slicerSummaryShifts');
  if (sumPill) {
    sumPill.textContent = formatShiftSummary();
  }

  // Sync with top bar badge
  const topBadge = document.getElementById('shiftHoursBadge');
  if (topBadge) {
    topBadge.textContent = formatShiftSummary();
  }
  const topLabel = document.getElementById('shiftTriggerLabel');
  if (topLabel) {
    topLabel.textContent = formatShiftSummary();
  }
}

function onShiftCardClick(e, shiftId, index) {
  e.preventDefault();

  if (e.shiftKey) {
    // Power BI Shift+Click: Multi-select range from last clicked to current
    const start = Math.min(shiftSlicerState.lastClickedShiftIndex, index);
    const end = Math.max(shiftSlicerState.lastClickedShiftIndex, index);
    for (let i = start; i <= end; i++) {
      shiftSlicerState.selectedShifts.add(SHIFT_KEYS[i]);
    }
  } else if (e.ctrlKey || e.metaKey) {
    // Power BI Ctrl/Cmd+Click: Toggle individual shift
    if (shiftSlicerState.selectedShifts.has(shiftId)) {
      if (shiftSlicerState.selectedShifts.size > 1) {
        shiftSlicerState.selectedShifts.delete(shiftId);
      }
    } else {
      shiftSlicerState.selectedShifts.add(shiftId);
    }
  } else {
    // Power BI Regular Click: Single-select ONLY this shift!
    shiftSlicerState.selectedShifts.clear();
    shiftSlicerState.selectedShifts.add(shiftId);
  }

  shiftSlicerState.lastClickedShiftIndex = index;
  renderShiftSlicerUI();
  triggerFastSlicerUpdate();
}

function renderDaySlicerCards() {
  const container = document.getElementById('slicerDaysRow');
  if (!container) return;

  const dailyStats = state.dailyStats || [];
  if (dailyStats.length === 0) {
    container.innerHTML = '<span style="font-size:11px;color:#94a3b8;padding:8px">No day breakdown available</span>';
    return;
  }

  container.innerHTML = dailyStats.map((d, index) => {
    const isSelected = daySlicerState.selectedDays.has(d.date);
    const dObj = new Date(d.date + 'T12:00:00');
    const dow = dObj.toLocaleDateString('en-US', { weekday: 'short' });
    const formatted = dObj.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const breachColor = d.pct > 35 ? '#ef4444' : d.pct > 20 ? '#f59e0b' : '#10b981';

    return `
      <div class="slicer-day-card ${isSelected ? 'active' : ''}" data-date="${d.date}" data-index="${index}" title="${d.label}: ${d.orders} orders, HA${state.threshold}: ${d.pct.toFixed(1)}%">
        <div class="slicer-day-date">
          <span>${formatted}</span>
          <span class="slicer-day-dow">${dow}</span>
        </div>
        <div class="slicer-day-orders">${(d.orders || 0).toLocaleString()} ord</div>
        <div class="slicer-day-ha" style="color:${breachColor}">HA${state.threshold}: <b>${d.pct.toFixed(1)}%</b></div>
        <div class="slicer-card-indicator">
          <span class="slicer-check-icon">${isSelected ? '✓' : ''}</span>
        </div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('.slicer-day-card').forEach(card => {
    card.addEventListener('click', (e) => {
      const dateStr = card.dataset.date;
      const idx = parseInt(card.dataset.index, 10);
      onDayCardClick(e, dateStr, idx);
    });
  });

  updateSlicerSummaryPills();
}

function syncDaySlicerActiveClasses() {
  const container = document.getElementById('slicerDaysRow');
  if (!container) return;

  container.querySelectorAll('.slicer-day-card').forEach(card => {
    const d = card.dataset.date;
    const isAct = daySlicerState.selectedDays.has(d);
    card.classList.toggle('active', isAct);
    const ind = card.querySelector('.slicer-check-icon');
    if (ind) ind.textContent = isAct ? '✓' : '';
  });

  updateSlicerSummaryPills();
}

function onDayCardClick(e, dateStr, index) {
  e.preventDefault();
  const allDates = state.allDates || [];

  if (e.shiftKey) {
    // Power BI Shift+Click: Multi-select range from last clicked to current
    const start = Math.min(daySlicerState.lastClickedDayIndex, index);
    const end = Math.max(daySlicerState.lastClickedDayIndex, index);
    for (let i = start; i <= end; i++) {
      if (allDates[i]) {
        daySlicerState.selectedDays.add(allDates[i]);
      }
    }
  } else if (e.ctrlKey || e.metaKey) {
    // Power BI Ctrl/Cmd+Click: Toggle individual day
    if (daySlicerState.selectedDays.has(dateStr)) {
      daySlicerState.selectedDays.delete(dateStr);
    } else {
      daySlicerState.selectedDays.add(dateStr);
    }
  } else {
    // Power BI Regular Click: Single-select ONLY this day!
    daySlicerState.selectedDays.clear();
    daySlicerState.selectedDays.add(dateStr);
  }

  daySlicerState.lastClickedDayIndex = index;
  syncDaySlicerActiveClasses();
  syncDayPillsActiveClasses();
  triggerFastSlicerUpdate();
}

function updateSlicerSummaryPills() {
  const dayPill = document.getElementById('slicerSummaryDays');
  if (!dayPill) return;

  const count = daySlicerState.selectedDays.size;
  const total = (state.allDates || []).length;

  if (count === 0) {
    dayPill.textContent = 'Select Days (0)';
    dayPill.classList.remove('has-selection');
  } else if (count === total && total > 0) {
    dayPill.textContent = `All ${total} Days`;
    dayPill.classList.add('has-selection');
  } else {
    dayPill.textContent = `${count} Day${count > 1 ? 's' : ''} Selected`;
    dayPill.classList.add('has-selection');
  }

  const sub = document.getElementById('slicerDaysSubTitle');
  if (sub) {
    if (count === 0) {
      sub.textContent = 'Click to select single day • Shift+Click for range • No default';
    } else {
      sub.textContent = `${count} of ${total} days selected • Shift+Click for range`;
    }
  }
}

function triggerFastSlicerUpdate() {
  clearTimeout(slicerUpdateDebounceTimer);

  // Compute shift canonical parameter
  const shiftList = Array.from(shiftSlicerState.selectedShifts);
  const shiftParam = (shiftList.length === 7 || shiftList.length === 0) ? 'all' : shiftList.sort().join(',');
  state.shift = shiftParam;
  state.stagedShift = shiftParam;

  // Compute days parameter
  const dayList = Array.from(daySlicerState.selectedDays).sort();
  state.selectedDates = dayList;

  // Fast client-cache lookup for 0ms instant display
  const cacheKey = buildClientCacheKey(
    state.city,
    state.threshold,
    state.minOrders,
    state.customerId,
    state.startDate,
    state.endDate,
    state.selectedDates,
    state.shift
  );

  const cacheBadge = document.getElementById('slicerCacheBadge');

  if (clientDataCache.has(cacheKey)) {
    const t0 = performance.now();
    const cachedData = clientDataCache.get(cacheKey);
    applyCityData(cachedData, false);
    const dur = Math.round(performance.now() - t0);
    if (cacheBadge) {
      cacheBadge.textContent = `⚡ Cached (${dur}ms)`;
      cacheBadge.style.color = '#34d399';
    }
    return;
  }

  // Debounce network load by 35ms to allow smooth rapid Shift+clicking
  slicerUpdateDebounceTimer = setTimeout(async () => {
    const t0 = performance.now();
    if (cacheBadge) {
      cacheBadge.textContent = '⚡ Slicing...';
      cacheBadge.style.color = '#f59e0b';
    }

    try {
      await loadCityData(state.city, false, false, true);
      const dur = Math.round(performance.now() - t0);
      if (cacheBadge) {
        cacheBadge.textContent = `⚡ RAM (${dur}ms)`;
        cacheBadge.style.color = '#34d399';
      }
    } catch (err) {
      if (cacheBadge) {
        cacheBadge.textContent = 'Error';
        cacheBadge.style.color = '#ef4444';
      }
    }
  }, 35);
}

function syncSlicerFromData(data) {
  // Sync shifts
  if (data.shift && data.shift.id) {
    if (data.shift.id === 'all') {
      shiftSlicerState.selectedShifts = new Set(SHIFT_KEYS);
    } else {
      const parts = data.shift.id.split(',').map(s => s.trim().toLowerCase());
      shiftSlicerState.selectedShifts = new Set(parts);
    }
  }
  renderShiftSlicerUI();

  // Sync days cards
  if (state.selectedDates && state.selectedDates.length > 0) {
    daySlicerState.selectedDays = new Set(state.selectedDates);
  } else if (data.selected_dates && data.selected_dates.length > 0) {
    daySlicerState.selectedDays = new Set(data.selected_dates);
  } else if (data.all_dates && data.all_dates.length > 0) {
    daySlicerState.selectedDays = new Set(data.all_dates);
  }

  const container = document.getElementById('slicerDaysRow');
  const existingCards = container ? container.querySelectorAll('.slicer-day-card') : [];
  const dailyStats = state.dailyStats || [];
  if (existingCards.length > 0 && existingCards.length === dailyStats.length) {
    syncDaySlicerActiveClasses();
  } else {
    renderDaySlicerCards();
  }
  updateSlicerSummaryPills();
}

function setupBottomSlicerDrawer() {
  const drawer = document.getElementById('bottomSlicerDrawer');
  const handle = document.getElementById('slicerDrawerHandle');
  if (!drawer || !handle) return;

  handle.addEventListener('click', (e) => {
    if (e.target.closest('button') || e.target.closest('a')) return;
    drawer.classList.toggle('open');
    const isOpen = drawer.classList.contains('open');
    const toggleLabel = document.getElementById('slicerToggleText');
    if (toggleLabel) {
      toggleLabel.textContent = isOpen ? 'Tap to Collapse' : 'Tap to Expand';
    }
  });

  // Explicit Collapse / Close button inside handle
  const btnCollapse = document.getElementById('btnCollapseSlicer');
  if (btnCollapse) {
    btnCollapse.addEventListener('click', (e) => {
      e.stopPropagation();
      drawer.classList.remove('open');
      const toggleLabel = document.getElementById('slicerToggleText');
      if (toggleLabel) toggleLabel.textContent = 'Tap to Expand';
    });
  }

  // Shift action buttons
  document.getElementById('btnShiftSelectAll')?.addEventListener('click', (e) => {
    e.stopPropagation();
    shiftSlicerState.selectedShifts = new Set(SHIFT_KEYS);
    renderShiftSlicerUI();
    triggerFastSlicerUpdate();
  });

  document.getElementById('btnShiftPresetPeaks')?.addEventListener('click', (e) => {
    e.stopPropagation();
    shiftSlicerState.selectedShifts = new Set(['shift_3', 'shift_6']);
    renderShiftSlicerUI();
    triggerFastSlicerUpdate();
  });

  document.getElementById('btnShiftPresetDaytime')?.addEventListener('click', (e) => {
    e.stopPropagation();
    shiftSlicerState.selectedShifts = new Set(['shift_2', 'shift_3', 'shift_4', 'shift_5']);
    renderShiftSlicerUI();
    triggerFastSlicerUpdate();
  });

  document.getElementById('btnShiftPresetNight')?.addEventListener('click', (e) => {
    e.stopPropagation();
    shiftSlicerState.selectedShifts = new Set(['shift_1', 'shift_7']);
    renderShiftSlicerUI();
    triggerFastSlicerUpdate();
  });

  // Shift cards click
  const shiftCards = document.querySelectorAll('#slicerShiftsRow .slicer-card.shift-box');
  shiftCards.forEach((card, idx) => {
    card.addEventListener('click', (e) => {
      const sId = card.dataset.shift;
      onShiftCardClick(e, sId, idx);
    });
  });

  // Day action buttons
  document.getElementById('btnDaySelectAll')?.addEventListener('click', (e) => {
    e.stopPropagation();
    daySlicerState.selectedDays = new Set(state.allDates || []);
    syncDaySlicerActiveClasses();
    syncDayPillsActiveClasses();
    triggerFastSlicerUpdate();
  });

  document.getElementById('btnDayPresetWeekdays')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const allDates = state.allDates || [];
    const weekdays = allDates.filter(d => {
      const dow = new Date(d + 'T12:00:00').getDay();
      return dow >= 1 && dow <= 5;
    });
    daySlicerState.selectedDays = new Set(weekdays);
    syncDaySlicerActiveClasses();
    syncDayPillsActiveClasses();
    triggerFastSlicerUpdate();
  });

  document.getElementById('btnDayPresetWeekends')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const allDates = state.allDates || [];
    const weekends = allDates.filter(d => {
      const dow = new Date(d + 'T12:00:00').getDay();
      return dow === 0 || dow === 6;
    });
    daySlicerState.selectedDays = new Set(weekends);
    syncDaySlicerActiveClasses();
    syncDayPillsActiveClasses();
    triggerFastSlicerUpdate();
  });

  // Enable smooth horizontal scrolling with mouse wheel on both slicer rows
  const shiftsRow = document.getElementById('slicerShiftsRow');
  const daysRow = document.getElementById('slicerDaysRow');
  [shiftsRow, daysRow].forEach(row => {
    if (!row) return;
    row.addEventListener('wheel', (e) => {
      if (e.deltaY !== 0 && !e.shiftKey) {
        row.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    }, { passive: false });
  });
}

// Helpers for Citywide HA Share Calculation & Color Interpolation
function getCityTotalSlow() {
  if (!state.data || !state.data.kpis) return 1;
  return state.data.kpis.ha30_count || state.data.kpis.total_slow || 1;
}

function getHexSharePct(h) {
  if (h.share_pct !== undefined && h.share_pct !== null) return h.share_pct;
  const total = getCityTotalSlow();
  return total > 0 ? (h.slow / total * 100) : 0;
}

function interpolateHaColor(t) {
  t = Math.min(Math.max(t, 0.0), 1.0);
  const GREEN = [16, 185, 129];
  const YELLOW = [250, 204, 21];
  const RED = [239, 68, 68];
  let a, b, f;
  if (t < 0.5) {
    a = GREEN; b = YELLOW; f = t / 0.5;
  } else {
    a = YELLOW; b = RED; f = (t - 0.5) / 0.5;
  }
  const rgb = a.map((val, i) => Math.round(val + (b[i] - val) * f));
  return `#${rgb.map(c => c.toString(16).padStart(2, '0')).join('')}`;
}

function getHexFillColor(h) {
  if (state.colorMetric === 'ha') return h.color_ha;
  if (state.colorMetric === 'mean') return h.color_mean;
  if (state.colorMetric === 'fare') return h.color_fare || h.color_ha;
  if (h.color_share) return h.color_share;
  const layerData = state.data?.layers?.[state.currentLayer]?.res?.[state.currentRes];
  const smax = layerData?.scale?.smax || 5.0;
  const share = getHexSharePct(h);
  return h.reliable ? interpolateHaColor(share / smax) : '#94a3b8';
}

// Render Hexagon Polygons on Map
function renderMapHexagons() {
  if (!state.data) return;

  hexLayerGroup.clearLayers();
  labelLayerGroup.clearLayers();
  state.polygons = [];

  const layerData = state.data.layers[state.currentLayer].res[state.currentRes];
  if (!layerData || !layerData.hexes) return;

  layerData.hexes.forEach(h => {
    let passesMetric = true;
    if (state.colorMetric === 'ha') {
      passesMetric = h.pct >= state.minBreachFilter;
    } else if (state.colorMetric === 'mean') {
      passesMetric = h.mean >= (state.minMeanFilter || 0);
    } else if (state.colorMetric === 'fare') {
      passesMetric = (h.avg_fare || 0) >= (state.minFareFilter || 0);
    } else {
      passesMetric = getHexSharePct(h) >= (state.minShareFilter || 0);
    }
    const isVisible = passesMetric && (h.orders >= state.minOrdersFilter);
    const isSelected = state.selectedHexes.has(h.hex);
    const fillColor = getHexFillColor(h);

    const polygon = L.polygon(h.ring, {
      stroke: true,
      color: '#ffffff',
      weight: isVisible ? 1.2 : 0,
      fillColor: fillColor,
      fillOpacity: isVisible ? state.opacity : 0,
      opacity: isVisible ? 1 : 0,
      className: `h3-hex ${h.status}`,
      interactive: isVisible
    });

    polygon.bindTooltip(createTooltipContent(h), {
      sticky: true,
      className: 'hex-tooltip'
    });

    polygon.on('mouseover', () => {
      polygon.setStyle({
        weight: 2.8,
        color: '#0f172a'
      });
      polygon.bringToFront();
    });

    polygon.on('mouseout', () => {
      const singleSel = state.singleSelectedHex && state.singleSelectedHex.hex === h.hex;
      polygon.setStyle({
        stroke: true,
        weight: singleSel ? 3.0 : 1.2,
        color: singleSel ? '#2563eb' : '#ffffff',
        opacity: 1,
      });
    });

    polygon.on('dblclick', (e) => {
      if (e.originalEvent) {
        L.DomEvent.stopPropagation(e.originalEvent);
        L.DomEvent.preventDefault(e.originalEvent);
      }
    });

    polygon.on('click', (e) => {
      if (e.originalEvent) {
        L.DomEvent.stopPropagation(e.originalEvent);
      }
      const isShift = (e.originalEvent && e.originalEvent.shiftKey) || state.multiSelectMode;
      if (isShift) {
        toggleMultiSelectHex(h, polygon);
      } else {
        clearHexSelection();
        selectSingleHexagon(h, polygon);
      }
    });

    if (isSelected) {
      state.selectedHexes.set(h.hex, { h, polygon });
    }

    if (state.singleSelectedHex && state.singleSelectedHex.h && state.singleSelectedHex.h.hex === h.hex) {
      state.singleSelectedHex = { h, polygon };
      polygon.setStyle({ weight: 3.0, color: '#2563eb' });
      polygon.bringToFront();
    }

    hexLayerGroup.addLayer(polygon);
    state.polygons.push({ h, polygon });
  });

  renderLabels();
  if (state.selectedHexes.size > 0) {
    renderMergedSelection();
  } else if (state.singleSelectedHex && state.singleSelectedHex.polygon) {
    selectSingleHexagon(state.singleSelectedHex.h, state.singleSelectedHex.polygon);
  }
  renderSelectionBorders();
  updateHexExportBadge();
  updateLegend();
}

function createTooltipContent(h) {
  const isMean = state.colorMetric === 'mean';
  const isShare = state.colorMetric === 'share';
  const isFare = state.colorMetric === 'fare';
  let topMetricHtml;

  if (isFare) {
    topMetricHtml = `
      <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:3px">
        <span style="font-size:13.5px;color:#0f172a"><b>Mean Fare: ${formatFareFull(h.avg_fare)} Rial</b></span>
        <span style="font-size:12px;font-weight:600;color:#2563eb">${h.orders.toLocaleString()} orders</span>
      </div>
      <div style="display:flex;justify-content:space-between;margin:2px 0">
        <span style="color:#64748b">Mean Incentive:</span>
        <span style="color:#059669;font-weight:700">+${formatFareFull(h.avg_incentive || 0)} Rial</span>
      </div>
      <div style="display:flex;justify-content:space-between;margin:2px 0">
        <span style="color:#64748b">Mean Surge:</span>
        <span style="color:#d97706;font-weight:700">+${formatFareFull(h.avg_surge || 0)} Rial</span>
      </div>
      <div style="display:flex;justify-content:space-between;margin:2px 0">
        <span style="color:#64748b">Mean Duration:</span>
        <span style="color:#0f172a;font-weight:600">${h.mean.toFixed(1)} min</span>
      </div>
      <div style="display:flex;justify-content:space-between;margin:2px 0">
        <span style="color:#64748b">Cell HA${state.threshold}% Breach:</span>
        <span style="color:#0f172a;font-weight:600">${h.pct.toFixed(1)}%</span>
      </div>`;
  } else if (isShare) {
    const sharePct = getHexSharePct(h);
    topMetricHtml = `
      <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:3px">
        <span style="font-size:13.5px;color:#0f172a"><b>City HA Share: ${sharePct.toFixed(1)}%</b></span>
        <span style="font-size:12px;font-weight:600;color:#2563eb">${h.orders.toLocaleString()} orders</span>
      </div>
      <div style="display:flex;justify-content:space-between;margin:2px 0">
        <span style="color:#64748b">Cell HA${state.threshold}% Breach:</span>
        <span style="color:#0f172a;font-weight:600">${h.pct.toFixed(1)}%</span>
      </div>
      <div style="display:flex;justify-content:space-between;margin:2px 0">
        <span style="color:#64748b">Mean Duration:</span>
        <span style="color:#0f172a;font-weight:600">${h.mean.toFixed(1)} min</span>
      </div>
      <div style="display:flex;justify-content:space-between;margin:2px 0">
        <span style="color:#64748b">Cell Total Orders:</span>
        <span style="color:#0f172a;font-weight:600">${h.orders.toLocaleString()}</span>
      </div>`;
  } else if (isMean) {
    topMetricHtml = `
      <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:3px">
        <span style="font-size:13.5px;color:#0f172a"><b>Mean: ${h.mean.toFixed(1)} min</b></span>
        <span style="font-size:12px;font-weight:400;color:#475569">${h.orders.toLocaleString()} orders</span>
       </div>
       <div style="display:flex;justify-content:space-between;margin:2px 0">
        <span style="color:#64748b">HA${state.threshold}% Breach:</span>
        <span style="color:#dc2626;font-weight:700">${h.pct.toFixed(1)}% (${h.slow.toLocaleString()} ord)</span>
       </div>
       <div style="font-size:9.5px;color:#94a3b8;margin-bottom:4px">(create to accept average: ${h.mean.toFixed(1)} min)</div>`;
  } else {
    topMetricHtml = `
      <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:3px">
        <span style="font-size:13.5px;color:#0f172a"><b>HA${state.threshold}%: ${h.pct.toFixed(1)}%</b></span>
        <span style="font-size:12px;font-weight:400;color:#475569">${h.orders.toLocaleString()} orders</span>
       </div>
       <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:1px">
        <span style="color:#64748b">HA${state.threshold} Orders Count:</span>
        <b style="color:#dc2626">${h.slow.toLocaleString()}</b>
       </div>
       <div style="font-size:9.5px;color:#94a3b8;margin-bottom:4px">(create to accept time &ge; ${state.threshold} min)</div>
       <div style="display:flex;justify-content:space-between;margin:2px 0">
        <span style="color:#64748b">Mean Duration:</span>
        <span style="color:#0f172a;font-weight:600">${h.mean.toFixed(1)} min</span>
       </div>`;
  }

  return `
    <div style="font-family:Inter,sans-serif;font-size:12px;line-height:1.45;min-width:180px">
      ${topMetricHtml}
      <div style="margin-top:4px;font-size:9.5px;color:#94a3b8;border-top:1px solid #e2e8f0;padding-top:3px">Hex: ${h.hex}</div>
    </div>
  `;
}

// Single Hexagon Inspection
function selectSingleHexagon(h, polygon) {
  if (state.singleSelectedHex && state.singleSelectedHex.polygon) {
    state.singleSelectedHex.polygon.setStyle({ weight: 1.2, color: '#ffffff' });
  }

  state.singleSelectedHex = { h, polygon };
  polygon.setStyle({ weight: 3.2, color: '#2563eb' });
  polygon.bringToFront();

  const inspector = document.getElementById('inspectorPanel');
  document.getElementById('mergedSelectionPanel').classList.remove('active');

  const totalWithVal = h.with_value || h.orders;

  document.getElementById('inspHexId').textContent = h.hex;
  const inspBadge = document.getElementById('inspStatusBadge');
  if (inspBadge) {
    if (h.status === 'critical' || h.status === 'warning' || h.status === 'low_sample') {
      inspBadge.style.display = 'inline-block';
      inspBadge.className = `badge badge-${h.status}`;
      inspBadge.textContent = h.status.replace('_', ' ').toUpperCase();
    } else {
      inspBadge.style.display = 'none';
    }
  }
  document.getElementById('inspHaPct').textContent = `${h.pct.toFixed(1)}%`;
  document.getElementById('inspHaPct').style.color = '';
  document.getElementById('inspTotalOrders').textContent = h.orders;

  const slowEl = document.getElementById('inspSlowOrders');
  if (slowEl) slowEl.textContent = h.slow;
  const ratioEl = document.getElementById('inspHaRatio');
  if (ratioEl) ratioEl.textContent = `${h.slow} of ${totalWithVal} orders`;

  document.querySelectorAll('.inspThresholdText').forEach(el => {
    el.textContent = state.threshold;
  });

  document.getElementById('inspMeanDuration').textContent = `${h.mean.toFixed(1)} min`;
  document.getElementById('inspCoords').textContent = `${h.center[0]}, ${h.center[1]}`;

  const boxInspHa = document.getElementById('boxInspHa');
  const boxInspMean = document.getElementById('boxInspMean');
  const boxInspShare = document.getElementById('boxInspShare');
  const boxInspFare = document.getElementById('boxInspFare');
  if (boxInspHa && boxInspMean) {
    boxInspHa.classList.toggle('active-metric-box', state.colorMetric === 'ha');
    boxInspMean.classList.toggle('active-metric-box', state.colorMetric === 'mean');
  }
  if (boxInspShare) {
    boxInspShare.classList.toggle('active-metric-box', state.colorMetric === 'share');
  }
  if (boxInspFare) {
    boxInspFare.classList.toggle('active-metric-box', state.colorMetric === 'fare');
  }

  const inspFareEl = document.getElementById('inspFareVal');
  if (inspFareEl) inspFareEl.textContent = formatFareFull(h.avg_fare);
  const inspIncEl = document.getElementById('inspIncentiveVal');
  if (inspIncEl) inspIncEl.textContent = `+${formatFareFull(h.avg_incentive || 0)} inc`;
  const inspSurgeEl = document.getElementById('inspSurgeVal');
  if (inspSurgeEl) inspSurgeEl.textContent = `+${formatFareFull(h.avg_surge || 0)} surge`;

  const sharePct = getHexSharePct(h);
  const inspShareEl = document.getElementById('inspSharePct');
  if (inspShareEl) inspShareEl.textContent = `${sharePct.toFixed(1)}%`;

  inspector.classList.add('active');
}

function closeSingleInspector() {
  if (state.singleSelectedHex && state.singleSelectedHex.polygon) {
    state.singleSelectedHex.polygon.setStyle({ weight: 1.2, color: '#ffffff' });
  }
  state.singleSelectedHex = null;
  document.getElementById('inspectorPanel').classList.remove('active');
}

// Shift + Click Multi-Cell Selection & Merged Analytics
function toggleMultiSelectHex(h, polygon) {
  closeSingleInspector();

  if (state.selectedHexes.has(h.hex)) {
    state.selectedHexes.delete(h.hex);
  } else {
    state.selectedHexes.set(h.hex, { h, polygon });
  }
  polygon.setStyle({ stroke: true, weight: 1.2, color: '#ffffff', opacity: 1, fillOpacity: state.opacity });

  renderMergedSelection();
}

// Compute outer boundary rings for a collection of hexagons, dissolving/removing all inner edges
function computeOuterBoundaries(hexItems) {
  if (!hexItems || hexItems.length === 0) return [];
  if (hexItems.length === 1) {
    const h = hexItems[0].h || hexItems[0];
    return (h && h.ring && h.ring.length >= 3) ? [h.ring] : [];
  }

  const ptKey = (p) => Number(p[0]).toFixed(5) + ',' + Number(p[1]).toFixed(5);

  const directedEdges = [];
  const edgeCounts = new Map();

  hexItems.forEach(item => {
    const h = item.h || item;
    if (!h || !h.ring || h.ring.length < 3) return;
    const ring = h.ring;
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const p1 = ring[i];
      const p2 = ring[(i + 1) % n];
      const k1 = ptKey(p1);
      const k2 = ptKey(p2);
      if (k1 === k2) continue;

      directedEdges.push({ p1, p2, k1, k2 });
      const canon = (k1 < k2) ? (k1 + '_' + k2) : (k2 + '_' + k1);
      edgeCounts.set(canon, (edgeCounts.get(canon) || 0) + 1);
    }
  });

  // Outer edges appear only ONCE (inner edges between selected cells appear twice)
  const outerDirected = directedEdges.filter(e => {
    const canon = (e.k1 < e.k2) ? (e.k1 + '_' + e.k2) : (e.k2 + '_' + e.k1);
    return edgeCounts.get(canon) === 1;
  });

  if (outerDirected.length === 0) return [];

  const adj = new Map();
  outerDirected.forEach(e => {
    if (!adj.has(e.k1)) adj.set(e.k1, []);
    adj.get(e.k1).push({ pt: e.p2, key: e.k2 });
  });

  const rings = [];
  const visitedEdges = new Set();

  for (const startKey of Array.from(adj.keys())) {
    while (true) {
      const nextList = adj.get(startKey);
      if (!nextList || nextList.length === 0) break;

      const firstEdge = nextList.shift();
      const edgeId = startKey + '->' + firstEdge.key;
      if (visitedEdges.has(edgeId)) continue;
      visitedEdges.add(edgeId);

      const ring = [];
      const startPtStr = startKey.split(',');
      ring.push([parseFloat(startPtStr[0]), parseFloat(startPtStr[1])]);
      ring.push(firstEdge.pt);

      let currKey = firstEdge.key;
      let safetyCount = 0;
      while (safetyCount < 10000) {
        safetyCount++;
        if (currKey === startKey) break;
        const currNextList = adj.get(currKey);
        if (!currNextList || currNextList.length === 0) break;

        const nextEdge = currNextList.shift();
        const nextEdgeId = currKey + '->' + nextEdge.key;
        if (visitedEdges.has(nextEdgeId)) continue;
        visitedEdges.add(nextEdgeId);

        ring.push(nextEdge.pt);
        currKey = nextEdge.key;
      }

      if (ring.length >= 3) {
        rings.push(ring);
      }
    }
  }

  // Fallback: if loop reconstruction didn't yield rings, render individual outer line segments
  if (rings.length === 0 && outerDirected.length > 0) {
    return outerDirected.map(e => [e.p1, e.p2]);
  }

  return rings;
}

// Render crisp, bold black OUTER borders only (all inners removed) in dedicated selectionBorderPane
function renderSelectionBorders() {
  if (!selectionBorderLayerGroup || !map) return;
  selectionBorderLayerGroup.clearLayers();

  if (!state.selectedHexes || state.selectedHexes.size === 0) return;

  const hexItems = [];
  state.selectedHexes.forEach(item => {
    const h = item.h;
    if (!h || !h.ring || !Array.isArray(h.ring) || h.ring.length === 0) return;
    if (item.polygon && item.polygon.options && item.polygon.options.opacity === 0) return;
    hexItems.push(item);
  });

  if (hexItems.length === 0) return;

  const outerRings = computeOuterBoundaries(hexItems);

  outerRings.forEach(ring => {
    if (!ring || ring.length < 2) return;
    const borderPoly = (ring.length >= 3) ? L.polygon(ring, {
      pane: 'selectionBorderPane',
      renderer: selectionSvgRenderer,
      color: '#000000',
      weight: 3.5,
      opacity: 1,
      fill: false,
      fillOpacity: 0,
      interactive: false,
      lineCap: 'round',
      lineJoin: 'round',
      className: 'selected-hex-top-border',
    }) : L.polyline(ring, {
      pane: 'selectionBorderPane',
      renderer: selectionSvgRenderer,
      color: '#000000',
      weight: 3.5,
      opacity: 1,
      interactive: false,
      lineCap: 'round',
      lineJoin: 'round',
      className: 'selected-hex-top-border',
    });

    selectionBorderLayerGroup.addLayer(borderPoly);
  });
}

function renderMergedSelection() {
  const panel = document.getElementById('mergedSelectionPanel');
  const ctrlKml = document.getElementById('multiSelectControlsKml');
  const ctrlCountText = document.getElementById('multiKmlCountText');

  if (state.selectedHexes.size === 0) {
    panel.classList.remove('active');
    if (ctrlKml) ctrlKml.style.display = 'none';
    renderSelectionBorders();
    return;
  }

  if (ctrlKml && ctrlCountText) {
    ctrlCountText.textContent = state.selectedHexes.size;
    ctrlKml.style.display = 'block';
  }

  let totalOrders = 0;
  let totalSlow = 0;
  let totalWithValue = 0;
  let vsum = 0;
  const hexItems = Array.from(state.selectedHexes.values());

  hexItems.forEach(item => {
    const h = item.h;
    totalOrders += h.orders;
    totalSlow += h.slow;
    const withVal = h.with_value || h.orders;
    totalWithValue += withVal;
    vsum += h.mean * withVal;
  });

  const mergedPct = totalWithValue > 0 ? (totalSlow / totalWithValue * 100) : 0;
  const mergedMean = totalWithValue > 0 ? (vsum / totalWithValue) : 0;
  const cityAverage = state.data && state.data.kpis ? state.data.kpis.overall_ha_pct : 0;
  const delta = mergedPct - cityAverage;

  document.getElementById('mergedTitleText').textContent = `Merged Region (${state.selectedHexes.size} Cells)`;
  document.getElementById('mergedHaPct').textContent = `${mergedPct.toFixed(1)}%`;
  document.getElementById('mergedHaPct').style.color = '';

  const deltaBadge = document.getElementById('mergedDeltaBadge');
  deltaBadge.textContent = `${delta >= 0 ? '+' : ''}${delta.toFixed(1)}% vs City Avg`;
  deltaBadge.style.color = delta > 0 ? '#dc2626' : '#16a34a';

  document.getElementById('mergedTotalOrders').textContent = totalOrders.toLocaleString();

  const mergedSlowEl = document.getElementById('mergedSlowOrders');
  if (mergedSlowEl) mergedSlowEl.textContent = totalSlow.toLocaleString();
  const mergedRatioEl = document.getElementById('mergedHaRatio');
  if (mergedRatioEl) mergedRatioEl.textContent = `${totalSlow.toLocaleString()} of ${totalWithValue.toLocaleString()} orders`;

  document.getElementById('mergedMeanDuration').textContent = `${mergedMean.toFixed(1)} min`;

  const chipsContainer = document.getElementById('mergedCellsList');
  if (chipsContainer) {
    chipsContainer.innerHTML = hexItems.map(item => `
      <span class="hex-cell-chip">
        ${item.h.hex.substring(0, 9)}...
        <span class="hex-cell-remove" onclick="removeSingleSelectedHex('${item.h.hex}')">&times;</span>
      </span>
    `).join('');
  }

  const totalCitySlow = getCityTotalSlow();
  const mergedSharePct = totalCitySlow > 0 ? (totalSlow / totalCitySlow * 100) : 0;
  const mergedShareEl = document.getElementById('mergedSharePct');
  if (mergedShareEl) mergedShareEl.textContent = `${mergedSharePct.toFixed(1)}%`;

  const boxMergedHa = document.getElementById('boxMergedHa');
  const boxMergedMean = document.getElementById('boxMergedMean');
  const boxMergedShare = document.getElementById('boxMergedShare');
  const boxMergedFare = document.getElementById('boxMergedFare');
  if (boxMergedHa && boxMergedMean) {
    boxMergedHa.classList.toggle('active-metric-box', state.colorMetric === 'ha');
    boxMergedMean.classList.toggle('active-metric-box', state.colorMetric === 'mean');
  }
  if (boxMergedShare) {
    boxMergedShare.classList.toggle('active-metric-box', state.colorMetric === 'share');
  }
  if (boxMergedFare) {
    boxMergedFare.classList.toggle('active-metric-box', state.colorMetric === 'fare');
  }

  const totalFare = hexItems.reduce((acc, item) => acc + (item.h.total_fare || 0), 0);
  const totalInc = hexItems.reduce((acc, item) => acc + (item.h.total_incentive || 0), 0);
  const totalSurge = hexItems.reduce((acc, item) => acc + (item.h.total_surge || 0), 0);
  const weightedFare = totalOrders > 0 ? (totalFare / totalOrders) : 0;
  const weightedInc = totalOrders > 0 ? (totalInc / totalOrders) : 0;
  const weightedSurge = totalOrders > 0 ? (totalSurge / totalOrders) : 0;

  const mergedFareEl = document.getElementById('mergedFareVal');
  if (mergedFareEl) mergedFareEl.textContent = formatFareFull(weightedFare);
  const mergedIncEl = document.getElementById('mergedIncentiveVal');
  if (mergedIncEl) mergedIncEl.textContent = `+${formatFareFull(weightedInc)} inc`;
  const mergedSurgeEl = document.getElementById('mergedSurgeVal');
  if (mergedSurgeEl) mergedSurgeEl.textContent = `+${formatFareFull(weightedSurge)} surge`;

  const inputStartDate = document.getElementById('bikerExportStartDate');
  const inputEndDate = document.getElementById('bikerExportEndDate');
  if (inputStartDate && !inputStartDate.value) {
    inputStartDate.value = state.startDate;
  }
  if (inputEndDate && !inputEndDate.value) {
    inputEndDate.value = state.endDate;
  }
  updateBikerPeriodDisplay(inputStartDate ? inputStartDate.value : null, inputEndDate ? inputEndDate.value : null);
  updateHexExportBadge();

  renderSelectionBorders();
  panel.classList.add('active');
}

window.removeSingleSelectedHex = function(hexId) {
  const item = state.selectedHexes.get(hexId);
  if (item && item.polygon) {
    item.polygon.setStyle({ stroke: true, weight: 1.2, color: '#ffffff', opacity: 1, fillOpacity: state.opacity });
  }
  state.selectedHexes.delete(hexId);
  renderMergedSelection();
};

function clearHexSelection() {
  state.selectedHexes.forEach(item => {
    if (item.polygon) {
      item.polygon.setStyle({ stroke: true, weight: 1.2, color: '#ffffff', opacity: 1, fillOpacity: state.opacity });
    }
  });
  state.selectedHexes.clear();
  renderSelectionBorders();
  document.getElementById('mergedSelectionPanel').classList.remove('active');

  const ctrlKml = document.getElementById('multiSelectControlsKml');
  if (ctrlKml) ctrlKml.style.display = 'none';
}

function zoomToSelection() {
  if (state.selectedHexes.size === 0) return;
  const bounds = L.latLngBounds(Array.from(state.selectedHexes.values()).map(it => it.h.center));
  map.fitBounds(bounds, { padding: [60, 60], maxZoom: 15 });
}

// Export Selected Cell Boundaries as KML (2 Layers: Per-Cell and Outer Boundary)
async function exportSelectedCellsKml() {
  let hexItems = [];
  if (state.selectedHexes && state.selectedHexes.size > 0) {
    hexItems = Array.from(state.selectedHexes.values());
  } else if (state.singleSelectedHex) {
    hexItems = [state.singleSelectedHex];
  }

  if (hexItems.length === 0) {
    alert('Please select one or more cells on the map to output as KML (hold Shift or enable Multi-Select mode).');
    return;
  }

  const cityName = state.city ? state.city.toLowerCase() : 'fleet';
  const count = hexItems.length;
  const filename = `${cityName}_${count}_cells_2layers.kml`;
  const docTitle = `${state.city ? state.city.toUpperCase() : 'Fleet'} Selected Cells (${count} cell${count > 1 ? 's' : ''})`;

  try {
    const res = await fetch('/api/export-kml', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cells: hexItems.map(item => item.h),
        filename: filename,
        mode: 'both'
      })
    });
    if (res.ok) {
      const blob = await res.blob();
      downloadKmlBlob(blob, filename);
      showKmlToast(`Exported 2-layer KML (Per-cell & Outer boundary) for ${count} cell${count > 1 ? 's' : ''}`);
      return;
    }
  } catch (err) {
    console.warn('API KML export failed, using client fallback:', err);
  }

  // Client-side fallback if network error
  const kmlContent = generateKmlTwoLayers(hexItems, docTitle);
  downloadKmlFile(kmlContent, filename);
  showKmlToast(`Exported 2-layer KML for ${count} cell${count > 1 ? 's' : ''}`);
}

function formatBikerDate(ymd) {
  if (!ymd) return '';
  const parts = ymd.split('-');
  if (parts.length !== 3) return ymd;
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const m = parseInt(parts[1], 10) - 1;
  const d = parseInt(parts[2], 10);
  return `${monthNames[m] || parts[1]} ${d}, ${parts[0]}`;
}

function getBikerDaysDiff(s, e) {
  if (!s || !e) return 1;
  const d1 = new Date(s);
  const d2 = new Date(e);
  const diffTime = Math.abs(d2 - d1);
  return Math.max(1, Math.round(diffTime / (1000 * 60 * 60 * 24)) + 1);
}

function updateBikerPeriodDisplay(startDate, endDate) {
  const s = startDate || state.startDate;
  const e = endDate || state.endDate;
  const days = getBikerDaysDiff(s, e);
  const formatted = `${formatBikerDate(s)} – ${formatBikerDate(e)}`;
  const subText = `${days} day${days > 1 ? 's' : ''} selected • Click to open calendar`;

  // Front card
  const cardText = document.getElementById('bikerCardPeriodText');
  const cardSub = document.getElementById('bikerCardPeriodSub');
  if (cardText) cardText.textContent = formatted;
  if (cardSub) cardSub.textContent = subText;

  // Modal
  const modalText = document.getElementById('bikerModalPeriodText');
  const modalSub = document.getElementById('bikerModalPeriodSub');
  if (modalText) modalText.textContent = formatted;
  if (modalSub) modalSub.textContent = subText;

  // Inputs
  const cardStart = document.getElementById('bikerExportStartDate');
  const cardEnd = document.getElementById('bikerExportEndDate');
  if (cardStart && s) cardStart.value = s;
  if (cardEnd && e) cardEnd.value = e;

  const modalStart = document.getElementById('bikerModalStartDate');
  const modalEnd = document.getElementById('bikerModalEndDate');
  if (modalStart && s) modalStart.value = s;
  if (modalEnd && e) modalEnd.value = e;

  // Sync active states on preset chips across card, modal and popover
  let matchedPreset = null;
  if (s === state.startDate && e === state.endDate) {
    matchedPreset = 'active';
  } else {
    const yRng = getRelativeDateRange(1);
    if (s === yRng.start && e === yRng.end) {
      matchedPreset = 'yesterday';
    } else {
      const d3 = getRelativeDateRange(3);
      if (s === d3.start && e === d3.end) {
        matchedPreset = '3';
      } else {
        const d7 = getRelativeDateRange(7);
        if (s === d7.start && e === d7.end) {
          matchedPreset = '7';
        } else {
          const d14 = getRelativeDateRange(14);
          if (s === d14.start && e === d14.end) {
            matchedPreset = '14';
          }
        }
      }
    }
  }

  document.querySelectorAll('[data-biker-preset]').forEach(chip => {
    chip.classList.toggle('active', matchedPreset !== null && chip.dataset.bikerPreset === matchedPreset);
  });
  document.querySelectorAll('[data-bcal-preset]').forEach(chip => {
    chip.classList.toggle('active', matchedPreset !== null && chip.dataset.bcalPreset === matchedPreset);
  });
}

const bikerCalState = {
  startDate: null,
  endDate: null,
  viewYear: 2026,
  viewMonth: 9, // October (0-indexed)
  pickingState: 'none',
  hoverDate: null,
  activeSource: 'card',
};

function syncBikerCalPresetActive() {
  const popover = document.getElementById('bikerCalendarPopover');
  const s = bikerCalState.startDate;
  const e = bikerCalState.endDate;

  let matchedPreset = null;
  if (s && e) {
    if (s === state.startDate && e === state.endDate) {
      matchedPreset = 'active';
    } else {
      const yRng = getRelativeDateRange(1);
      if (s === yRng.start && e === yRng.end) {
        matchedPreset = 'yesterday';
      } else {
        const d3 = getRelativeDateRange(3);
        if (s === d3.start && e === d3.end) {
          matchedPreset = '3';
        } else {
          const d7 = getRelativeDateRange(7);
          if (s === d7.start && e === d7.end) {
            matchedPreset = '7';
          } else {
            const d14 = getRelativeDateRange(14);
            if (s === d14.start && e === d14.end) {
              matchedPreset = '14';
            }
          }
        }
      }
    }
  }

  if (popover) {
    popover.querySelectorAll('[data-bcal-preset]').forEach(b => {
      b.classList.toggle('active', matchedPreset !== null && b.dataset.bcalPreset === matchedPreset);
    });
  }
}

function initBikerCalendarUI() {
  const popover = document.getElementById('bikerCalendarPopover');
  if (!popover) return;

  const btnPrev = document.getElementById('bikerCalPrevMonth');
  const btnNext = document.getElementById('bikerCalNextMonth');
  if (btnPrev) {
    btnPrev.addEventListener('click', (e) => {
      e.stopPropagation();
      bikerCalState.viewMonth--;
      if (bikerCalState.viewMonth < 0) {
        bikerCalState.viewMonth = 11;
        bikerCalState.viewYear--;
      }
      renderBikerCalendarGrid();
    });
  }
  if (btnNext) {
    btnNext.addEventListener('click', (e) => {
      e.stopPropagation();
      bikerCalState.viewMonth++;
      if (bikerCalState.viewMonth > 11) {
        bikerCalState.viewMonth = 0;
        bikerCalState.viewYear++;
      }
      renderBikerCalendarGrid();
    });
  }

  // Preset buttons inside popover
  popover.querySelectorAll('[data-bcal-preset]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const p = btn.dataset.bcalPreset;
      let sDate = state.startDate;
      let eDate = state.endDate;

      if (p === 'active') {
        sDate = state.startDate;
        eDate = state.endDate;
      } else if (p === 'yesterday') {
        const rng = getRelativeDateRange(1);
        sDate = rng.start;
        eDate = rng.end;
      } else if (p === '3') {
        const rng = getRelativeDateRange(3);
        sDate = rng.start;
        eDate = rng.end;
      } else if (p === '7') {
        const rng = getRelativeDateRange(7);
        sDate = rng.start;
        eDate = rng.end;
      } else if (p === '14') {
        const rng = getRelativeDateRange(14);
        sDate = rng.start;
        eDate = rng.end;
      }

      bikerCalState.startDate = sDate;
      bikerCalState.endDate = eDate;
      bikerCalState.pickingState = 'none';
      bikerCalState.hoverDate = null;
      if (sDate) {
        const parts = sDate.split('-');
        bikerCalState.viewYear = parseInt(parts[0], 10);
        bikerCalState.viewMonth = parseInt(parts[1], 10) - 1;
      }
      popover.querySelectorAll('[data-bcal-preset]').forEach(b => b.classList.toggle('active', b === btn));
      renderBikerCalendarGrid();
    });
  });

  // Cancel and Close buttons
  const btnClose = document.getElementById('btnCloseBikerCalendar');
  const btnCancel = document.getElementById('btnCancelBikerCalendar');
  [btnClose, btnCancel].forEach(b => {
    if (b) {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        closeBikerCalendarPopover();
      });
    }
  });

  // Apply button
  const btnApply = document.getElementById('btnApplyBikerCalendar');
  if (btnApply) {
    btnApply.addEventListener('click', (e) => {
      e.stopPropagation();
      applyBikerCalendarRange();
    });
  }

  // Mouseleave on days grid to clear hover preview
  const daysGrid = document.getElementById('bikerCalDaysGrid');
  if (daysGrid) {
    daysGrid.addEventListener('mouseleave', () => {
      clearBikerHoverRange();
    });
  }

  // Document click outside to close popover
  document.addEventListener('click', (e) => {
    if (!popover.classList.contains('open')) return;
    const triggerCard = document.getElementById('btnBikerCalTrigger');
    const triggerModal = document.getElementById('btnBikerModalCalTrigger');
    if (!popover.contains(e.target) &&
        (!triggerCard || !triggerCard.contains(e.target)) &&
        (!triggerModal || !triggerModal.contains(e.target))) {
      closeBikerCalendarPopover();
    }
  });

  // Trigger from Card
  const btnCardTrigger = document.getElementById('btnBikerCalTrigger');
  if (btnCardTrigger) {
    btnCardTrigger.addEventListener('click', (e) => {
      e.stopPropagation();
      if (popover.classList.contains('open') && bikerCalState.activeSource === 'card') {
        closeBikerCalendarPopover();
      } else {
        openBikerCalendarPopover('card', btnCardTrigger);
      }
    });
  }

  // Trigger from Modal
  const btnModalTrigger = document.getElementById('btnBikerModalCalTrigger');
  if (btnModalTrigger) {
    btnModalTrigger.addEventListener('click', (e) => {
      e.stopPropagation();
      if (popover.classList.contains('open') && bikerCalState.activeSource === 'modal') {
        closeBikerCalendarPopover();
      } else {
        openBikerCalendarPopover('modal', btnModalTrigger);
      }
    });
  }
}

function openBikerCalendarPopover(source, anchorEl) {
  const popover = document.getElementById('bikerCalendarPopover');
  if (!popover) return;

  bikerCalState.activeSource = source;

  const currentStart = (source === 'modal'
    ? document.getElementById('bikerModalStartDate')?.value
    : document.getElementById('bikerExportStartDate')?.value) || state.startDate;

  const currentEnd = (source === 'modal'
    ? document.getElementById('bikerModalEndDate')?.value
    : document.getElementById('bikerExportEndDate')?.value) || state.endDate;

  bikerCalState.startDate = currentStart;
  bikerCalState.endDate = currentEnd;
  bikerCalState.pickingState = 'none';
  bikerCalState.hoverDate = null;

  if (currentStart) {
    const parts = currentStart.split('-');
    bikerCalState.viewYear = parseInt(parts[0], 10);
    bikerCalState.viewMonth = parseInt(parts[1], 10) - 1;
  }

  // Position popover
  if (anchorEl) {
    const rect = anchorEl.getBoundingClientRect();
    const popWidth = 320;
    const popHeight = 350;

    let left = rect.left;
    if (left + popWidth > window.innerWidth - 12) {
      left = Math.max(12, window.innerWidth - popWidth - 12);
    }

    let top = rect.bottom + 6;
    if (top + popHeight > window.innerHeight - 12) {
      top = Math.max(12, rect.top - popHeight - 6);
    }

    popover.style.top = `${top}px`;
    popover.style.left = `${left}px`;
  }

  syncBikerCalPresetActive();
  renderBikerCalendarGrid();
  popover.classList.add('open');
}

function closeBikerCalendarPopover() {
  const popover = document.getElementById('bikerCalendarPopover');
  if (popover) {
    popover.classList.remove('open');
    bikerCalState.pickingState = 'none';
    bikerCalState.hoverDate = null;
  }
}

function renderBikerCalendarGrid() {
  const container = document.getElementById('bikerCalDaysGrid');
  const monthTitle = document.getElementById('bikerCalMonthTitle');
  if (!container || !monthTitle) return;

  const monthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];
  monthTitle.textContent = `${monthNames[bikerCalState.viewMonth]} ${bikerCalState.viewYear}`;

  container.innerHTML = '';

  const y = bikerCalState.viewYear;
  const m = bikerCalState.viewMonth;

  // First day of month (Monday = 0, Sunday = 6)
  const firstDay = new Date(y, m, 1);
  const startDayOfWeek = firstDay.getDay();
  const firstCol = (startDayOfWeek + 6) % 7;

  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const prevMonthDays = new Date(y, m, 0).getDate();

  // Trailing days from previous month
  for (let i = firstCol - 1; i >= 0; i--) {
    const dayNum = prevMonthDays - i;
    const prevMonthIdx = m === 0 ? 11 : m - 1;
    const prevYear = m === 0 ? y - 1 : y;
    const dateStr = `${prevYear}-${String(prevMonthIdx + 1).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
    const cell = createBikerCalDayCell(dayNum, dateStr, true);
    container.appendChild(cell);
  }

  // Days in current month
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const cell = createBikerCalDayCell(d, dateStr, false);
    container.appendChild(cell);
  }

  // Trailing days for next month
  const totalCells = firstCol + daysInMonth;
  const nextMonthSlots = (7 - (totalCells % 7)) % 7;
  for (let n = 1; n <= nextMonthSlots; n++) {
    const nextMonthIdx = m === 11 ? 0 : m + 1;
    const nextYear = m === 11 ? y + 1 : y;
    const dateStr = `${nextYear}-${String(nextMonthIdx + 1).padStart(2, '0')}-${String(n).padStart(2, '0')}`;
    const cell = createBikerCalDayCell(n, dateStr, true);
    container.appendChild(cell);
  }

  updateBikerCalFooter();
}

function createBikerCalDayCell(dayNum, dateStr, isOtherMonth) {
  const cell = document.createElement('div');
  cell.className = 'biker-day-cell';
  cell.dataset.date = dateStr;
  cell.textContent = dayNum;

  if (isOtherMonth) {
    cell.classList.add('other-month');
    return cell;
  }

  const s = bikerCalState.startDate;
  const e = bikerCalState.endDate;
  const minD = (s && e) ? (s < e ? s : e) : (s || e);
  const maxD = (s && e) ? (s < e ? e : s) : (s || e);

  if (dateStr === bikerCalState.startDate) {
    cell.classList.add('range-start');
  }
  if (dateStr === bikerCalState.endDate && bikerCalState.pickingState !== 'picking_end') {
    cell.classList.add('range-end');
  }
  if (bikerCalState.startDate && (!bikerCalState.endDate || bikerCalState.pickingState === 'picking_end') && dateStr === bikerCalState.startDate) {
    cell.classList.add('single-day');
  }
  if (minD && maxD && dateStr >= minD && dateStr <= maxD && bikerCalState.pickingState !== 'picking_end') {
    cell.classList.add('in-range');
  }

  cell.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (bikerCalState.pickingState === 'none' || !bikerCalState.startDate) {
      bikerCalState.startDate = dateStr;
      bikerCalState.endDate = null;
      bikerCalState.pickingState = 'picking_end';
      bikerCalState.hoverDate = null;
      syncBikerCalPresetActive();
      renderBikerCalendarGrid();
    } else {
      if (dateStr < bikerCalState.startDate) {
        bikerCalState.endDate = bikerCalState.startDate;
        bikerCalState.startDate = dateStr;
      } else {
        bikerCalState.endDate = dateStr;
      }
      bikerCalState.pickingState = 'none';
      bikerCalState.hoverDate = null;
      syncBikerCalPresetActive();
      renderBikerCalendarGrid();
    }
  });

  cell.addEventListener('mouseenter', () => {
    if (bikerCalState.pickingState === 'picking_end' && bikerCalState.startDate) {
      updateBikerCalHoverRange(dateStr);
    }
  });

  return cell;
}

function updateBikerCalHoverRange(hoverDateStr) {
  if (bikerCalState.pickingState !== 'picking_end' || !bikerCalState.startDate) return;

  const minD = hoverDateStr < bikerCalState.startDate ? hoverDateStr : bikerCalState.startDate;
  const maxD = hoverDateStr < bikerCalState.startDate ? bikerCalState.startDate : hoverDateStr;

  const cells = document.querySelectorAll('#bikerCalDaysGrid .biker-day-cell:not(.other-month)');
  cells.forEach(cell => {
    const d = cell.dataset.date;
    cell.classList.toggle('in-range', d >= minD && d <= maxD);
    cell.classList.toggle('range-start', d === minD);
    cell.classList.toggle('range-end', d === maxD && minD !== maxD);
    cell.classList.toggle('single-day', minD === maxD && d === minD);
  });

  // Update preview in footer
  const preview = document.getElementById('bikerCalRangePreviewText');
  const daysBadge = document.getElementById('bikerCalRangeDaysText');
  if (preview) preview.textContent = `${minD} → ${maxD}`;
  if (daysBadge) {
    const count = getBikerDaysDiff(minD, maxD);
    daysBadge.textContent = `${count} day${count > 1 ? 's' : ''}`;
  }
}

function clearBikerHoverRange() {
  if (bikerCalState.pickingState === 'picking_end') {
    renderBikerCalendarGrid();
  }
}

function updateBikerCalFooter() {
  const s = bikerCalState.startDate;
  const e = bikerCalState.endDate || s;
  const preview = document.getElementById('bikerCalRangePreviewText');
  const daysBadge = document.getElementById('bikerCalRangeDaysText');
  const hint = document.getElementById('bikerCalSelectionHint');

  if (s && e) {
    if (preview) preview.textContent = `${s} → ${e}`;
    if (daysBadge) {
      const count = getBikerDaysDiff(s, e);
      daysBadge.textContent = `${count} day${count > 1 ? 's' : ''}`;
    }
  } else if (s) {
    if (preview) preview.textContent = `${s} → ...`;
    if (daysBadge) daysBadge.textContent = '1 day';
  } else {
    if (preview) preview.textContent = 'No dates chosen';
    if (daysBadge) daysBadge.textContent = '0 days';
  }

  if (hint) {
    hint.textContent = bikerCalState.pickingState === 'picking_end'
      ? 'Now click on your end date'
      : 'Click start date, then click end date';
  }
}

function applyBikerCalendarRange() {
  const s = bikerCalState.startDate;
  const e = bikerCalState.endDate || s;
  if (!s) {
    alert('Please select a date range on the calendar.');
    return;
  }

  updateBikerPeriodDisplay(s, e);
  closeBikerCalendarPopover();

  if (bikerCalState.activeSource === 'modal') {
    loadBikerModalPreview();
  }
}

function handleBikerPresetClick(preset, source) {
  let sDate = state.startDate;
  let eDate = state.endDate;

  if (preset === 'active') {
    sDate = state.startDate;
    eDate = state.endDate;
  } else if (preset === 'yesterday') {
    const rng = getRelativeDateRange(1);
    sDate = rng.start;
    eDate = rng.end;
  } else if (preset === '3') {
    const rng = getRelativeDateRange(3);
    sDate = rng.start;
    eDate = rng.end;
  } else if (preset === '7') {
    const rng = getRelativeDateRange(7);
    sDate = rng.start;
    eDate = rng.end;
  } else if (preset === '14') {
    const rng = getRelativeDateRange(14);
    sDate = rng.start;
    eDate = rng.end;
  }

  updateBikerPeriodDisplay(sDate, eDate);

  // Sync active states on chips across card, modal and calendar popover
  document.querySelectorAll('[data-biker-preset]').forEach(chip => {
    chip.classList.toggle('active', chip.dataset.bikerPreset === preset);
  });
  document.querySelectorAll('[data-bcal-preset]').forEach(chip => {
    chip.classList.toggle('active', chip.dataset.bcalPreset === preset);
  });

  if (source === 'modal') {
    loadBikerModalPreview();
  }
}

function sortBikerTableBy(col) {
  if (state.bikerSortCol === col) {
    state.bikerSortDir = state.bikerSortDir === 'asc' ? 'desc' : 'asc';
  } else {
    state.bikerSortCol = col;
    state.bikerSortDir = (col === 'biker_id') ? 'asc' : 'desc';
  }

  // Update header sort indicators
  ['biker_id', 'total_rides_in_period', 'total_rides_in_boundary', 'percentage_of_rides_in_boundary'].forEach(c => {
    const th = document.querySelector(`.sortable-th[data-col="${c}"]`);
    const icon = document.getElementById(`sortIcon_${c}`);
    if (th && icon) {
      if (c === state.bikerSortCol) {
        th.classList.add('active-sort');
        icon.innerHTML = state.bikerSortDir === 'asc' ? '&#9650;' : '&#9660;';
        icon.style.color = '#2563eb';
      } else {
        th.classList.remove('active-sort');
        icon.innerHTML = '&#8645;';
        icon.style.color = '#94a3b8';
      }
    }
  });

  // Re-render table with current search query preserved
  const searchInput = document.getElementById('bikerModalSearch');
  const q = searchInput ? searchInput.value.trim().toLowerCase() : '';
  const list = (q && state.bikerPreviewRecords)
    ? state.bikerPreviewRecords.filter(r => String(r.biker_id).toLowerCase().includes(q))
    : (state.bikerPreviewRecords || []);

  renderBikerModalTable(list);
}

function openBikerModal() {
  if (state.selectedHexes.size === 0) {
    alert('Please select one or more boundary cells first.');
    return;
  }

  const inputStartDate = document.getElementById('bikerExportStartDate');
  const inputEndDate = document.getElementById('bikerExportEndDate');
  const inputMinRides = document.getElementById('bikerExportMinRides');
  const inputPct = document.getElementById('bikerExportPct');
  const inputSample = document.getElementById('bikerExportSample');

  const modalStartDate = document.getElementById('bikerModalStartDate');
  const modalEndDate = document.getElementById('bikerModalEndDate');
  const modalMinRides = document.getElementById('bikerModalMinRides');
  const modalPct = document.getElementById('bikerModalPct');
  const modalSample = document.getElementById('bikerModalSample');

  const sVal = (inputStartDate && inputStartDate.value) || state.startDate;
  const eVal = (inputEndDate && inputEndDate.value) || state.endDate;

  if (modalStartDate) modalStartDate.value = sVal;
  if (modalEndDate) modalEndDate.value = eVal;
  if (modalMinRides) modalMinRides.value = (inputMinRides && inputMinRides.value) || '5';
  if (modalPct) modalPct.value = (inputPct && inputPct.value) || '20';
  if (modalSample && inputSample) modalSample.value = inputSample.value || '';

  updateBikerPeriodDisplay(sVal, eVal);

  const subEl = document.getElementById('bikerModalSubtitle');
  if (subEl) {
    subEl.textContent = `Analyzing ${state.city.toUpperCase()} • ${state.selectedHexes.size} boundary cells selected (customer_id = 2)`;
  }

  // Clear search field on open
  const searchInput = document.getElementById('bikerModalSearch');
  if (searchInput) searchInput.value = '';

  // Ensure sort indicators are in sync
  ['biker_id', 'total_rides_in_period', 'total_rides_in_boundary', 'percentage_of_rides_in_boundary'].forEach(c => {
    const th = document.querySelector(`.sortable-th[data-col="${c}"]`);
    const icon = document.getElementById(`sortIcon_${c}`);
    if (th && icon) {
      if (c === state.bikerSortCol) {
        th.classList.add('active-sort');
        icon.innerHTML = state.bikerSortDir === 'asc' ? '&#9650;' : '&#9660;';
        icon.style.color = '#2563eb';
      } else {
        th.classList.remove('active-sort');
        icon.innerHTML = '&#8645;';
        icon.style.color = '#94a3b8';
      }
    }
  });

  document.getElementById('bikerModal').classList.add('open');
  loadBikerModalPreview();
}

function closeBikerModal() {
  const modal = document.getElementById('bikerModal');
  if (modal) modal.classList.remove('open');
}

async function loadBikerModalPreview() {
  const cellIds = Array.from(state.selectedHexes.keys());
  if (cellIds.length === 0) return;

  const modalStartDate = document.getElementById('bikerModalStartDate');
  const modalEndDate = document.getElementById('bikerModalEndDate');
  const modalMinRides = document.getElementById('bikerModalMinRides');
  const modalPct = document.getElementById('bikerModalPct');
  const modalSample = document.getElementById('bikerModalSample');
  const tbody = document.getElementById('bikerModalTableBody');

  const startDate = modalStartDate ? modalStartDate.value || state.startDate : state.startDate;
  const endDate = modalEndDate ? modalEndDate.value || state.endDate : state.endDate;
  const minRides = modalMinRides ? Math.max(0, parseInt(modalMinRides.value, 10) || 0) : 0;
  const pct = modalPct ? Math.max(0, Math.min(100, parseFloat(modalPct.value) || 0)) : 20;
  const sampleVal = modalSample && modalSample.value ? parseInt(modalSample.value, 10) : null;
  const sampleSize = sampleVal && sampleVal > 0 ? sampleVal : null;
  const toggle = state.bikerExportToggle || 'less';

  // Sync back to card
  const inputStartDate = document.getElementById('bikerExportStartDate');
  const inputEndDate = document.getElementById('bikerExportEndDate');
  const inputMinRides = document.getElementById('bikerExportMinRides');
  const inputPct = document.getElementById('bikerExportPct');
  const inputSample = document.getElementById('bikerExportSample');
  if (inputStartDate) inputStartDate.value = startDate;
  if (inputEndDate) inputEndDate.value = endDate;
  if (inputMinRides) inputMinRides.value = minRides;
  if (inputPct) inputPct.value = pct;
  if (inputSample && modalSample) inputSample.value = modalSample.value;

  if (tbody) {
    tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;padding:18px;color:#64748b">Analyzing biker rides in boundary...</td></tr>';
  }

  try {
    const res = await fetch('/api/biker-rides-preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        city: state.city,
        start_date: startDate,
        end_date: endDate,
        cells: cellIds,
        min_rides: minRides,
        toggle: toggle,
        percentage: pct,
        sample_size: sampleSize,
        layer: state.currentLayer,
        status: state.status,
        customer_id: state.customerId,
        shift: state.shift || 'all',
      })
    });

    if (!res.ok) {
      throw new Error('Failed to load biker preview');
    }

    const data = await res.json();
    const finalCount = (data.sample_size && data.sampled_count < data.matching_bikers_count)
      ? data.sampled_count
      : (data.matching_bikers_count || 0);

    document.getElementById('bikerModalKpiCount').textContent = Number(finalCount).toLocaleString();
    document.getElementById('bikerModalKpiTotalRides').textContent = (data.total_period_rides || 0).toLocaleString();
    document.getElementById('bikerModalKpiBoundaryRides').textContent = (data.total_boundary_rides || 0).toLocaleString();
    document.getElementById('bikerModalKpiAvgPct').textContent = `${(data.avg_boundary_pct || 0).toFixed(1)}%`;

    const sub = document.getElementById('bikerModalTableSub');
    if (sub) {
      sub.textContent = `(${Number(finalCount).toLocaleString()} matching bikers)`;
    }

    const btnModalExport = document.getElementById('btnBikerModalExportCsv');
    if (btnModalExport) {
      btnModalExport.innerHTML = `
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
        Download CSV (${Number(finalCount).toLocaleString()})
      `;
    }

    state.bikerPreviewRecords = data.bikers || [];
    renderBikerModalTable(state.bikerPreviewRecords);
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="4" style="text-align:center;padding:18px;color:#dc2626">Error: ${escapeXml(err.message)}</td></tr>`;
    }
  }
}

function renderBikerModalTable(bikers) {
  const tbody = document.getElementById('bikerModalTableBody');
  if (!tbody) return;

  const records = bikers !== undefined ? bikers : (state.bikerPreviewRecords || []);

  if (!records || records.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;padding:18px;color:#94a3b8">No bikers match the selected criteria</td></tr>';
    return;
  }

  // Sort according to active column & direction
  const col = state.bikerSortCol || 'percentage_of_rides_in_boundary';
  const dir = state.bikerSortDir === 'asc' ? 1 : -1;

  const sorted = [...records].sort((a, b) => {
    if (col === 'biker_id') {
      return dir * String(a.biker_id).localeCompare(String(b.biker_id), undefined, { numeric: true });
    }
    const valA = Number(a[col]) || 0;
    const valB = Number(b[col]) || 0;
    if (valA !== valB) {
      return dir * (valA - valB);
    }
    return (Number(b.total_rides_in_period) || 0) - (Number(a.total_rides_in_period) || 0);
  });

  tbody.innerHTML = sorted.map(b => {
    const pct = typeof b.percentage_of_rides_in_boundary === 'number'
      ? b.percentage_of_rides_in_boundary
      : parseFloat(b.percentage_of_rides_in_boundary) || 0;
    const isGood = state.bikerExportToggle === 'less' ? (pct <= 20) : (pct >= 50);
    const pillClass = isGood ? 'good' : 'warn';
    return `
      <tr>
        <td style="font-weight:700;color:#0f172a;font-family:monospace">${escapeXml(String(b.biker_id))}</td>
        <td style="text-align:right;font-weight:600">${Number(b.total_rides_in_period || 0).toLocaleString()}</td>
        <td style="text-align:right;font-weight:600;color:#0e7490">${Number(b.total_rides_in_boundary || 0).toLocaleString()}</td>
        <td style="text-align:right">
          <span class="biker-pct-pill ${pillClass}">
            ${pct.toFixed(1)}%
          </span>
        </td>
      </tr>
    `;
  }).join('');
}

// Export Filtered Bikers in Boundary to CSV
async function exportBikersBoundaryCsv() {
  const cellIds = Array.from(state.selectedHexes.keys());
  if (cellIds.length === 0) {
    alert('Please select one or more cells on the map to define the boundary.');
    return;
  }

  const isModalOpen = document.getElementById('bikerModal')?.classList.contains('open');

  const startDateInput = document.getElementById(isModalOpen ? 'bikerModalStartDate' : 'bikerExportStartDate');
  const endDateInput = document.getElementById(isModalOpen ? 'bikerModalEndDate' : 'bikerExportEndDate');
  const minRidesInput = document.getElementById(isModalOpen ? 'bikerModalMinRides' : 'bikerExportMinRides');
  const pctInput = document.getElementById(isModalOpen ? 'bikerModalPct' : 'bikerExportPct');
  const sampleInput = document.getElementById(isModalOpen ? 'bikerModalSample' : 'bikerExportSample');
  const btnExport = document.getElementById('btnExportBikersCsv');
  const btnModalExport = document.getElementById('btnBikerModalExportCsv');
  const feedbackEl = document.getElementById('bikerExportFeedback');

  const startDate = startDateInput ? startDateInput.value || state.startDate : state.startDate;
  const endDate = endDateInput ? endDateInput.value || state.endDate : state.endDate;
  const minRides = minRidesInput ? Math.max(0, parseInt(minRidesInput.value, 10) || 0) : 0;
  const percentage = pctInput ? Math.max(0, Math.min(100, parseFloat(pctInput.value) || 0)) : 20;
  const sampleVal = sampleInput && sampleInput.value ? parseInt(sampleInput.value, 10) : null;
  const sampleSize = sampleVal && sampleVal > 0 ? sampleVal : null;
  const toggle = state.bikerExportToggle || 'less';

  const origBtnHtml = btnExport ? btnExport.innerHTML : 'Export CSV';
  const origModalHtml = btnModalExport ? btnModalExport.innerHTML : 'Download CSV';

  if (btnExport) {
    btnExport.disabled = true;
    btnExport.innerHTML = `Exporting...`;
  }
  if (btnModalExport) {
    btnModalExport.disabled = true;
    btnModalExport.innerHTML = `Exporting...`;
  }
  if (feedbackEl) {
    feedbackEl.style.display = 'block';
    const sampleText = sampleSize ? ` (random sample of ${sampleSize})` : '';
    feedbackEl.textContent = `Querying rides and filtering bikers${sampleText} (customer_id = 2)...`;
  }

  try {
    const res = await fetch('/api/export-biker-rides-csv', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        city: state.city,
        start_date: startDate,
        end_date: endDate,
        cells: cellIds,
        min_rides: minRides,
        toggle: toggle,
        percentage: percentage,
        sample_size: sampleSize,
        layer: state.currentLayer,
        status: state.status,
        customer_id: state.customerId,
        shift: state.shift || 'all',
      })
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ detail: 'Export request failed' }));
      throw new Error(err.detail || 'Failed to export CSV');
    }

    const matchedCount = res.headers.get('x-matched-bikers-count') || '0';
    const disposition = res.headers.get('content-disposition') || '';
    let filename = `${state.city}_bikers_boundary_${toggle}_${percentage}pct_${startDate}_to_${endDate}.csv`;
    const fnMatch = disposition.match(/filename="?([^";]+)"?/i);
    if (fnMatch && fnMatch[1]) {
      filename = fnMatch[1];
    }

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    const sampleMsg = sampleSize ? ` (random sample of ${sampleSize})` : '';
    showKmlToast(`Exported ${matchedCount} bikers${sampleMsg} to CSV (${filename})`);
    if (feedbackEl) {
      feedbackEl.textContent = `Done! ${matchedCount} bikers matched${sampleMsg} and exported.`;
      setTimeout(() => { feedbackEl.style.display = 'none'; }, 4000);
    }
  } catch (err) {
    alert(`CSV Export Error: ${err.message}`);
    if (feedbackEl) {
      feedbackEl.textContent = `Error: ${err.message}`;
    }
  } finally {
    if (btnExport) {
      btnExport.disabled = false;
      btnExport.innerHTML = origBtnHtml;
    }
    if (btnModalExport) {
      btnModalExport.disabled = false;
      btnModalExport.innerHTML = origModalHtml;
    }
  }
}

// Export List of Selected Hexagons
async function exportHexagonsByResolution(format) {
  let hexIds = Array.from(state.selectedHexes.keys());
  if (hexIds.length === 0 && state.singleSelectedHex && state.singleSelectedHex.h) {
    hexIds = [state.singleSelectedHex.h.hex];
  }

  const feedbackEl = document.getElementById('hexExportFeedback');

  if (!hexIds || hexIds.length === 0) {
    if (feedbackEl) {
      feedbackEl.style.display = 'block';
      feedbackEl.style.color = '#dc2626';
      feedbackEl.textContent = 'Please select one or more hexagons on the map first.';
      setTimeout(() => { feedbackEl.style.display = 'none'; }, 4000);
    } else {
      alert('Please select one or more hexagons on the map first.');
    }
    return;
  }

  const btnCsv = document.getElementById('btnExportHexCsv');
  const btnTxt = document.getElementById('btnExportHexTxt');
  const btnCopy = document.getElementById('btnCopyHexList');
  const activeBtn = format === 'csv' ? btnCsv : (format === 'txt' ? btnTxt : btnCopy);
  const origBtnContent = activeBtn ? activeBtn.innerHTML : '';

  // Copy selected hexagon IDs directly separated by comma!
  if (format === 'copy') {
    const commaSeparated = hexIds.join(',');
    let copied = false;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(commaSeparated);
        copied = true;
      } catch (clipErr) {
        console.warn('navigator.clipboard write failed, using textarea fallback', clipErr);
      }
    }
    if (!copied) {
      const ta = document.createElement('textarea');
      ta.value = commaSeparated;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }

    if (feedbackEl) {
      feedbackEl.style.display = 'block';
      feedbackEl.style.color = '#15803d';
      feedbackEl.textContent = `Copied ${hexIds.length} hexagons (separated by comma) to clipboard!`;
      setTimeout(() => { feedbackEl.style.display = 'none'; }, 4000);
    }
    showKmlToast(`Copied ${hexIds.length} hexagons (separated by comma) to clipboard!`);
    return;
  }

  if (activeBtn) {
    activeBtn.disabled = true;
    activeBtn.innerHTML = `<span>Loading...</span>`;
  }
  if (feedbackEl) {
    feedbackEl.style.display = 'block';
    feedbackEl.style.color = '#15803d';
    feedbackEl.textContent = `Preparing hexagon export...`;
  }

  try {
    const res = await fetch('/api/export-hexagons', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hex_ids: hexIds,
        target_resolution: 'current',
        format: format,
        city: state.city
      })
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ detail: 'Hexagon export failed' }));
      throw new Error(err.detail || 'Hexagon export failed');
    }

    const countHeader = res.headers.get('x-hexagons-count') || hexIds.length;
    const disposition = res.headers.get('content-disposition') || '';
    let filename = `hexagons_${state.city}.${format}`;
    const fnMatch = disposition.match(/filename="?([^";]+)"?/i);
    if (fnMatch && fnMatch[1]) {
      filename = fnMatch[1];
    }

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    if (feedbackEl) {
      feedbackEl.style.display = 'block';
      feedbackEl.style.color = '#15803d';
      feedbackEl.textContent = `Downloaded ${countHeader} hexagons (${filename})`;
      setTimeout(() => { feedbackEl.style.display = 'none'; }, 4000);
    }
    showKmlToast(`Downloaded ${countHeader} hexagons (${filename})`);
  } catch (err) {
    console.error('Hexagon export error:', err);
    if (feedbackEl) {
      feedbackEl.style.display = 'block';
      feedbackEl.style.color = '#dc2626';
      feedbackEl.textContent = `Error: ${err.message}`;
      setTimeout(() => { feedbackEl.style.display = 'none'; }, 5000);
    } else {
      alert(`Hexagon Export Error: ${err.message}`);
    }
  } finally {
    if (activeBtn) {
      activeBtn.disabled = false;
      activeBtn.innerHTML = origBtnContent;
    }
  }
}

function updateHexExportBadge() {
  const badgeEl = document.getElementById('hexExportBadge');
  if (!badgeEl) return;
  const count = state.selectedHexes.size || (state.singleSelectedHex ? 1 : 0);
  badgeEl.textContent = `${count} ${count === 1 ? 'cell' : 'cells'}`;
}

function generateKmlTwoLayers(hexItems, docTitle) {
  let totalOrders = 0;
  let totalSlow = 0;
  let vsum = 0;
  let totalFare = 0;
  let totalInc = 0;
  let totalSurge = 0;

  const placemarksXml = hexItems.map(item => {
    const h = item.h || item;
    const hexId = h.hex || 'unknown_cell';
    const ring = h.ring;
    if (!ring || ring.length < 3) return '';

    const pct = typeof h.pct === 'number' ? h.pct : 0;
    const orders = typeof h.orders === 'number' ? h.orders : 0;
    const slow = typeof (h.ha30_count != null ? h.ha30_count : h.slow) === 'number'
      ? (h.ha30_count != null ? h.ha30_count : h.slow)
      : 0;
    const mean = typeof h.mean === 'number' ? h.mean : 0;
    const avgFare = h.avg_fare || 0;
    const avgInc = h.avg_incentive || 0;
    const avgSurge = h.avg_surge || 0;

    totalOrders += orders;
    totalSlow += slow;
    vsum += mean * orders;
    totalFare += avgFare * orders;
    totalInc += avgInc * orders;
    totalSurge += avgSurge * orders;

    const coordPairs = ring.map(pt => `${Number(pt[1]).toFixed(6)},${Number(pt[0]).toFixed(6)},0`);
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (Number(first[0]).toFixed(6) !== Number(last[0]).toFixed(6) ||
        Number(first[1]).toFixed(6) !== Number(last[1]).toFixed(6)) {
      coordPairs.push(`${Number(first[1]).toFixed(6)},${Number(first[0]).toFixed(6)},0`);
    }

    const coordsStr = coordPairs.join(' ');
    const safeHex = escapeXml(hexId);
    const placemarkName = `${safeHex} — HA30: ${pct.toFixed(1)}% (${orders.toLocaleString()} ord)`;

    const fareRow = avgFare > 0 ? `
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>Mean Biker Fare:</b></td><td style="padding:2px 0;font-weight:700;">${formatFareFull(avgFare)} Rial</td></tr>
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>Mean Incentive:</b></td><td style="padding:2px 0;color:#059669;font-weight:700;">+${formatFareFull(avgInc)} Rial</td></tr>
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>Mean Surge:</b></td><td style="padding:2px 0;color:#d97706;font-weight:700;">+${formatFareFull(avgSurge)} Rial</td></tr>` : '';

    const descHtml = `<![CDATA[
<div style="font-family:sans-serif;font-size:12px;line-height:1.5;">
  <h4 style="margin:0 0 6px 0;color:#0e7490;">H3 Cell: ${safeHex}</h4>
  <table style="border-collapse:collapse;width:100%;font-size:12px;">
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>HA30 Breach Rate:</b></td><td style="padding:2px 0;font-weight:700;color:${pct > 25 ? '#dc2626' : '#16a34a'};">${pct.toFixed(1)}%</td></tr>
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>Total Orders:</b></td><td style="padding:2px 0;font-weight:700;">${orders.toLocaleString()}</td></tr>
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>HA30 Orders Count:</b></td><td style="padding:2px 0;">${slow.toLocaleString()}</td></tr>
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>Mean Duration:</b></td><td style="padding:2px 0;">${mean.toFixed(1)} min</td></tr>
    ${fareRow}
  </table>
</div>
]]>`;

    return `      <Placemark>
        <name>${placemarkName}</name>
        <description>${descHtml}</description>
        <styleUrl>#cellBoundary</styleUrl>
        <ExtendedData>
          <Data name="h3_index"><value>${safeHex}</value></Data>
          <Data name="ha30_pct"><value>${pct.toFixed(1)}</value></Data>
          <Data name="orders"><value>${orders}</value></Data>
          <Data name="ha30_orders"><value>${slow}</value></Data>
          <Data name="mean_duration_min"><value>${mean.toFixed(1)}</value></Data>
        </ExtendedData>
        <Polygon>
          <outerBoundaryIs>
            <LinearRing>
              <coordinates>${coordsStr}</coordinates>
            </LinearRing>
          </outerBoundaryIs>
        </Polygon>
      </Placemark>`;
  }).filter(Boolean).join('\n');

  const haPct = totalOrders > 0 ? (totalSlow / totalOrders * 100) : 0;
  const meanDur = totalOrders > 0 ? (vsum / totalOrders) : 0;
  const meanFare = totalOrders > 0 ? (totalFare / totalOrders) : 0;
  const meanInc = totalOrders > 0 ? (totalInc / totalOrders) : 0;
  const meanSurge = totalOrders > 0 ? (totalSurge / totalOrders) : 0;

  const fareRowAgg = meanFare > 0 ? `
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>Mean Biker Fare:</b></td><td style="padding:2px 0;font-weight:700;">${formatFareFull(meanFare)} Rial</td></tr>
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>Mean Incentive:</b></td><td style="padding:2px 0;color:#059669;font-weight:700;">+${formatFareFull(meanInc)} Rial</td></tr>
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>Mean Surge:</b></td><td style="padding:2px 0;color:#d97706;font-weight:700;">+${formatFareFull(meanSurge)} Rial</td></tr>` : '';

  const outerDesc = `<![CDATA[
<div style="font-family:sans-serif;font-size:12px;line-height:1.5;">
  <h4 style="margin:0 0 6px 0;color:#000000;">Merged Region Outer Boundary (${hexItems.length} Cells)</h4>
  <table style="border-collapse:collapse;width:100%;font-size:12px;">
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>Combined HA30% Breach:</b></td><td style="padding:2px 0;font-weight:700;color:${haPct > 25 ? '#dc2626' : '#16a34a'};">${haPct.toFixed(1)}%</td></tr>
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>Total Orders:</b></td><td style="padding:2px 0;font-weight:700;">${totalOrders.toLocaleString()}</td></tr>
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>HA30 Orders Count:</b></td><td style="padding:2px 0;">${totalSlow.toLocaleString()}</td></tr>
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>Weighted Mean Duration:</b></td><td style="padding:2px 0;">${meanDur.toFixed(1)} min</td></tr>
    ${fareRowAgg}
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>Cell Count:</b></td><td style="padding:2px 0;">${hexItems.length}</td></tr>
  </table>
</div>
]]>`;

  const outerRings = computeOuterBoundaries(hexItems);
  const outerPlacemarksXml = outerRings.map((ring, idx) => {
    const coordPairs = ring.map(pt => `${Number(pt[1]).toFixed(6)},${Number(pt[0]).toFixed(6)},0`);
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (Number(first[0]).toFixed(6) !== Number(last[0]).toFixed(6) ||
        Number(first[1]).toFixed(6) !== Number(last[1]).toFixed(6)) {
      coordPairs.push(`${Number(first[1]).toFixed(6)},${Number(first[0]).toFixed(6)},0`);
    }
    const coordsStr = coordPairs.join(' ');
    const partSuffix = outerRings.length > 1 ? ` (Part ${idx + 1})` : '';
    return `      <Placemark>
        <name>${escapeXml(docTitle || 'Merged Region Outer Boundary')}${partSuffix}</name>
        <description>${outerDesc}</description>
        <styleUrl>#blackOuterBoundary</styleUrl>
        <Polygon>
          <outerBoundaryIs>
            <LinearRing>
              <coordinates>${coordsStr}</coordinates>
            </LinearRing>
          </outerBoundaryIs>
        </Polygon>
      </Placemark>`;
  }).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <name>${escapeXml(docTitle || 'Selected Region Boundaries')}</name>
    <description>Two-layer export: Per-cell boundaries and outer boundary from Fleet HexMap</description>
    <Style id="cellBoundary">
      <LineStyle>
        <color>ffd4b606</color>
        <width>2.5</width>
      </LineStyle>
      <PolyStyle>
        <fill>0</fill>
        <outline>1</outline>
      </PolyStyle>
    </Style>
    <Style id="blackOuterBoundary">
      <LineStyle>
        <color>ff000000</color>
        <width>3.5</width>
      </LineStyle>
      <PolyStyle>
        <fill>0</fill>
        <outline>1</outline>
      </PolyStyle>
    </Style>
    <Folder id="layer_per_cell">
      <name>Per-Cell Boundaries</name>
      <open>1</open>
      <description>Individual H3 cell polygons with metrics</description>
${placemarksXml}
    </Folder>
    <Folder id="layer_outer_boundary">
      <name>Outer Boundary (Black)</name>
      <open>1</open>
      <description>Dissolved black outer perimeter</description>
${outerPlacemarksXml}
    </Folder>
  </Document>
</kml>`;
}

function generateKmlForHexes(hexItems, docTitle) {
  const placemarksXml = hexItems.map(item => {
    const h = item.h || item;
    const hexId = h.hex || 'unknown_cell';
    const ring = h.ring;
    if (!ring || ring.length < 3) return '';

    const pct = typeof h.pct === 'number' ? h.pct : 0;
    const orders = typeof h.orders === 'number' ? h.orders : 0;
    const slow = typeof (h.ha30_count != null ? h.ha30_count : h.slow) === 'number'
      ? (h.ha30_count != null ? h.ha30_count : h.slow)
      : 0;
    const mean = typeof h.mean === 'number' ? h.mean : 0;

    // Convert [lat, lng] to "longitude,latitude,altitude" (KML requires lng,lat,alt)
    const coordPairs = ring.map(pt => `${Number(pt[1]).toFixed(6)},${Number(pt[0]).toFixed(6)},0`);

    // Ensure LinearRing is closed (first coordinate equals last coordinate)
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (Number(first[0]).toFixed(6) !== Number(last[0]).toFixed(6) ||
        Number(first[1]).toFixed(6) !== Number(last[1]).toFixed(6)) {
      coordPairs.push(`${Number(first[1]).toFixed(6)},${Number(first[0]).toFixed(6)},0`);
    }

    const coordsStr = coordPairs.join(' ');
    const safeHex = escapeXml(hexId);
    const placemarkName = `${safeHex} — HA30: ${pct.toFixed(1)}% (${orders.toLocaleString()} ord)`;

    const descHtml = `<![CDATA[
<div style="font-family:sans-serif;font-size:12px;line-height:1.5;">
  <h4 style="margin:0 0 6px 0;color:#0e7490;">H3 Cell: ${safeHex}</h4>
  <table style="border-collapse:collapse;width:100%;font-size:12px;">
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>HA30 Breach Rate:</b></td><td style="padding:2px 0;font-weight:700;color:${pct > 25 ? '#dc2626' : '#16a34a'};">${pct.toFixed(1)}%</td></tr>
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>Total Orders:</b></td><td style="padding:2px 0;font-weight:700;">${orders.toLocaleString()}</td></tr>
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>HA30 Orders Count:</b></td><td style="padding:2px 0;">${slow.toLocaleString()}</td></tr>
    <tr><td style="padding:2px 6px 2px 0;color:#64748b;"><b>Mean Duration:</b></td><td style="padding:2px 0;">${mean.toFixed(1)} min</td></tr>
  </table>
</div>
]]>`;

    return `    <Placemark>
      <name>${placemarkName}</name>
      <description>${descHtml}</description>
      <styleUrl>#cellBoundary</styleUrl>
      <ExtendedData>
        <Data name="h3_index"><value>${safeHex}</value></Data>
        <Data name="ha30_pct"><value>${pct.toFixed(1)}</value></Data>
        <Data name="orders"><value>${orders}</value></Data>
        <Data name="ha30_orders"><value>${slow}</value></Data>
        <Data name="mean_duration_min"><value>${mean.toFixed(1)}</value></Data>
      </ExtendedData>
      <Polygon>
        <outerBoundaryIs>
          <LinearRing>
            <coordinates>${coordsStr}</coordinates>
          </LinearRing>
        </outerBoundaryIs>
      </Polygon>
    </Placemark>`;
  }).filter(Boolean).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <name>${escapeXml(docTitle || 'Selected Cell Boundaries')}</name>
    <description>H3 cell boundaries with HA30 breach rates and order counts exported from Fleet HexMap</description>
    <Style id="cellBoundary">
      <LineStyle>
        <color>ffd4b606</color>
        <width>2.5</width>
      </LineStyle>
      <PolyStyle>
        <fill>0</fill>
        <outline>1</outline>
      </PolyStyle>
    </Style>
${placemarksXml}
  </Document>
</kml>`;
}

function escapeXml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function downloadKmlFile(content, filename) {
  const blob = new Blob([content], { type: 'application/vnd.google-earth.kml+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'selected_cells_boundaries.kml';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

let kmlToastTimer = null;
function showKmlToast(message) {
  const toast = document.getElementById('kmlToastNotification');
  const msgEl = document.getElementById('kmlToastMessage');
  if (!toast || !msgEl) return;

  msgEl.textContent = message;
  toast.classList.add('show');

  if (kmlToastTimer) clearTimeout(kmlToastTimer);
  kmlToastTimer = setTimeout(() => {
    toast.classList.remove('show');
  }, 3500);
}

// Color Metric Switcher (HA30 vs Mean Duration vs City HA Share vs Biker Fare)
function setColorMetric(metric) {
  state.colorMetric = metric;
  document.getElementById('btnMetricHa').classList.toggle('active', metric === 'ha');
  document.getElementById('btnMetricMean').classList.toggle('active', metric === 'mean');
  const btnShare = document.getElementById('btnMetricShare');
  if (btnShare) btnShare.classList.toggle('active', metric === 'share');
  const btnFare = document.getElementById('btnMetricFare');
  if (btnFare) btnFare.classList.toggle('active', metric === 'fare');

  state.polygons.forEach(item => {
    const color = getHexFillColor(item.h);
    item.polygon.setStyle({
      fillColor: color,
      stroke: true,
      weight: 1.2,
      color: '#ffffff'
    });
  });

  resizeFilterSliders();
  updateFilterLabels();
  filterHexagons();
  updateLegend();
  renderLabels();

  const headerThresh = document.getElementById('headerThresholdLabel');
  if (headerThresh) {
    if (metric === 'ha') headerThresh.textContent = `HA${state.threshold}%`;
    else if (metric === 'mean') headerThresh.textContent = 'MEAN DURATION';
    else if (metric === 'fare') headerThresh.textContent = 'BIKER FARE';
    else headerThresh.textContent = 'HA SHARE';
  }

  const boxInspHa = document.getElementById('boxInspHa');
  const boxInspMean = document.getElementById('boxInspMean');
  const boxInspShare = document.getElementById('boxInspShare');
  const boxInspFare = document.getElementById('boxInspFare');
  if (boxInspHa && boxInspMean) {
    boxInspHa.classList.toggle('active-metric-box', metric === 'ha');
    boxInspMean.classList.toggle('active-metric-box', metric === 'mean');
  }
  if (boxInspShare) {
    boxInspShare.classList.toggle('active-metric-box', metric === 'share');
  }
  if (boxInspFare) {
    boxInspFare.classList.toggle('active-metric-box', metric === 'fare');
  }

  const boxMergedHa = document.getElementById('boxMergedHa');
  const boxMergedMean = document.getElementById('boxMergedMean');
  const boxMergedShare = document.getElementById('boxMergedShare');
  const boxMergedFare = document.getElementById('boxMergedFare');
  if (boxMergedHa && boxMergedMean) {
    boxMergedHa.classList.toggle('active-metric-box', metric === 'ha');
    boxMergedMean.classList.toggle('active-metric-box', metric === 'mean');
  }
  if (boxMergedShare) {
    boxMergedShare.classList.toggle('active-metric-box', metric === 'share');
  }
  if (boxMergedFare) {
    boxMergedFare.classList.toggle('active-metric-box', metric === 'fare');
  }

  if (state.data && state.data.bottlenecks) {
    renderBottlenecks(state.data.bottlenecks);
  }
}

// Render labels on hexagons: dynamically sized and centered to fit inside each cell on every zoom & resolution
// Displays HA percentage with 1 float precision (e.g. 14.2%) in each cell, along with order volume
function renderLabels() {
  labelLayerGroup.clearLayers();
  if (!state.showLabels || !state.polygons || state.polygons.length === 0) return;

  // Measure exact pixel radius of a hexagon in the current viewport & resolution
  const samplePoly = state.polygons[0];
  let radiusPx = 25;
  if (samplePoly && samplePoly.h && samplePoly.h.ring && samplePoly.h.ring.length > 0) {
    try {
      const ptCenter = map.latLngToLayerPoint(samplePoly.h.center);
      const ptEdge = map.latLngToLayerPoint(samplePoly.h.ring[0]);
      radiusPx = Math.hypot(ptEdge.x - ptCenter.x, ptEdge.y - ptCenter.y);
    } catch (e) {
      radiusPx = 25;
    }
  }

  // If zoomed out so far that hexagons are tiny slivers (< 7px radius, < 14px diameter),
  // hide labels so they do not overlap outside the cell
  if (radiusPx < 7) {
    return;
  }

  // Compute dynamic font sizes and bounding box scaled to hexagon radius
  let fontHaPx, fontSubPx, boxWPx, boxHPx;

  if (radiusPx < 11) {
    // Zoomed out / fine resolution (14px - 22px diameter): micro compact HA float
    fontHaPx = 6.5;
    fontSubPx = 5.5;
    boxWPx = Math.max(22, Math.round(radiusPx * 1.8));
    boxHPx = Math.max(12, Math.round(radiusPx * 1.2));
  } else if (radiusPx < 18) {
    // Small cells (22px - 36px diameter)
    fontHaPx = 8.5;
    fontSubPx = 6.5;
    boxWPx = Math.round(radiusPx * 1.5);
    boxHPx = Math.round(radiusPx * 1.2);
  } else if (radiusPx < 28) {
    // Medium cells (36px - 56px diameter)
    fontHaPx = 10;
    fontSubPx = 7.5;
    boxWPx = Math.round(radiusPx * 1.4);
    boxHPx = Math.round(radiusPx * 1.1);
  } else if (radiusPx < 45) {
    // Large cells (56px - 90px diameter)
    fontHaPx = 11.5;
    fontSubPx = 8.5;
    boxWPx = Math.round(radiusPx * 1.3);
    boxHPx = Math.round(radiusPx * 1.0);
  } else {
    // Extra large cells (> 90px diameter)
    fontHaPx = Math.min(14, Math.round(radiusPx * 0.26));
    fontSubPx = Math.min(10.5, Math.round(radiusPx * 0.19));
    boxWPx = Math.round(radiusPx * 1.2);
    boxHPx = Math.round(radiusPx * 0.9);
  }

  // Exact anchor at box midpoint ensures the text is centered precisely at hexagon centroid
  const anchorX = boxWPx / 2;
  const anchorY = boxHPx / 2;
  const isHa = state.colorMetric === 'ha';
  const isMean = state.colorMetric === 'mean';
  const isShare = state.colorMetric === 'share';
  const isFare = state.colorMetric === 'fare';

  state.polygons.forEach(item => {
    const h = item.h;
    // Only render label if cell passes active metric and orders filters
    let passesMetric = true;
    if (isHa) {
      passesMetric = h.pct >= state.minBreachFilter;
    } else if (isMean) {
      passesMetric = h.mean >= (state.minMeanFilter || 0);
    } else if (isFare) {
      passesMetric = (h.avg_fare || 0) >= (state.minFareFilter || 0);
    } else {
      passesMetric = getHexSharePct(h) >= (state.minShareFilter || 0);
    }
    if (!passesMetric || h.orders < state.minOrdersFilter) return;

    let htmlContent;

    if (isFare) {
      const metricText = formatFare(h.avg_fare);

      if (state.cellLabelMode === 'orders_only') {
        htmlContent = `<span class="lbl-main-orders" style="font-size:${fontHaPx}px">${h.orders.toLocaleString()}</span>`;
      } else if (state.cellLabelMode === 'ha_only' || radiusPx < 11) {
        htmlContent = `<span class="lbl-main-orders" style="font-size:${fontHaPx}px">${metricText}</span>`;
      } else {
        const subParts = [];
        if (h.avg_incentive > 0) subParts.push(`+${formatFare(h.avg_incentive)} inc`);
        if (h.avg_surge > 0) subParts.push(`+${formatFare(h.avg_surge)} srg`);
        const subText = subParts.length > 0 ? subParts.join(' ') : `${h.orders.toLocaleString()} ord`;
        htmlContent = `
          <span class="lbl-main-orders" style="font-size:${fontHaPx}px">${metricText}</span>
          <span class="lbl-sub-metric" style="font-size:${fontSubPx}px">${subText}</span>
        `;
      }
    } else if (isShare) {
      const sharePct = getHexSharePct(h);
      const metricText = `${sharePct.toFixed(1)}%`;

      if (state.cellLabelMode === 'orders_only') {
        htmlContent = `<span class="lbl-main-orders" style="font-size:${fontHaPx}px">${h.orders.toLocaleString()}</span>`;
      } else if (state.cellLabelMode === 'ha_only' || radiusPx < 11) {
        htmlContent = `<span class="lbl-main-orders" style="font-size:${fontHaPx}px">${metricText}</span>`;
      } else {
        htmlContent = `
          <span class="lbl-main-orders" style="font-size:${fontHaPx}px">${metricText}</span>
          <span class="lbl-sub-metric" style="font-size:${fontSubPx}px">${h.orders.toLocaleString()} ord</span>
        `;
      }
    } else {
      // Default HA or Mean mode
      const metricText = isHa
        ? `${h.pct.toFixed(1)}%`
        : (radiusPx < 14 ? `${h.mean.toFixed(1)}m` : `${h.mean.toFixed(1)} min`);

      if (state.cellLabelMode === 'orders_only') {
        htmlContent = `<span class="lbl-main-orders" style="font-size:${fontHaPx}px">${h.orders.toLocaleString()}</span>`;
      } else if (state.cellLabelMode === 'ha_only' || radiusPx < 11) {
        htmlContent = `<span class="lbl-main-orders" style="font-size:${fontHaPx}px">${metricText}</span>`;
      } else {
        htmlContent = `
          <span class="lbl-main-orders" style="font-size:${fontHaPx}px">${metricText}</span>
          <span class="lbl-sub-metric" style="font-size:${fontSubPx}px">${h.orders.toLocaleString()} ord</span>
        `;
      }
    }

    const icon = L.divIcon({
      className: 'leaflet-hex-label',
      html: htmlContent,
      iconSize: [boxWPx, boxHPx],
      iconAnchor: [anchorX, anchorY]
    });
    const marker = L.marker(h.center, { interactive: false, icon: icon });
    labelLayerGroup.addLayer(marker);
  });
}

function updateLabelsVisibility() {
  if (state.showLabels) {
    renderLabels();
  }
}

// Filter hexagons by breach rate, mean duration, city HA share, or biker fare and orders slider
function filterHexagons() {
  const isHa = state.colorMetric === 'ha';
  const isMean = state.colorMetric === 'mean';
  const isFare = state.colorMetric === 'fare';

  state.polygons.forEach(item => {
    let passesMetric = true;
    if (isHa) {
      passesMetric = item.h.pct >= state.minBreachFilter;
    } else if (isMean) {
      passesMetric = item.h.mean >= (state.minMeanFilter || 0);
    } else if (isFare) {
      passesMetric = (item.h.avg_fare || 0) >= (state.minFareFilter || 0);
    } else {
      passesMetric = getHexSharePct(item.h) >= (state.minShareFilter || 0);
    }
    const isVisible = passesMetric && (item.h.orders >= state.minOrdersFilter);
    const isSelected = state.selectedHexes.has(item.h.hex);

    if (isVisible) {
      item.polygon.setStyle({
        fillOpacity: state.opacity,
        opacity: 1,
        stroke: true,
        weight: 1.2,
        color: '#ffffff'
      });
      const el = item.polygon.getElement();
      if (el) el.style.pointerEvents = 'auto';
    } else {
      item.polygon.setStyle({
        fillOpacity: 0,
        opacity: 0,
        weight: 0
      });
      const el = item.polygon.getElement();
      if (el) el.style.pointerEvents = 'none';
    }
  });

  renderLabels();
  renderSelectionBorders();
}

// Update Legend UI based on active color metric
function updateLegend() {
  if (!state.data) return;
  const titleEl = document.getElementById('legendTitle');
  if (!titleEl) return;
  const layerData = state.data.layers[state.currentLayer].res[state.currentRes];
  if (!layerData) return;

  const s = layerData.scale;
  const subEl = document.getElementById('legendSub');
  const minEl = document.getElementById('legendMin');
  const maxEl = document.getElementById('legendMax');

  if (state.colorMetric === 'ha') {
    titleEl.textContent = `HA${state.threshold}% SLA Breach Rate`;
    if (subEl) subEl.textContent = `Orders exceeding ${state.threshold} min contractual accept`;
    if (minEl) minEl.textContent = `${s.vmin.toFixed(0)}% (Fast)`;
    if (maxEl) maxEl.textContent = `${s.vmax.toFixed(0)}% (Slow)`;
  } else if (state.colorMetric === 'mean') {
    titleEl.textContent = `Mean Accept Duration (minutes)`;
    if (subEl) subEl.textContent = `Average time from order creation to courier accept`;
    if (minEl) minEl.textContent = `${s.mmin.toFixed(0)} min (Fastest)`;
    if (maxEl) maxEl.textContent = `${s.mmax.toFixed(0)} min (Slowest)`;
  } else if (state.colorMetric === 'fare') {
    titleEl.textContent = `Mean Biker Fare, Incentive & Surge`;
    if (subEl) subEl.textContent = `Mean final biker fare, incentive & surge per order in cell`;
    if (minEl) minEl.textContent = `${formatFare(s.fmin || 0)} (Lowest)`;
    if (maxEl) maxEl.textContent = `${formatFare(s.fmax || 60000)} (Highest)`;
  } else {
    titleEl.textContent = `Citywide HA${state.threshold}% Order Share`;
    if (subEl) subEl.textContent = `Percentage of whole city's hyper act orders`;
    if (minEl) minEl.textContent = `0.0% (Low Share)`;
    const smaxVal = s.smax || 5.0;
    if (maxEl) maxEl.textContent = `${smaxVal.toFixed(1)}% (High Share)`;
  }

  const minOrdersEl = document.getElementById('legendMinOrders');
  if (minOrdersEl) minOrdersEl.textContent = state.minOrders;
}

// Update Resolution Controls UI
function updateResolutionUI() {
  if (!state.data) return;
  const areas = state.data.areas;
  document.getElementById('resValMain').textContent = `Resolution ${state.currentRes}`;
  document.getElementById('resValArea').textContent = areas[state.currentRes] || '';

  document.getElementById('btnResMinus').disabled = (state.currentRes <= state.data.res_min);
  document.getElementById('btnResPlus').disabled = (state.currentRes >= state.data.res_max);
}

// Switch Layer (Source vs Destination)
function setLayer(layerName) {
  state.currentLayer = layerName;
  document.getElementById('btnLayerSrc').classList.toggle('active', layerName === 'source');
  document.getElementById('btnLayerDest').classList.toggle('active', layerName === 'destination');
  clearHexSelection();
  renderMapHexagons();
  resizeFilterSliders();
}

// Set Resolution (6 to 10)
function setResolution(r) {
  if (!state.data) return;
  r = Math.max(state.data.res_min, Math.min(state.data.res_max, r));
  if (r === state.currentRes) return;
  state.currentRes = r;
  clearHexSelection();
  renderMapHexagons();
  resizeFilterSliders();
  updateResolutionUI();
}

// Basemap switcher
function switchBasemap(type) {
  if (!BASEMAP_PROVIDERS[type]) return;
  state.activeBasemap = type;

  document.querySelectorAll('.basemap-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.basemap === type);
  });

  if (tileLayer) {
    map.removeLayer(tileLayer);
  }
  tileLayer = createTileLayer(type).addTo(map);
  tileLayer.bringToBack();
}

// Center Map on city core
function centerAndZoomMap(animate = true) {
  let center = [32.6546, 51.6680];
  if (state.data && state.data.city && state.data.city.lat && state.data.city.lng) {
    center = [state.data.city.lat, state.data.city.lng];
  } else if (state.data && state.data.center) {
    center = state.data.center;
  }

  const targetZoom = 13.5;

  if (state.polygons.length > 0) {
    const coreCenters = state.polygons
      .map(p => p.h.center)
      .filter(c => {
        const dLat = (c[0] - center[0]) * 111.0;
        const dLng = (c[1] - center[1]) * 111.0 * Math.cos(center[0] * Math.PI / 180.0);
        return (dLat * dLat + dLng * dLng) <= 100.0;
      });

    if (coreCenters.length >= 3) {
      const bounds = L.latLngBounds(coreCenters);
      map.fitBounds(bounds, { padding: [30, 30], maxZoom: 14.2, animate: animate });
      if (map.getZoom() < 13) {
        map.setZoom(13.2, { animate: false });
      }
      return;
    }
  }

  if (animate) {
    map.flyTo(center, targetZoom, { duration: 0.8 });
  } else {
    map.setView(center, targetZoom);
  }
}

// Render Bottlenecks drawer
function renderBottlenecks(bottlenecks) {
  const container = document.getElementById('bottlenecksList');
  const badge = document.getElementById('tabHotspotBadge');
  if (badge) {
    if (bottlenecks && bottlenecks.length > 0) {
      badge.textContent = bottlenecks.length;
      badge.style.display = 'inline-block';
    } else {
      badge.style.display = 'none';
    }
  }

  if (!container) return;
  if (!bottlenecks || bottlenecks.length === 0) {
    container.innerHTML = '<div style="font-size:11px;color:#94a3b8;padding:8px">No critical bottlenecks detected.</div>';
    return;
  }

  // Rank bottlenecks by share of hyperact orders in city (highest city HA share first)
  const sorted = [...bottlenecks].sort((a, b) => {
    const shareA = getHexSharePct(a);
    const shareB = getHexSharePct(b);
    if (shareB !== shareA) return shareB - shareA;
    if ((b.slow || 0) !== (a.slow || 0)) return (b.slow || 0) - (a.slow || 0);
    return (b.orders || 0) - (a.orders || 0);
  });

  const thresh = state.threshold || 30;

  container.innerHTML = sorted.map((b, i) => {
    const sharePct = getHexSharePct(b);
    return `
      <div class="bottleneck-row" onclick="flyToHexagon('${b.hex}', [${b.center[0]}, ${b.center[1]}])">
        <div style="min-width:0;flex:1">
          <div style="font-weight:700">#${i + 1} ${b.hex.substring(0, 8)}...</div>
          <div style="font-size:9.5px;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${(b.orders || 0).toLocaleString()} orders &bull; ${(b.slow || 0).toLocaleString()} HA${thresh} &bull; ${b.mean ? b.mean.toFixed(1) : 0}m avg</div>
        </div>
        <div style="font-weight:800;font-size:12.5px;color:#dc2626;margin-left:8px;flex-shrink:0" title="${sharePct.toFixed(1)}% share of whole city HA${thresh} orders">${sharePct.toFixed(1)}%</div>
      </div>
    `;
  }).join('');
}

window.flyToHexagon = function(hexId, center) {
  map.flyTo(center, 14, { duration: 1.2 });
  const found = state.polygons.find(p => p.h.hex === hexId);
  if (found) {
    selectSingleHexagon(found.h, found.polygon);
  }
};

// Citywide Performance Report Modal
function openCityModal() {
  if (!state.data) return;
  const kpis = state.data.kpis;
  const city = state.city;

  document.getElementById('cityModalSubtitle').textContent =
    `Full city analysis for ${city.toUpperCase()} (${state.startDate} to ${state.endDate}) &bull; ${state.selectedDates.length} days active`;

  document.getElementById('modalCityHaPct').textContent = `${kpis.overall_ha_pct.toFixed(1)}%`;
  document.getElementById('modalCityTotalOrders').textContent = kpis.total_orders.toLocaleString();
  const modalSlow = document.getElementById('modalCitySlowOrders');
  if (modalSlow) {
    modalSlow.textContent = `${(kpis.ha30_count || kpis.total_slow || 0).toLocaleString()} (of ${kpis.total_orders.toLocaleString()})`;
  }

  document.getElementById('modalCityP50').textContent = `${kpis.p50_duration || 0} min`;
  document.getElementById('modalCityMean').textContent = `${kpis.overall_mean_duration.toFixed(1)} min`;
  document.getElementById('modalCityP90').textContent = `${kpis.p90_duration || 0} min`;
  document.getElementById('modalCityP95').textContent = `${kpis.p95_duration || 0} min`;

  const modalAvgVendors = document.getElementById('modalCityAvgVendorsPerBiker');
  if (modalAvgVendors) {
    const rawVal = kpis.avg_vendors_per_biker !== undefined ? kpis.avg_vendors_per_biker : null;
    const numVal = Number(rawVal);
    modalAvgVendors.textContent = (!isNaN(numVal) && numVal > 0) ? `${numVal.toFixed(1)} vendors` : '-';
  }

  const modalAvgFare = document.getElementById('modalCityAvgFare');
  if (modalAvgFare) {
    const rawFare = kpis.avg_biker_fare !== undefined ? kpis.avg_biker_fare : 0;
    modalAvgFare.textContent = `${formatFareFull(rawFare)} Rial`;
  }
  const modalAvgInc = document.getElementById('modalCityAvgIncentive');
  if (modalAvgInc) {
    const rawInc = kpis.avg_incentive !== undefined ? kpis.avg_incentive : 0;
    modalAvgInc.textContent = `+${formatFareFull(rawInc)} Rial`;
  }
  const modalAvgSurge = document.getElementById('modalCityAvgSurge');
  if (modalAvgSurge) {
    const rawSurge = (kpis && (kpis.avg_surge !== undefined ? kpis.avg_surge : kpis.avg_surge_amount)) || 0;
    modalAvgSurge.textContent = `+${formatFareFull(rawSurge)} Rial`;
  }

  // Daily Table
  const tbody = document.getElementById('modalDailyTableBody');
  if (state.dailyStats && state.dailyStats.length > 0) {
    tbody.innerHTML = state.dailyStats.map(d => {
      const isSelected = state.selectedDates.includes(d.date);
      const rowStyle = isSelected ? '' : 'opacity:0.4;background:#f8fafc';
      const color = d.pct > 35 ? '#dc2626' : d.pct > 20 ? '#d97706' : '#16a34a';
      const rawAvg = d.avg_vendors_per_biker !== undefined ? d.avg_vendors_per_biker : null;
      const numAvg = Number(rawAvg);
      const avgStr = (!isNaN(numAvg) && numAvg > 0) ? numAvg.toFixed(1) : '-';
      const fareStr = d.avg_fare ? `${formatFareFull(d.avg_fare)}` : '-';
      const incStr = d.avg_incentive ? `+${formatFareFull(d.avg_incentive)}` : '-';
      const rawSurge = d.avg_surge !== undefined ? d.avg_surge : 0;
      const surgeStr = rawSurge ? `+${formatFareFull(rawSurge)}` : '-';
      return `
        <tr style="${rowStyle};border-bottom:1px solid #f1f5f9">
          <td style="padding:5px 8px;font-weight:600">${d.label} ${isSelected ? '' : '<span style="font-size:9px;color:#94a3b8">(excluded)</span>'}</td>
          <td style="padding:5px 8px">${d.orders.toLocaleString()}</td>
          <td style="padding:5px 8px;color:#dc2626">${(d.ha30_count !== undefined ? d.ha30_count : (d.slow || 0)).toLocaleString()}</td>
          <td style="padding:5px 8px;font-weight:700;color:${color}">${d.pct.toFixed(1)}%</td>
          <td style="padding:5px 8px">${d.mean.toFixed(1)} min</td>
          <td style="padding:5px 8px;font-weight:600;color:#2563eb">${avgStr}</td>
          <td style="padding:5px 8px;font-weight:600;color:#0f172a">${fareStr}</td>
          <td style="padding:5px 8px;font-weight:600;color:#059669">${incStr}</td>
          <td style="padding:5px 8px;font-weight:600;color:#d97706">${surgeStr}</td>
        </tr>
      `;
    }).join('');
  } else {
    tbody.innerHTML = '<tr><td colspan="9" style="padding:8px;text-align:center;color:#94a3b8">No daily records available</td></tr>';
  }

  document.getElementById('citywideModal').classList.add('open');
}

function closeCityModal() {
  document.getElementById('citywideModal').classList.remove('open');
}

// Export Standalone HTML
function exportStandaloneHtml() {
  const params = new URLSearchParams({
    city: state.city,
    threshold: state.threshold,
    min_orders: state.minOrders,
    customer_id: state.customerId,
    start_date: state.startDate,
    end_date: state.endDate,
    shift: state.shift || 'all',
  });
  if (state.selectedDates.length > 0) {
    params.append('dates', state.selectedDates.join(','));
  }
  window.open(`/api/export-html?${params.toString()}`, '_blank');
}

// Show/Hide Circle Loading Spinner
function showLoading(show, message = 'Loading...') {
  const el = document.getElementById('loadingIndicator');
  const txt = document.getElementById('loadingText');
  if (show) {
    txt.textContent = message;
    el.classList.add('show');
  } else {
    el.classList.remove('show');
  }
}

// ==========================================================================
// Zone-Based Incentive Plan Results & Evaluation Tab
// ==========================================================================
let currentIncentiveData = null;
let currentHexFilter = 'all';
let currentIncMapMode = 'total'; // 'total' | 'experiment' | 'control' | 'dominance'
let currentIncMapResFilter = 'all'; // 'all' | '8' | '7' etc.
let showIncMapLabels = true;
let incPlanMap = null;
let incPlanHexLayer = null;
let incPlanBorderLayer = null;
let incPlanLabelLayer = null;

// Global Tab Switching function
let switchMainTab = function(tabName) {};

function setupIncentivePlanTab() {
  const tabBtnHexMap = document.getElementById('tabBtnHexMap');
  const tabBtnIncentivePlan = document.getElementById('tabBtnIncentivePlan');
  const hexmapView = document.getElementById('hexmapView');
  const incentivePlanView = document.getElementById('incentivePlanView');

  if (!tabBtnHexMap || !tabBtnIncentivePlan || !hexmapView || !incentivePlanView) return;

  switchMainTab = function(tabName) {
    if (tabName === 'hexmap') {
      tabBtnHexMap.classList.add('active');
      tabBtnIncentivePlan.classList.remove('active');
      hexmapView.classList.add('active');
      hexmapView.style.display = 'flex';
      incentivePlanView.classList.remove('active');
      incentivePlanView.style.display = 'none';

      const topPill = document.getElementById('cacheStatusPill');
      const topPillText = document.getElementById('cacheStatusText');
      if (topPill && topPillText && typeof updateCacheStatusUI === 'function') {
        updateCacheStatusUI({ data_source: 'Cached (0ms)' });
      }

      setTimeout(() => { if (map) map.invalidateSize(); }, 60);
      setTimeout(() => { if (map) map.invalidateSize(); }, 300);
    } else {
      tabBtnIncentivePlan.classList.add('active');
      tabBtnHexMap.classList.remove('active');
      hexmapView.classList.remove('active');
      hexmapView.style.display = 'none';
      incentivePlanView.classList.add('active');
      incentivePlanView.style.display = 'block';

      // Update top bar cache indicator to reflect uncached direct DB mode
      const topPill = document.getElementById('cacheStatusPill');
      const topPillText = document.getElementById('cacheStatusText');
      if (topPill && topPillText) {
        topPill.className = 'cache-status-pill fetching';
        topPillText.textContent = '⚡ Direct DB (No Cache)';
        topPill.title = 'Incentive Plan evaluation directly queries the database without memory or disk caching.';
      }

      // Sync city from state if available
      const cityInput = document.getElementById('incPlanCity');
      if (cityInput && state.city) {
        cityInput.value = state.city;
      }

      // Update current map selected cells count
      const mapSelCount = state.selectedHexes.size || (state.singleSelectedHex ? 1 : 0);
      const countEl = document.getElementById('incMapSelectionCount');
      if (countEl) countEl.textContent = mapSelCount;

      // Keep selected date if already chosen, otherwise default to today
      if (typeof setIncEvaluationDate === 'function') {
        const curDate = (incCalState && incCalState.selectedDate) || (hiddenDateInp && hiddenDateInp.value);
        if (!curDate) {
          const todayStr = new Date().toISOString().split('T')[0];
          setIncEvaluationDate(todayStr);
        }
      }

      setTimeout(() => { if (incPlanMap) incPlanMap.invalidateSize(); }, 60);
      setTimeout(() => { if (incPlanMap) incPlanMap.invalidateSize(); }, 300);
    }
  };

  tabBtnHexMap.addEventListener('click', () => switchMainTab('hexmap'));
  tabBtnIncentivePlan.addEventListener('click', () => switchMainTab('incentivePlan'));

  // Single-Day Evaluation Date Visual Calendar State & Logic (Default: Today)
  const todayDateStr = new Date().toISOString().split('T')[0];
  const now = new Date();
  const incCalState = {
    selectedDate: todayDateStr,
    viewYear: now.getFullYear(),
    viewMonth: now.getMonth(), // 0-indexed
  };

  const hiddenDateInp = document.getElementById('incPlanDate');
  const dateDisplay = document.getElementById('incSelectedDateDisplay');
  const dateBadge = document.getElementById('incSelectedDateBadge');
  const monthTitle = document.getElementById('incCalMonthTitle');
  const daysGrid = document.getElementById('incCalDaysGrid');
  const prevMonthBtn = document.getElementById('btnIncCalPrevMonth');
  const nextMonthBtn = document.getElementById('btnIncCalNextMonth');

  const btnToday = document.getElementById('btnIncDateToday');
  const btnYesterday = document.getElementById('btnIncDateYesterday');
  const btnNov05 = document.getElementById('btnIncDateNov05');

  const calMonthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];

  function setIncEvaluationDate(dateStr) {
    if (!dateStr) return;
    incCalState.selectedDate = dateStr;
    if (hiddenDateInp) hiddenDateInp.value = dateStr;

    // View year and month sync
    const parts = dateStr.split('-');
    if (parts.length === 3) {
      incCalState.viewYear = parseInt(parts[0], 10);
      incCalState.viewMonth = parseInt(parts[1], 10) - 1;
    }

    // Format display label
    const todayStr = new Date().toISOString().split('T')[0];
    const yestStr = new Date(Date.now() - 86400000).toISOString().split('T')[0];

    let label = formatDateReadable(dateStr);
    let badgeText = 'Selected';

    if (dateStr === todayStr) {
      label = `Today (${formatDateReadable(dateStr)}) [${dateStr}]`;
      badgeText = 'Today';
    } else if (dateStr === yestStr) {
      label = `Yesterday (${formatDateReadable(dateStr)}) [${dateStr}]`;
      badgeText = 'Yesterday';
    } else if (dateStr === '2026-11-05') {
      label = 'Nov 05, 2026 (Dataset) [2026-11-05]';
      badgeText = 'Dataset';
    } else {
      label = `${formatDateReadable(dateStr)} [${dateStr}]`;
    }

    if (dateDisplay) dateDisplay.textContent = label;
    if (dateBadge) dateBadge.textContent = badgeText;

    // Update preset chip active states
    if (btnToday) btnToday.classList.toggle('active', dateStr === todayStr);
    if (btnYesterday) btnYesterday.classList.toggle('active', dateStr === yestStr);
    if (btnNov05) btnNov05.classList.toggle('active', dateStr === '2026-11-05');

    renderIncCalendarGrid();
  }

  function renderIncCalendarGrid() {
    if (!daysGrid || !monthTitle) return;

    monthTitle.textContent = `${calMonthNames[incCalState.viewMonth]} ${incCalState.viewYear}`;
    daysGrid.innerHTML = '';

    const year = incCalState.viewYear;
    const month = incCalState.viewMonth;

    // First day of month (0 = Sun, 1 = Mon, ..., 6 = Sat)
    const firstDay = new Date(year, month, 1).getDay();
    // ISO start on Monday (0 = Mon, ..., 6 = Sun)
    const startOffset = (firstDay + 6) % 7;

    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const daysInPrevMonth = new Date(year, month, 0).getDate();

    const todayStr = new Date().toISOString().split('T')[0];
    const datasetDates = new Set([
      '2026-10-22', '2026-10-23', '2026-10-24', '2026-10-25', '2026-10-26',
      '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31',
      '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05'
    ]);

    // Prev month padding days
    for (let i = startOffset - 1; i >= 0; i--) {
      const dNum = daysInPrevMonth - i;
      const prevM = month === 0 ? 11 : month - 1;
      const prevY = month === 0 ? year - 1 : year;
      const dStr = `${prevY}-${String(prevM + 1).padStart(2, '0')}-${String(dNum).padStart(2, '0')}`;
      const cell = createIncCalDayCell(dNum, dStr, true);
      daysGrid.appendChild(cell);
    }

    // Current month days
    for (let d = 1; d <= daysInMonth; d++) {
      const dStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const isSelected = (dStr === incCalState.selectedDate);
      const isToday = (dStr === todayStr);
      const inDataset = datasetDates.has(dStr);

      const cell = createIncCalDayCell(d, dStr, false, isSelected, isToday, inDataset);
      daysGrid.appendChild(cell);
    }

    // Next month padding days to round up to complete weeks (multiple of 7)
    const totalRendered = startOffset + daysInMonth;
    const remaining = (7 - (totalRendered % 7)) % 7;
    for (let j = 1; j <= remaining; j++) {
      const nextM = month === 11 ? 0 : month + 1;
      const nextY = month === 11 ? year + 1 : year;
      const dStr = `${nextY}-${String(nextM + 1).padStart(2, '0')}-${String(j).padStart(2, '0')}`;
      const cell = createIncCalDayCell(j, dStr, true);
      daysGrid.appendChild(cell);
    }
  }

  function createIncCalDayCell(dayNum, dateStr, isOtherMonth = false, isSelected = false, isToday = false, inDataset = false) {
    const el = document.createElement('div');
    el.className = 'inc-cal-day';
    el.textContent = dayNum;

    if (isOtherMonth) el.classList.add('other-month');
    if (isSelected) el.classList.add('selected');
    if (isToday) el.classList.add('today-marker');
    if (inDataset) el.classList.add('in-dataset');

    el.setAttribute('title', dateStr + (inDataset ? ' (Dataset available)' : ''));

    el.addEventListener('click', (e) => {
      e.stopPropagation();
      setIncEvaluationDate(dateStr);
    });

    return el;
  }

  if (prevMonthBtn) {
    prevMonthBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      incCalState.viewMonth--;
      if (incCalState.viewMonth < 0) {
        incCalState.viewMonth = 11;
        incCalState.viewYear--;
      }
      renderIncCalendarGrid();
    });
  }

  if (nextMonthBtn) {
    nextMonthBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      incCalState.viewMonth++;
      if (incCalState.viewMonth > 11) {
        incCalState.viewMonth = 0;
        incCalState.viewYear++;
      }
      renderIncCalendarGrid();
    });
  }

  if (btnToday) {
    btnToday.addEventListener('click', () => {
      setIncEvaluationDate(new Date().toISOString().split('T')[0]);
    });
  }
  if (btnYesterday) {
    btnYesterday.addEventListener('click', () => {
      const yest = new Date(Date.now() - 86400000);
      setIncEvaluationDate(yest.toISOString().split('T')[0]);
    });
  }
  if (btnNov05) {
    btnNov05.addEventListener('click', () => {
      setIncEvaluationDate('2026-11-05');
    });
  }

  // Initial render of the single-day calendar with today as default
  setIncEvaluationDate(todayDateStr);

  // CSV File Uploads with strict column validation (requires hex_id for hexes, biker_id for bikers)
  function wireCsvUpload(buttonId, fileInputId, textareaId, countBadgeId, statusId, type) {
    const btn = document.getElementById(buttonId);
    const fileInput = document.getElementById(fileInputId);
    const textarea = document.getElementById(textareaId);
    const badge = document.getElementById(countBadgeId);
    const statusEl = document.getElementById(statusId);

    if (!btn || !fileInput || !textarea) return;

    btn.addEventListener('click', () => {
      fileInput.value = '';
      fileInput.click();
    });

    fileInput.addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = (evt) => {
        const text = (evt.target.result || '').trim();
        if (!text) {
          showIncentiveErrorAlert(
            'Empty CSV File',
            `The selected file "${file.name}" is empty.`,
            'Please select a CSV file containing rows.'
          );
          showIncentiveToast(`File "${file.name}" is empty`, 'error');
          return;
        }

        const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
        if (lines.length === 0) {
          showIncentiveErrorAlert('Empty CSV File', `The file "${file.name}" contains no data rows.`);
          showIncentiveToast(`File "${file.name}" has no data`, 'error');
          return;
        }

        const headerLine = lines[0];
        const rawCols = headerLine.split(/[,;\t]/).map(c => c.trim().replace(/^["']|["']$/g, ''));
        const cleanCols = rawCols.map(c => c.toLowerCase().replace(/[\s\-_]+/g, '_'));

        if (type === 'hex') {
          const validHexAliases = ['hex_id', 'hex', 'hexagon', 'h3_index', 'h3', 'cell_id', 'cell'];
          const matched = cleanCols.some(c => validHexAliases.includes(c) || c.includes('hex_id') || c.startsWith('hex'));

          if (!matched) {
            // Check if first row is already raw H3 string (no header)
            const firstVal = rawCols[0].toLowerCase();
            const isRawH3 = firstVal.length >= 12 && /^[0-9a-f]+$/.test(firstVal);

            if (!isRawH3) {
              fileInput.value = '';
              textarea.classList.add('input-error');
              if (statusEl) {
                statusEl.className = 'inc-upload-status invalid';
                statusEl.textContent = `❌ Missing 'hex_id' column in "${file.name}"`;
                statusEl.style.display = 'inline-flex';
              }
              showIncentiveErrorAlert(
                'Invalid Hexagons CSV: Missing "hex_id" Column',
                `The uploaded file "${file.name}" does not contain a "hex_id" column. Found header columns: [${rawCols.slice(0, 8).join(', ')}].`,
                `Please upload a CSV file with a <code>hex_id</code> column header (e.g. <code>hex_id,resolution,latitude,longitude,city</code>).`
              );
              showIncentiveToast(`Invalid CSV: Missing "hex_id" in ${file.name}`, 'error');
              return;
            }
          }

          // Valid hex file
          textarea.classList.remove('input-error');
          textarea.value = text;
          hideIncentiveErrorAlert();
          updateBadge();
          const cellCount = Math.max(0, cleanCols.some(c => validHexAliases.includes(c)) ? lines.length - 1 : lines.length);
          if (statusEl) {
            statusEl.className = 'inc-upload-status valid';
            statusEl.textContent = `✓ 'hex_id' verified (${cellCount} hexagons from ${file.name})`;
            statusEl.style.display = 'inline-flex';
          }
          showIncentiveToast(`Uploaded "${file.name}" (${cellCount} hexagons, 'hex_id' verified)`, 'success');

        } else if (type === 'biker') {
          const validBikerAliases = [
            'biker_id', 'biker_request_id', 'biker', 'driver_id', 'rider_id',
            'courier_id', 'driver', 'courier', 'rider', 'biker_req_id', 'request_id'
          ];
          const matched = cleanCols.some(c => validBikerAliases.includes(c) || c.includes('biker_id') || c.includes('biker'));

          if (!matched) {
            // Check if first row is already raw integer ID (no header)
            const firstVal = rawCols[0].trim();
            const isRawId = /^\d+$/.test(firstVal) && rawCols.length === 1;

            if (!isRawId) {
              fileInput.value = '';
              textarea.classList.add('input-error');
              if (statusEl) {
                statusEl.className = 'inc-upload-status invalid';
                statusEl.textContent = `❌ Missing 'biker_id' column in "${file.name}"`;
                statusEl.style.display = 'inline-flex';
              }
              showIncentiveErrorAlert(
                'Invalid Bikers CSV: Missing "biker_id" Column',
                `The uploaded file "${file.name}" does not contain a "biker_id" column. Found header columns: [${rawCols.slice(0, 8).join(', ')}].`,
                `Please upload a CSV file with a <code>biker_id</code> column header (e.g. <code>biker_id,total_rides</code>).`
              );
              showIncentiveToast(`Invalid CSV: Missing "biker_id" in ${file.name}`, 'error');
              return;
            }
          }

          // Valid biker file
          textarea.classList.remove('input-error');
          textarea.value = text;
          hideIncentiveErrorAlert();
          updateBadge();
          const bikerCount = Math.max(0, cleanCols.some(c => validBikerAliases.includes(c)) ? lines.length - 1 : lines.length);
          if (statusEl) {
            statusEl.className = 'inc-upload-status valid';
            statusEl.textContent = `✓ 'biker_id' verified (${bikerCount} bikers from ${file.name})`;
            statusEl.style.display = 'inline-flex';
          }
          showIncentiveToast(`Uploaded "${file.name}" (${bikerCount} bikers, 'biker_id' verified)`, 'success');
        }
      };
      reader.readAsText(file);
    });

    function updateBadge() {
      if (!badge) return;
      const val = textarea.value.trim();
      if (!val) {
        badge.textContent = type === 'hex' ? '0 cells' : (buttonId === 'btnUploadAllCsv' ? 'Auto' : '0 bikers');
        if (statusEl) statusEl.style.display = 'none';
        return;
      }
      const lines = val.split('\n').filter(l => l.trim().length > 0);
      const hasHeader = lines[0].toLowerCase().includes('id') || lines[0].toLowerCase().includes('hex') || lines[0].toLowerCase().includes('biker');
      const count = Math.max(0, hasHeader ? lines.length - 1 : lines.length);
      badge.textContent = type === 'hex' ? `${count} cells` : `${count} bikers`;
    }

    textarea.addEventListener('input', () => {
      textarea.classList.remove('input-error');
      if (statusEl) statusEl.style.display = 'none';
      updateBadge();
    });
  }

  wireCsvUpload('btnUploadHexCsv', 'fileHexCsvInput', 'incHexagonsInput', 'incHexCountBadge', 'incHexValidationStatus', 'hex');
  wireCsvUpload('btnUploadExpCsv', 'fileExpCsvInput', 'incExpBikersInput', 'incExpCountBadge', 'incExpValidationStatus', 'biker');
  wireCsvUpload('btnUploadAllCsv', 'fileAllCsvInput', 'incAllBikersInput', 'incCtrlCountBadge', 'incAllValidationStatus', 'biker');

  // Wire Error Alert Dismiss & Retry Buttons
  const btnDismissErr = document.getElementById('btnDismissIncDbError');
  if (btnDismissErr) {
    btnDismissErr.addEventListener('click', hideIncentiveErrorAlert);
  }
  const btnRetryDb = document.getElementById('btnRetryIncDbQuery');
  if (btnRetryDb) {
    btnRetryDb.addEventListener('click', () => runIncentivePlanEvaluation(true));
  }

  // "Use Current Map Selection" button
  const btnImportMap = document.getElementById('btnImportMapHexagons');
  if (btnImportMap) {
    btnImportMap.addEventListener('click', () => {
      let hexList = [];
      if (state.selectedHexes && state.selectedHexes.size > 0) {
        hexList = Array.from(state.selectedHexes.values()).map(it => it.h);
      } else if (state.singleSelectedHex && state.singleSelectedHex.h) {
        hexList = [state.singleSelectedHex.h];
      }

      if (hexList.length === 0) {
        alert('No hexagons are currently selected on the map. Select cells on the HexMap Dashboard tab or paste/upload a hexagon CSV here.');
        return;
      }

      const csvLines = ['hex_id,resolution,latitude,longitude,city'];
      hexList.forEach(h => {
        const r = (h.ring && h.ring[0]) ? h.ring[0] : [0, 0];
        csvLines.push(`${h.hex},${state.currentRes || 8},${r[0]},${r[1]},${state.city || 'isfahan'}`);
      });

      const txt = document.getElementById('incHexagonsInput');
      txt.value = csvLines.join('\n');
      txt.classList.remove('input-error');
      hideIncentiveErrorAlert();
      const badge = document.getElementById('incHexCountBadge');
      if (badge) badge.textContent = `${hexList.length} cells`;
      const statusEl = document.getElementById('incHexValidationStatus');
      if (statusEl) {
        statusEl.className = 'inc-upload-status valid';
        statusEl.textContent = `✓ 'hex_id' verified (${hexList.length} cells from map selection)`;
        statusEl.style.display = 'inline-flex';
      }
    });
  }

  // Run & Refresh Evaluation Buttons
  const btnRun = document.getElementById('btnRunIncentiveEvaluation');
  if (btnRun) {
    btnRun.addEventListener('click', () => runIncentivePlanEvaluation(false));
  }
  const btnRefresh = document.getElementById('btnRefreshIncentiveEvaluation');
  if (btnRefresh) {
    btnRefresh.addEventListener('click', () => runIncentivePlanEvaluation(true));
  }
  const btnHeaderRefresh = document.getElementById('btnHeaderRefreshIncentive');
  if (btnHeaderRefresh) {
    btnHeaderRefresh.addEventListener('click', () => runIncentivePlanEvaluation(true));
  }
  const btnMatrixRefresh = document.getElementById('btnMatrixRefreshIncentive');
  if (btnMatrixRefresh) {
    btnMatrixRefresh.addEventListener('click', () => runIncentivePlanEvaluation(true));
  }

  // Hexagon filter chips
  const hexFilterChips = document.querySelectorAll('.inc-filter-chip');
  hexFilterChips.forEach(chip => {
    chip.addEventListener('click', () => {
      hexFilterChips.forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      currentHexFilter = chip.dataset.hexFilter || 'all';
      renderIncentiveHexagonsTable(currentHexFilter);
      if (currentIncentiveData) {
        renderIncentiveMap(currentIncentiveData, currentHexFilter);
      }
    });
  });

  // Biker search & filter controls
  const bikerSearch = document.getElementById('incBikerSearchInput');
  const bikerFilter = document.getElementById('incBikerGroupFilter');
  if (bikerSearch) bikerSearch.addEventListener('input', () => renderIncentiveBikersTable());
  if (bikerFilter) bikerFilter.addEventListener('change', () => renderIncentiveBikersTable());

  // Export buttons
  const btnExportAll = document.getElementById('btnExportIncentiveCsv');
  const btnExportBikers = document.getElementById('btnExportIncBikersCsv');
  if (btnExportAll) btnExportAll.addEventListener('click', exportIncentiveEvaluationCsv);
  if (btnExportBikers) btnExportBikers.addEventListener('click', exportIncentiveBikersCsv);
}

function showIncentiveErrorAlert(title, message, helpText) {
  const alertEl = document.getElementById('incDbErrorAlert');
  if (!alertEl) return;
  const titleEl = document.getElementById('incDbErrorTitle');
  const msgEl = document.getElementById('incDbErrorMessage');
  const helpEl = document.getElementById('incDbErrorHelp');

  if (titleEl) titleEl.textContent = title || 'Database Error';
  if (msgEl) msgEl.textContent = message || 'An error occurred while connecting to the database.';
  if (helpEl) {
    if (helpText) {
      helpEl.innerHTML = helpText;
      helpEl.style.display = 'block';
    } else {
      helpEl.style.display = 'none';
    }
  }
  alertEl.style.display = 'flex';
  alertEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function hideIncentiveErrorAlert() {
  const alertEl = document.getElementById('incDbErrorAlert');
  if (alertEl) alertEl.style.display = 'none';
}

async function runIncentivePlanEvaluation(isRefresh = false) {
  const city = (document.getElementById('incPlanCity').value || state.city || 'isfahan').trim().toLowerCase();
  const date = document.getElementById('incPlanDate').value;
  const hexCsv = document.getElementById('incHexagonsInput').value.trim();
  const expCsv = document.getElementById('incExpBikersInput').value.trim();
  const allCsv = document.getElementById('incAllBikersInput').value.trim();

  const spinner = document.getElementById('incEvalSpinner');
  const spinnerText = document.getElementById('incEvalSpinnerText');
  const btnRun = document.getElementById('btnRunIncentiveEvaluation');
  const btnRefresh = document.getElementById('btnRefreshIncentiveEvaluation');
  const btnHeaderRefresh = document.getElementById('btnHeaderRefreshIncentive');
  const btnMatrixRefresh = document.getElementById('btnMatrixRefreshIncentive');
  const resultsArea = document.getElementById('incResultsArea');
  const refreshBadge = document.getElementById('incRefreshTimestampBadge');

  if (!date) {
    showIncentiveErrorAlert('Missing Evaluation Date', 'Please select an evaluation date before running the evaluation.');
    showIncentiveToast('Please select an evaluation date', 'error');
    return;
  }
  if (!hexCsv) {
    showIncentiveErrorAlert('Missing Hexagons Input', 'Please upload or paste the target incentive zone hexagons CSV (or click "Use Map Cells").');
    showIncentiveToast('Please provide target hexagons CSV', 'error');
    return;
  }
  if (!expCsv) {
    showIncentiveErrorAlert('Missing Experiment Bikers', 'Please upload or paste the Experiment Group bikers CSV.');
    showIncentiveToast('Please provide Experiment Group bikers CSV', 'error');
    return;
  }

  // Pre-validate hexagons input contains hex_id column
  const hexLines = hexCsv.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
  if (hexLines.length > 0) {
    const rawCols = hexLines[0].split(/[,;\t]/).map(c => c.trim().replace(/^["']|["']$/g, ''));
    const cleanCols = rawCols.map(c => c.toLowerCase().replace(/[\s\-_]+/g, '_'));
    const isFirstRawHex = /^[0-9a-f]{12,16}$/i.test(rawCols[0]);
    if (!isFirstRawHex) {
      const validHexAliases = ['hex_id', 'hex', 'hexagon', 'h3_index', 'h3', 'cell_id', 'cell'];
      const hasHex = cleanCols.some(c => validHexAliases.includes(c) || c.includes('hex_id') || c.startsWith('hex'));
      if (!hasHex) {
        showIncentiveErrorAlert(
          'Invalid Hexagons Input: Missing "hex_id" Column',
          `The Hexagons CSV must contain a "hex_id" column. Found header columns: [${rawCols.slice(0, 8).join(', ')}].`,
          'Please ensure your CSV includes a <code>hex_id</code> header column (e.g. <code>hex_id,resolution,...</code>).'
        );
        showIncentiveToast('Missing "hex_id" column in Hexagons CSV', 'error');
        return;
      }
    }
  }

  // Pre-validate experiment bikers input contains biker_id column
  const expLines = expCsv.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
  if (expLines.length > 0) {
    const rawCols = expLines[0].split(/[,;\t]/).map(c => c.trim().replace(/^["']|["']$/g, ''));
    const cleanCols = rawCols.map(c => c.toLowerCase().replace(/[\s\-_]+/g, '_'));
    const isFirstRawId = /^\d+$/.test(rawCols[0]) && rawCols.length === 1;
    if (!isFirstRawId) {
      const validBikerAliases = [
        'biker_id', 'biker_request_id', 'biker', 'driver_id', 'rider_id',
        'courier_id', 'driver', 'courier', 'rider', 'biker_req_id', 'request_id'
      ];
      const hasBiker = cleanCols.some(c => validBikerAliases.includes(c) || c.includes('biker_id') || c.includes('biker'));
      if (!hasBiker) {
        showIncentiveErrorAlert(
          'Invalid Bikers Input: Missing "biker_id" Column',
          `The Experiment Group bikers CSV must contain a "biker_id" column. Found header columns: [${rawCols.slice(0, 8).join(', ')}].`,
          'Please ensure your CSV includes a <code>biker_id</code> header column (e.g. <code>biker_id,total_rides</code>).'
        );
        showIncentiveToast('Missing "biker_id" column in Bikers CSV', 'error');
        return;
      }
    }
  }

  // Pre-validate all bikers input contains biker_id column (if provided)
  if (allCsv) {
    const allLines = allCsv.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
    if (allLines.length > 0) {
      const rawCols = allLines[0].split(/[,;\t]/).map(c => c.trim().replace(/^["']|["']$/g, ''));
      const cleanCols = rawCols.map(c => c.toLowerCase().replace(/[\s\-_]+/g, '_'));
      const isFirstRawId = /^\d+$/.test(rawCols[0]) && rawCols.length === 1;
      if (!isFirstRawId) {
        const validBikerAliases = [
          'biker_id', 'biker_request_id', 'biker', 'driver_id', 'rider_id',
          'courier_id', 'driver', 'courier', 'rider', 'biker_req_id', 'request_id'
        ];
        const hasBiker = cleanCols.some(c => validBikerAliases.includes(c) || c.includes('biker_id') || c.includes('biker'));
        if (!hasBiker) {
          showIncentiveErrorAlert(
            'Invalid Control Bikers Input: Missing "biker_id" Column',
            `The All Bikers / Control CSV must contain a "biker_id" column. Found header columns: [${rawCols.slice(0, 8).join(', ')}].`,
            'Please ensure your CSV includes a <code>biker_id</code> header column.'
          );
          showIncentiveToast('Missing "biker_id" column in All Bikers CSV', 'error');
          return;
        }
      }
    }
  }

  hideIncentiveErrorAlert();

  if (spinnerText) {
    spinnerText.textContent = isRefresh
      ? 'Querying ClickHouse database directly (no cache) & re-calculating...'
      : 'Processing rides and computing group statistics...';
  }
  if (spinner) spinner.style.display = 'inline-flex';
  if (btnRun) btnRun.disabled = true;
  if (btnRefresh) btnRefresh.disabled = true;
  if (btnHeaderRefresh) btnHeaderRefresh.disabled = true;

  const sourceBadge = document.getElementById('incDbSourceBadge');
  const matrixTableWrap = document.querySelector('.inc-table-responsive');

  if (btnMatrixRefresh) {
    btnMatrixRefresh.disabled = true;
    if (isRefresh) {
      btnMatrixRefresh.innerHTML = `
        <svg class="days-circle-spin" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="2" x2="12" y2="6"></line><line x1="12" y1="18" x2="12" y2="22"></line><line x1="4.93" y1="4.93" x2="7.76" y2="7.76"></line><line x1="16.24" y1="16.24" x2="19.07" y2="19.07"></line><line x1="2" y1="12" x2="6" y2="12"></line><line x1="18" y1="12" x2="22" y2="12"></line><line x1="4.93" y1="19.07" x2="7.76" y2="16.24"></line><line x1="16.24" y1="7.76" x2="19.07" y2="4.93"></line></svg>
        <span>Querying DB...</span>
      `;
    }
  }

  if (isRefresh) {
    if (sourceBadge) {
      sourceBadge.innerHTML = `<span class="days-circle-spin" style="display:inline-block;width:10px;height:10px;margin-right:4px"></span> Querying ClickHouse live without cache...`;
      sourceBadge.style.background = '#fef3c7';
      sourceBadge.style.color = '#92400e';
      sourceBadge.style.borderColor = '#fde68a';
    }
    if (matrixTableWrap) {
      matrixTableWrap.style.opacity = '0.5';
      matrixTableWrap.style.transition = 'opacity 0.2s';
    }
  }

  try {
    const res = await fetch(`/api/incentive-plan/evaluate?_ts=${Date.now()}`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
      },
      body: JSON.stringify({
        city: city,
        date: date,
        hexagons_csv: hexCsv,
        experiment_bikers_csv: expCsv,
        all_bikers_csv: allCsv || null,
        shift: 'all',
        layer: 'source', // Always evaluate rides originating with pickup source in target hexagons
        customer_id: 2,
        status: 'DELIVERED',
        use_cache: false,
        force_refresh: true,
        _ts: Date.now(),
      })
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const errorMsg = err.detail || `Server error (${res.status})`;
      throw new Error(errorMsg);
    }

    const data = await res.json();
    currentIncentiveData = data;

    renderIncentiveEvaluationResults(data);
    if (resultsArea) {
      resultsArea.style.display = 'block';
      if (!isRefresh) {
        resultsArea.scrollIntoView({ behavior: 'smooth' });
      }
    }
    const btnExp = document.getElementById('btnExportIncentiveCsv');
    if (btnExp) btnExp.style.display = 'inline-flex';
    if (btnHeaderRefresh) btnHeaderRefresh.style.display = 'inline-flex';

    // Show refreshed timestamp
    const nowTime = new Date().toLocaleTimeString();
    if (refreshBadge) {
      refreshBadge.style.display = 'inline-flex';
      const orderTsSuffix = data.last_created_at ? ` (Latest DB Order: ${data.last_created_at})` : '';
      refreshBadge.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2.5"><polyline points="20 6 9 17 4 12"></polyline></svg> Refreshed live from DB at ${nowTime}${orderTsSuffix}`;
    }

    // Populate Top Freshness & Verification Banner
    const elBannerDate = document.getElementById('incBannerDate');
    const elBannerLatest = document.getElementById('incBannerLatestCreatedAt');
    const elBannerRefreshed = document.getElementById('incBannerRefreshedAt');

    if (elBannerDate) {
      elBannerDate.textContent = data.date || date || '--';
    }
    const elBannerShift = document.getElementById('incBannerShift');
    if (elBannerShift) {
      elBannerShift.textContent = (data.shift && data.shift.label) ? data.shift.label : 'All Day';
    }
    if (elBannerLatest) {
      elBannerLatest.textContent = data.last_created_at || 'No orders recorded in DB on this calendar date';
    }
    if (elBannerRefreshed) {
      elBannerRefreshed.textContent = `Refreshed at ${nowTime}`;
    }

    if (sourceBadge) {
      const srcText = data.data_source || 'ClickHouse Live Uncached';
      const dbOrderTag = data.last_created_at
        ? ` • <span style="font-weight:700;color:#1e3a8a;">Latest DB Order: ${data.last_created_at}</span>`
        : ' • <span style="color:#64748b;font-weight:500;">No DB orders on this date</span>';
      sourceBadge.innerHTML = `⚡ ${srcText}${dbOrderTag} • <b style="color:${isRefresh ? '#15803d' : '#0369a1'}">Refreshed ${nowTime}</b>`;
      sourceBadge.style.background = isRefresh ? '#dcfce7' : '#e0f2fe';
      sourceBadge.style.color = isRefresh ? '#15803d' : '#0369a1';
      sourceBadge.style.borderColor = isRefresh ? '#86efac' : '#bae6fd';
      if (isRefresh) {
        setTimeout(() => {
          sourceBadge.style.background = '#e0f2fe';
          sourceBadge.style.color = '#0369a1';
          sourceBadge.style.borderColor = '#bae6fd';
        }, 5000);
      }
    }

    if (isRefresh) {
      const toastMsg = data.last_created_at
        ? `Queried live from ClickHouse without cache (Latest DB Order: ${data.last_created_at}) & re-calculated at ${nowTime}`
        : `Data queried live from ClickHouse without cache & re-calculated at ${nowTime}`;
      showIncentiveToast(toastMsg, 'success');
    }
  } catch (e) {
    console.error('Incentive plan evaluation failed:', e);
    const errText = e.message || 'Unknown error';
    const isDbErr = errText.toLowerCase().includes('database') ||
                    errText.toLowerCase().includes('clickhouse') ||
                    errText.includes('503') ||
                    errText.toLowerCase().includes('connection') ||
                    errText.toLowerCase().includes('timeout');

    if (sourceBadge) {
      sourceBadge.innerHTML = `❌ <span style="font-weight:700">ClickHouse Unreachable</span> • Cannot load live orders`;
      sourceBadge.style.background = '#fef2f2';
      sourceBadge.style.color = '#dc2626';
      sourceBadge.style.borderColor = '#fca5a5';
    }

    if (isDbErr) {
      showIncentiveErrorAlert(
        'ClickHouse Database Connection Failed',
        errText,
        'Cannot query live orders from ClickHouse database. Please check your VPN / network connection, confirm ClickHouse host accessibility (<code>clickhouse.de.data.snapp.tech:8123</code>), and verify credentials in <code>.env</code>.'
      );
      showIncentiveToast('ClickHouse DB Connection Error: Unable to query orders', 'error');
    } else {
      showIncentiveErrorAlert(
        'Incentive Evaluation Error',
        errText,
        'Please verify your input parameters and CSV columns (<code>hex_id</code> and <code>biker_id</code>).'
      );
      showIncentiveToast(errText, 'error');
    }
  } finally {
    if (spinner) spinner.style.display = 'none';
    if (btnRun) btnRun.disabled = false;
    if (btnRefresh) btnRefresh.disabled = false;
    if (btnHeaderRefresh) btnHeaderRefresh.disabled = false;
    if (btnMatrixRefresh) {
      btnMatrixRefresh.disabled = false;
      btnMatrixRefresh.innerHTML = `
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M23 4v6h-6"></path><path d="M1 20v-6h6"></path><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path></svg>
        <span>Refresh Data</span>
      `;
    }
    if (matrixTableWrap) {
      matrixTableWrap.style.opacity = '1';
    }
  }
}

function showIncentiveToast(message, type = 'success') {
  let toast = document.getElementById('incToastNotification');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'incToastNotification';
    document.body.appendChild(toast);
  }
  toast.className = `inc-toast-notify ${type} show`;
  const icon = type === 'error'
    ? `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"></circle><line x1="15" y1="9" x2="9" y2="15"></line><line x1="9" y1="9" x2="15" y2="15"></line></svg>`
    : `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
  toast.innerHTML = `
    <div style="display:flex;align-items:center;gap:8px">
      ${icon}
      <span>${message}</span>
    </div>
  `;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => {
    toast.classList.remove('show');
  }, 4500);
}

function initIncentivePlanMap() {
  const container = document.getElementById('incPlanMap');
  if (!container || incPlanMap) return;

  incPlanMap = L.map('incPlanMap', {
    zoomControl: false,
    preferCanvas: true,
    doubleClickZoom: false
  }).setView([32.6546, 51.6680], 12);

  L.control.zoom({ position: 'bottomright' }).addTo(incPlanMap);
  createTileLayer('voyager').addTo(incPlanMap);

  incPlanHexLayer = L.layerGroup().addTo(incPlanMap);
  incPlanBorderLayer = L.layerGroup().addTo(incPlanMap);
  incPlanLabelLayer = L.layerGroup().addTo(incPlanMap);

  const btnFit = document.getElementById('btnIncMapFitBounds');
  if (btnFit) {
    btnFit.addEventListener('click', () => {
      fitIncentiveMapBounds();
    });
  }

  // View Mode Segmented Switcher buttons (Total, Experiment, Control, Exp Share %)
  const modeBtns = document.querySelectorAll('.inc-map-view-btn');
  modeBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode;
      if (!mode || mode === currentIncMapMode) return;
      currentIncMapMode = mode;
      modeBtns.forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
      if (currentIncentiveData) {
        renderIncentiveMap(currentIncentiveData, currentHexFilter, currentIncMapMode, currentIncMapResFilter);
      }
    });
  });

  // Cell Labels Toggle Checkbox
  const checkLabels = document.getElementById('checkIncMapLabels');
  if (checkLabels) {
    checkLabels.addEventListener('change', (e) => {
      showIncMapLabels = e.target.checked;
      if (currentIncentiveData) {
        renderIncentiveMap(currentIncentiveData, currentHexFilter, currentIncMapMode, currentIncMapResFilter);
      }
    });
  }

  // Resolution Filter Dropdown
  const selectRes = document.getElementById('selectIncMapResFilter');
  if (selectRes) {
    selectRes.addEventListener('change', (e) => {
      currentIncMapResFilter = e.target.value;
      if (currentIncentiveData) {
        renderIncentiveMap(currentIncentiveData, currentHexFilter, currentIncMapMode, currentIncMapResFilter);
      }
    });
  }
}

function fitIncentiveMapBounds() {
  if (!incPlanMap || !currentIncentiveData || !currentIncentiveData.hexagons) return;
  const hexes = currentIncentiveData.hexagons;
  const allCoords = [];
  hexes.forEach(h => {
    const coords = (h.ring && h.ring.length >= 3) ? h.ring : ((h.boundary && h.boundary.length >= 3) ? h.boundary : null);
    if (coords) {
      coords.forEach(pt => allCoords.push(pt));
    } else if (h.center && h.center[0] && h.center[1]) {
      allCoords.push(h.center);
    }
  });

  if (allCoords.length > 0) {
    incPlanMap.fitBounds(L.latLngBounds(allCoords), { padding: [35, 35], maxZoom: 15 });
  }
}

function renderIncentiveMap(data, tierFilter = 'all', mode = currentIncMapMode, resFilter = currentIncMapResFilter) {
  initIncentivePlanMap();
  if (!incPlanMap || !data || !data.hexagons) return;

  incPlanHexLayer.clearLayers();
  incPlanBorderLayer.clearLayers();
  if (incPlanLabelLayer) incPlanLabelLayer.clearLayers();

  const hexes = data.hexagons;
  const allCoords = [];
  const targetHexItems = [];

  // Detect unique resolutions in target hexagons
  const resSet = new Set();
  hexes.forEach(h => {
    const r = h.resolution != null ? h.resolution : (h.hex_id && typeof h3 !== 'undefined' && h3.get_resolution ? h3.get_resolution(h.hex_id) : 8);
    if (r != null) resSet.add(r);
  });
  const resArray = Array.from(resSet).sort((a, b) => a - b);

  // Update Resolution Badge in Card Header
  const resBadge = document.getElementById('incMapResBadge');
  if (resBadge) {
    if (resArray.length === 1) {
      resBadge.textContent = `Res ${resArray[0]} (${hexes.length} cells)`;
      resBadge.title = `All ${hexes.length} target incentive hexagons are at H3 Resolution ${resArray[0]}`;
    } else if (resArray.length > 1) {
      resBadge.textContent = `Res ${resArray.join(', ')} (${hexes.length} cells)`;
      resBadge.title = `Target hexagons contain resolutions: ${resArray.map(r => 'Res ' + r).join(', ')}`;
    } else {
      resBadge.textContent = `Res 8 (${hexes.length} cells)`;
    }
  }

  // Update or populate Resolution Filter Dropdown if mixed resolutions exist
  const selectRes = document.getElementById('selectIncMapResFilter');
  if (selectRes) {
    if (resArray.length > 1) {
      const prevVal = selectRes.value || 'all';
      selectRes.innerHTML = `<option value="all">All Resolutions (${hexes.length})</option>` +
        resArray.map(r => {
          const cnt = hexes.filter(h => {
            const hRes = h.resolution != null ? h.resolution : (h.hex_id && typeof h3 !== 'undefined' ? h3.get_resolution(h.hex_id) : 8);
            return String(hRes) === String(r);
          }).length;
          return `<option value="${r}">Res ${r} (${cnt})</option>`;
        }).join('');
      selectRes.value = resArray.map(String).includes(prevVal) ? prevVal : 'all';
      selectRes.style.display = 'inline-block';
    } else {
      selectRes.style.display = 'none';
    }
  }

  // Update Dynamic Map Header Titles & Legend based on Active Mode
  const elTitleIcon = document.getElementById('incMapModeIcon');
  const elTitleLabel = document.getElementById('incMapModeLabel');
  const elTitleSub = document.getElementById('incMapModeSubLabel');
  const elLegend = document.getElementById('incMapLegend');

  if (mode === 'experiment') {
    if (elTitleIcon) elTitleIcon.textContent = '🔵';
    if (elTitleLabel) elTitleLabel.textContent = 'Experiment Group Rides';
    if (elTitleSub) elTitleSub.textContent = `(Deliveries by Experiment Group bikers inside target zone)`;
    if (elLegend) {
      elLegend.innerHTML = `
        <span class="inc-map-legend-item"><span class="inc-map-legend-swatch" style="background:#1e40af"></span> High Exp (&gt;20)</span>
        <span class="inc-map-legend-item"><span class="inc-map-legend-swatch" style="background:#3b82f6"></span> Med Exp (5-20)</span>
        <span class="inc-map-legend-item"><span class="inc-map-legend-swatch" style="background:#93c5fd"></span> Low Exp (1-4)</span>
        <span class="inc-map-legend-item"><span class="inc-map-legend-swatch" style="background:#cbd5e1"></span> Zero Exp (0)</span>
      `;
    }
  } else if (mode === 'control') {
    if (elTitleIcon) elTitleIcon.textContent = '⚪';
    if (elTitleLabel) elTitleLabel.textContent = 'Control Group Rides';
    if (elTitleSub) elTitleSub.textContent = `(Deliveries by Control Group bikers inside target zone)`;
    if (elLegend) {
      elLegend.innerHTML = `
        <span class="inc-map-legend-item"><span class="inc-map-legend-swatch" style="background:#1e293b"></span> High Ctrl (&gt;20)</span>
        <span class="inc-map-legend-item"><span class="inc-map-legend-swatch" style="background:#64748b"></span> Med Ctrl (5-20)</span>
        <span class="inc-map-legend-item"><span class="inc-map-legend-swatch" style="background:#cbd5e1"></span> Low Ctrl (1-4)</span>
        <span class="inc-map-legend-item"><span class="inc-map-legend-swatch" style="background:#94a3b8"></span> Zero Ctrl (0)</span>
      `;
    }
  } else if (mode === 'dominance') {
    if (elTitleIcon) elTitleIcon.textContent = '⚡';
    if (elTitleLabel) elTitleLabel.textContent = 'Experiment Share % / Dominance';
    if (elTitleSub) elTitleSub.textContent = `(Experiment rides share of total zone rides per hexagon)`;
    if (elLegend) {
      elLegend.innerHTML = `
        <span class="inc-map-legend-item"><span class="inc-map-legend-swatch" style="background:#16a34a"></span> Exp Dominant (&ge;60%)</span>
        <span class="inc-map-legend-item"><span class="inc-map-legend-swatch" style="background:#f59e0b"></span> Balanced (40-59%)</span>
        <span class="inc-map-legend-item"><span class="inc-map-legend-swatch" style="background:#dc2626"></span> Ctrl Dominant (&lt;40%)</span>
        <span class="inc-map-legend-item"><span class="inc-map-legend-swatch" style="background:#94a3b8"></span> Zero Rides</span>
      `;
    }
  } else { // default 'total'
    if (elTitleIcon) elTitleIcon.textContent = '📊';
    if (elTitleLabel) elTitleLabel.textContent = 'Total Delivered Rides';
    if (elTitleSub) elTitleSub.textContent = `(All riders in target incentive hexagons)`;
    if (elLegend) {
      elLegend.innerHTML = `
        <span class="inc-map-legend-item"><span class="inc-map-legend-swatch" style="background:#ef4444"></span> High (&gt;50)</span>
        <span class="inc-map-legend-item"><span class="inc-map-legend-swatch" style="background:#f59e0b"></span> Medium (15-50)</span>
        <span class="inc-map-legend-item"><span class="inc-map-legend-swatch" style="background:#3b82f6"></span> Low (&lt;15)</span>
        <span class="inc-map-legend-item"><span class="inc-map-legend-swatch" style="background:#94a3b8"></span> Zero (0)</span>
      `;
    }
  }

  // Draw Hexagons and Labels
  hexes.forEach(h => {
    const coords = (h.ring && h.ring.length >= 3) ? h.ring : ((h.boundary && h.boundary.length >= 3) ? h.boundary : null);
    if (!coords) return;

    targetHexItems.push({ h: h });
    coords.forEach(pt => allCoords.push(pt));

    const totR = h.total_rides || 0;
    const expR = h.experiment_rides || 0;
    const ctrlR = h.control_rides || 0;
    const otherR = h.other_rides || Math.max(0, totR - expR - ctrlR);
    const expShare = h.experiment_share_pct != null ? h.experiment_share_pct : (totR > 0 ? Math.round((expR / totR) * 1000) / 10 : 0);
    const res = h.resolution != null ? h.resolution : (h.hex_id && typeof h3 !== 'undefined' ? h3.get_resolution(h.hex_id) : 8);

    // Compute Color and Tier according to active mode
    let fillColor = '#94a3b8';
    let cellLabelVal = `${totR}`;
    let modeTierBadge = 'Zero';
    let modeTierColor = '#94a3b8';

    if (mode === 'experiment') {
      cellLabelVal = `${expR}`;
      if (expR >= 20) {
        fillColor = '#1e40af';
        modeTierBadge = 'High Exp (>20)';
        modeTierColor = '#1e40af';
      } else if (expR >= 5) {
        fillColor = '#3b82f6';
        modeTierBadge = 'Med Exp (5-20)';
        modeTierColor = '#3b82f6';
      } else if (expR > 0) {
        fillColor = '#93c5fd';
        modeTierBadge = 'Low Exp (1-4)';
        modeTierColor = '#2563eb';
      } else {
        fillColor = '#cbd5e1';
        modeTierBadge = 'Zero Exp (0)';
        modeTierColor = '#64748b';
      }
    } else if (mode === 'control') {
      cellLabelVal = `${ctrlR}`;
      if (ctrlR >= 20) {
        fillColor = '#1e293b';
        modeTierBadge = 'High Ctrl (>20)';
        modeTierColor = '#1e293b';
      } else if (ctrlR >= 5) {
        fillColor = '#64748b';
        modeTierBadge = 'Med Ctrl (5-20)';
        modeTierColor = '#64748b';
      } else if (ctrlR > 0) {
        fillColor = '#cbd5e1';
        modeTierBadge = 'Low Ctrl (1-4)';
        modeTierColor = '#475569';
      } else {
        fillColor = '#94a3b8';
        modeTierBadge = 'Zero Ctrl (0)';
        modeTierColor = '#64748b';
      }
    } else if (mode === 'dominance') {
      cellLabelVal = totR > 0 ? `${Math.round(expShare)}%` : '0%';
      if (totR === 0) {
        fillColor = '#94a3b8';
        modeTierBadge = 'Zero Rides';
        modeTierColor = '#94a3b8';
      } else if (expShare >= 60) {
        fillColor = '#16a34a';
        modeTierBadge = `Exp Dominant (${expShare}%)`;
        modeTierColor = '#16a34a';
      } else if (expShare >= 40) {
        fillColor = '#f59e0b';
        modeTierBadge = `Balanced (${expShare}%)`;
        modeTierColor = '#d97706';
      } else {
        fillColor = '#dc2626';
        modeTierBadge = `Ctrl Dominant (${expShare}%)`;
        modeTierColor = '#dc2626';
      }
    } else { // default 'total'
      cellLabelVal = `${totR}`;
      if (totR >= 50) {
        fillColor = '#ef4444';
        modeTierBadge = 'High (>50)';
        modeTierColor = '#ef4444';
      } else if (totR >= 15) {
        fillColor = '#f59e0b';
        modeTierBadge = 'Medium (15-50)';
        modeTierColor = '#f59e0b';
      } else if (totR > 0) {
        fillColor = '#3b82f6';
        modeTierBadge = 'Low (<15)';
        modeTierColor = '#3b82f6';
      } else {
        fillColor = '#94a3b8';
        modeTierBadge = 'Zero (0)';
        modeTierColor = '#94a3b8';
      }
    }

    const isTierFiltered = (tierFilter !== 'all' && h.activity_tier !== tierFilter);
    const isResFiltered = (resFilter !== 'all' && String(res) !== String(resFilter));
    const isDimmed = isTierFiltered || isResFiltered;

    const poly = L.polygon(coords, {
      stroke: true,
      color: '#ffffff',
      weight: 1.2,
      fillColor: fillColor,
      fillOpacity: isDimmed ? 0.08 : 0.65,
      opacity: isDimmed ? 0.2 : 0.95,
    });

    const tooltipContent = `
      <div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;font-size:12px;line-height:1.5;min-width:185px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;gap:8px">
          <span style="font-family:monospace;font-weight:700;color:#0f172a;font-size:12.5px">${h.hex_id}</span>
          <span class="inc-res-pill" style="font-size:10px;padding:1px 6px">Res ${res}</span>
        </div>
        
        <div style="background:${mode === 'total' ? '#f1f5f9' : 'transparent'};padding:2px 4px;border-radius:4px;display:flex;justify-content:space-between;gap:8px;margin-bottom:2px">
          <span style="color:#475569;font-weight:${mode === 'total' ? '700' : '500'}">Total Zone Rides:</span>
          <strong style="color:#0f172a">${totR.toLocaleString()}</strong>
        </div>
        
        <div style="background:${mode === 'experiment' ? '#eff6ff' : 'transparent'};padding:2px 4px;border-radius:4px;display:flex;justify-content:space-between;gap:8px;margin-bottom:2px">
          <span style="color:#1d4ed8;font-weight:${mode === 'experiment' ? '700' : '500'}">🔵 Experiment Rides:</span>
          <strong style="color:#1d4ed8">${expR.toLocaleString()} (${expShare}%)</strong>
        </div>
        
        <div style="background:${mode === 'control' ? '#f8fafc' : 'transparent'};padding:2px 4px;border-radius:4px;display:flex;justify-content:space-between;gap:8px;margin-bottom:2px">
          <span style="color:#334155;font-weight:${mode === 'control' ? '700' : '500'}">⚪ Control Rides:</span>
          <strong style="color:#334155">${ctrlR.toLocaleString()}</strong>
        </div>
        
        <div style="display:flex;justify-content:space-between;gap:8px;margin-bottom:4px;padding:2px 4px;">
          <span style="color:#64748b">Other Bikers Rides:</span>
          <span style="color:#64748b">${otherR.toLocaleString()}</span>
        </div>
        
        <div style="margin-top:4px;padding-top:4px;border-top:1px solid #e2e8f0;display:flex;justify-content:space-between;align-items:center">
          <span class="tier-badge" style="background:#f8fafc;color:${modeTierColor};border:1px solid #cbd5e1;font-size:10px">${modeTierBadge}</span>
          <span style="font-size:11px;font-weight:700;color:#2563eb">${expShare}% Exp</span>
        </div>
      </div>
    `;

    poly.bindTooltip(tooltipContent, {
      direction: 'top',
      sticky: true,
      className: 'inc-map-tooltip'
    });

    // Scroll to & highlight corresponding table row on click
    poly.on('click', () => {
      const row = document.getElementById(`incHexRow_${h.hex_id}`);
      if (row) {
        row.scrollIntoView({ behavior: 'smooth', block: 'center' });
        row.style.background = '#fef08a';
        row.style.transition = 'background 0.3s ease';
        setTimeout(() => {
          row.style.background = '';
        }, 2200);
      }
    });

    poly.addTo(incPlanHexLayer);

    // Draw centered cell text label (value + resolution)
    if (showIncMapLabels && !isDimmed && incPlanLabelLayer) {
      const centerPt = (h.center && h.center[0] && h.center[1]) ? h.center : coords[0];
      if (centerPt) {
        const labelMarker = L.marker(centerPt, {
          icon: L.divIcon({
            className: 'inc-map-cell-label',
            html: `
              <span class="main-val">${cellLabelVal}</span>
              <span class="sub-res">R${res}</span>
            `,
            iconSize: [44, 24],
            iconAnchor: [22, 12],
          }),
          interactive: false,
        });
        labelMarker.addTo(incPlanLabelLayer);
      }
    }
  });

  // Dissolve and draw outer perimeter boundary using computeOuterBoundaries
  if (targetHexItems.length > 0 && typeof computeOuterBoundaries === 'function') {
    const outerRings = computeOuterBoundaries(targetHexItems);
    outerRings.forEach(ring => {
      if (ring && ring.length >= 3) {
        L.polygon(ring, {
          color: '#0f172a',
          weight: 3.5,
          fill: false,
          opacity: 0.95,
          lineCap: 'round',
          lineJoin: 'round',
          interactive: false,
        }).addTo(incPlanBorderLayer);
      }
    });
  }

  // Invalidate size and fit bounds
  setTimeout(() => {
    if (incPlanMap) {
      incPlanMap.invalidateSize();
      if (allCoords.length > 0) {
        incPlanMap.fitBounds(L.latLngBounds(allCoords), { padding: [35, 35], maxZoom: 15 });
      }
    }
  }, 100);
}

function renderIncentiveEvaluationResults(data) {
  if (!data || !data.summary) return;

  const sum = data.summary;
  const exp = sum.experiment || {};
  const ctrl = sum.control || {};
  const comp = sum.comparison || {};

  // Populate Executive Productivity Hero KPI Cards
  const zoneUplift = comp.rides_per_biker_uplift_pct || 0;
  const expZoneAvg = exp.avg_zone_rides_per_active_biker || 0;
  const ctrlZoneAvg = ctrl.avg_zone_rides_per_active_biker || 0;

  const expCityAvg = exp.avg_city_rides_per_active_biker || 0;
  const ctrlCityAvg = ctrl.avg_city_rides_per_active_biker || 0;
  const cityDelta = expCityAvg - ctrlCityAvg;

  const elZonePill = document.getElementById('incHeroZoneUpliftPill');
  const elExpZone = document.getElementById('incHeroExpZoneAvg');
  const elCtrlZone = document.getElementById('incHeroCtrlZoneAvg');
  const elZoneInsight = document.getElementById('incHeroZoneInsight');

  if (elZonePill) {
    elZonePill.className = `inc-uplift-badge ${zoneUplift >= 0 ? 'positive' : 'negative'}`;
    elZonePill.textContent = `${zoneUplift >= 0 ? '▲ +' : '▼ '}${zoneUplift.toFixed(1)}% Uplift`;
  }
  if (elExpZone) elExpZone.textContent = expZoneAvg.toFixed(2);
  if (elCtrlZone) elCtrlZone.textContent = ctrlZoneAvg.toFixed(2);
  if (elZoneInsight) {
    elZoneInsight.innerHTML = `Experiment group bikers completed <b style="color:${zoneUplift >= 0 ? '#15803d' : '#b91c1c'}">${zoneUplift >= 0 ? '+' : ''}${zoneUplift.toFixed(1)}%</b> ${zoneUplift >= 0 ? 'more' : 'fewer'} rides per active biker in the target zone (${expZoneAvg.toFixed(2)} vs ${ctrlZoneAvg.toFixed(2)}).`;
  }

  const elCityPill = document.getElementById('incHeroCityDeltaPill');
  const elExpCity = document.getElementById('incHeroExpCityAvg');
  const elCtrlCity = document.getElementById('incHeroCtrlCityAvg');
  const elCityInsight = document.getElementById('incHeroCityInsight');

  if (elCityPill) {
    elCityPill.className = `inc-uplift-badge ${cityDelta >= 0 ? 'positive' : 'neutral'}`;
    elCityPill.textContent = `${cityDelta >= 0 ? '+' : ''}${cityDelta.toFixed(2)} rides`;
  }
  if (elExpCity) elExpCity.textContent = expCityAvg.toFixed(2);
  if (elCtrlCity) elCtrlCity.textContent = ctrlCityAvg.toFixed(2);
  if (elCityInsight) {
    elCityInsight.innerHTML = `Experiment group averaged <b>${expCityAvg.toFixed(2)}</b> daily rides citywide vs <b>${ctrlCityAvg.toFixed(2)}</b> for control bikers.`;
  }

  // Render Interactive Target Zone Map
  renderIncentiveMap(data, currentHexFilter);

  // Render Side-by-Side Comparison Matrix Table
  renderComparisonTable(exp, ctrl, comp);

  // Render Hexagons Table
  renderIncentiveHexagonsTable(currentHexFilter);

  // Render Bikers Table
  renderIncentiveBikersTable();
}

function renderComparisonTable(exp, ctrl, comp) {
  const tbody = document.getElementById('incComparisonTableBody');
  if (!tbody) return;

  const expCityAvg = exp.avg_city_rides_per_active_biker || 0;
  const ctrlCityAvg = ctrl.avg_city_rides_per_active_biker || 0;
  const cityDelta = expCityAvg - ctrlCityAvg;

  const rows = [
    {
      metric: 'Total Bikers in Target Pool',
      exp: exp.total_pool_bikers.toLocaleString(),
      ctrl: ctrl.total_pool_bikers.toLocaleString(),
      delta: `${(exp.total_pool_bikers - ctrl.total_pool_bikers >= 0 ? '+' : '')}${(exp.total_pool_bikers - ctrl.total_pool_bikers).toLocaleString()}`,
    },
    {
      metric: 'Active Bikers in Whole City',
      exp: `${exp.active_bikers_count.toLocaleString()} (${exp.active_rate_pct}%)`,
      ctrl: `${ctrl.active_bikers_count.toLocaleString()} (${ctrl.active_rate_pct}%)`,
      delta: `${(exp.active_rate_pct - ctrl.active_rate_pct >= 0 ? '+' : '')}${(exp.active_rate_pct - ctrl.active_rate_pct).toFixed(1)}% rate`,
    },
    {
      metric: '<b>Rides in Whole City</b>',
      exp: `<b>${exp.city_total_rides.toLocaleString()}</b>`,
      ctrl: `<b>${ctrl.city_total_rides.toLocaleString()}</b>`,
      delta: `${(exp.city_total_rides - ctrl.city_total_rides >= 0 ? '+' : '')}${(exp.city_total_rides - ctrl.city_total_rides).toLocaleString()} rides`,
    },
    {
      metric: '<b>Rides in Selected Zone (Target Hexagons)</b>',
      exp: `<b style="color:#2563eb;font-size:13.5px">${exp.zone_rides.toLocaleString()}</b>`,
      ctrl: `<b>${ctrl.zone_rides.toLocaleString()}</b>`,
      delta: `<b style="color:${comp.zone_rides_uplift_pct >= 0 ? '#166534' : '#dc2626'}">${comp.zone_rides_diff >= 0 ? '+' : ''}${comp.zone_rides_diff.toLocaleString()} rides (${comp.zone_rides_uplift_pct >= 0 ? '+' : ''}${comp.zone_rides_uplift_pct}%)</b>`,
    },
    {
      metric: 'Zone Rides Share of Total Rides %',
      exp: `<b>${exp.zone_rides_share_pct}%</b>`,
      ctrl: `<b>${ctrl.zone_rides_share_pct}%</b>`,
      delta: `<b style="color:${comp.zone_share_delta_pct >= 0 ? '#166534' : '#dc2626'}">${comp.zone_share_delta_pct >= 0 ? '+' : ''}${comp.zone_share_delta_pct}% pts</b>`,
    },
    {
      metric: '<b>Avg Zone Rides per Active Biker</b> <span class="metric-key-tag">Zone Target</span>',
      exp: `<span class="val-exp-bold">${exp.avg_zone_rides_per_active_biker.toFixed(2)}</span>`,
      ctrl: `<span class="val-ctrl-bold">${ctrl.avg_zone_rides_per_active_biker.toFixed(2)}</span>`,
      delta: `<span class="delta-badge ${comp.rides_per_biker_uplift_pct >= 0 ? 'green' : 'red'}">${comp.rides_per_biker_uplift_pct >= 0 ? '▲ +' : '▼ '}${comp.rides_per_biker_uplift_pct}% uplift</span>`,
      highlight: true,
    },
    {
      metric: '<b>Avg City Rides per Active Biker</b> <span class="metric-key-tag slate">Citywide</span>',
      exp: `<span class="val-exp-bold">${exp.avg_city_rides_per_active_biker.toFixed(2)}</span>`,
      ctrl: `<span class="val-ctrl-bold">${ctrl.avg_city_rides_per_active_biker.toFixed(2)}</span>`,
      delta: `<span class="delta-badge ${cityDelta >= 0 ? 'green' : 'gray'}">${cityDelta >= 0 ? '+' : ''}${cityDelta.toFixed(2)} rides</span>`,
      highlight: true,
    },
    {
      metric: 'Bikers Who Served Selected Zone',
      exp: `${exp.zone_active_bikers_count.toLocaleString()} (${exp.zone_penetration_pct}%)`,
      ctrl: `${ctrl.zone_active_bikers_count.toLocaleString()} (${ctrl.zone_penetration_pct}%)`,
      delta: `${(exp.zone_penetration_pct - ctrl.zone_penetration_pct >= 0 ? '+' : '')}${(exp.zone_penetration_pct - ctrl.zone_penetration_pct).toFixed(1)}% penetration`,
    },
    {
      metric: 'Mean Accept Duration in Zone',
      exp: `${exp.mean_accept_duration} min`,
      ctrl: `${ctrl.mean_accept_duration} min`,
      delta: `${(exp.mean_accept_duration - ctrl.mean_accept_duration).toFixed(1)} min`,
    },
    {
      metric: 'Avg Biker Fare in Zone',
      exp: `${formatFareFull(exp.avg_fare)} Rial`,
      ctrl: `${formatFareFull(ctrl.avg_fare)} Rial`,
      delta: `${(exp.avg_fare - ctrl.avg_fare >= 0 ? '+' : '')}${formatFareFull(exp.avg_fare - ctrl.avg_fare)} Rial`,
    },
    {
      metric: 'Avg Incentive in Zone',
      exp: `<span style="color:#059669;font-weight:700">+${formatFareFull(exp.avg_incentive)} Rial</span>`,
      ctrl: `<span style="color:#059669;font-weight:700">+${formatFareFull(ctrl.avg_incentive)} Rial</span>`,
      delta: `${(exp.avg_incentive - ctrl.avg_incentive >= 0 ? '+' : '')}${formatFareFull(exp.avg_incentive - ctrl.avg_incentive)} Rial`,
    },
  ];

  tbody.innerHTML = rows.map(r => `
    <tr class="${r.highlight ? 'inc-highlight-row' : ''}">
      <td>${r.metric}</td>
      <td style="background:${r.highlight ? '#eff6ff' : '#f8faff'}">${r.exp}</td>
      <td style="background:${r.highlight ? '#eff6ff' : '#fafafa'}">${r.ctrl}</td>
      <td style="background:${r.highlight ? '#eff6ff' : '#f9fefb'}">${r.delta}</td>
    </tr>
  `).join('');
}

function renderIncentiveHexagonsTable(tierFilter = 'all') {
  if (!currentIncentiveData || !currentIncentiveData.hexagons) return;

  const hexes = currentIncentiveData.hexagons;
  const tbody = document.getElementById('incHexTableBody');
  if (!tbody) return;

  const allCount = hexes.length;
  const highCount = hexes.filter(h => h.activity_tier === 'high').length;
  const medCount = hexes.filter(h => h.activity_tier === 'medium').length;
  const lowCount = hexes.filter(h => h.activity_tier === 'low').length;

  const elAll = document.getElementById('incHexAllCount');
  const elHigh = document.getElementById('incHexHighCount');
  const elMed = document.getElementById('incHexMedCount');
  const elLow = document.getElementById('incHexLowCount');

  if (elAll) elAll.textContent = allCount;
  if (elHigh) elHigh.textContent = highCount;
  if (elMed) elMed.textContent = medCount;
  if (elLow) elLow.textContent = lowCount;

  const filtered = (tierFilter === 'all')
    ? hexes
    : hexes.filter(h => h.activity_tier === tierFilter);

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="11" style="text-align:center;padding:24px;color:#94a3b8">No hexagons match the selected filter.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map((h, i) => `
    <tr id="incHexRow_${h.hex_id}">
      <td style="color:#94a3b8;font-weight:600">${i + 1}</td>
      <td style="font-family:monospace;font-weight:700;color:#0f172a">${h.hex_id}</td>
      <td>Res ${h.resolution || '8'}</td>
      <td style="font-weight:800;color:#0f172a">${h.total_rides.toLocaleString()}</td>
      <td style="color:#2563eb;font-weight:700">${h.experiment_rides.toLocaleString()}</td>
      <td style="color:#64748b;font-weight:600">${h.control_rides.toLocaleString()}</td>
      <td><span class="inc-delta-pill blue">${h.experiment_share_pct}%</span></td>
      <td><span class="tier-badge ${h.activity_tier}">${h.activity_label}</span></td>
      <td>${h.mean_accept_duration} min</td>
      <td>${formatFareFull(h.avg_fare)} Rial</td>
      <td style="color:${h.avg_incentive > 0 ? '#059669' : '#64748b'};font-weight:700">${h.avg_incentive > 0 ? '+' : ''}${formatFareFull(h.avg_incentive)} Rial</td>
    </tr>
  `).join('');
}

function renderIncentiveBikersTable() {
  if (!currentIncentiveData || !currentIncentiveData.bikers) return;

  const bikers = currentIncentiveData.bikers;
  const tbody = document.getElementById('incBikersTableBody');
  const searchInput = document.getElementById('incBikerSearchInput');
  const groupFilter = document.getElementById('incBikerGroupFilter');
  if (!tbody) return;

  const query = (searchInput ? searchInput.value.trim().toLowerCase() : '');
  const grp = (groupFilter ? groupFilter.value : 'all');

  const filtered = bikers.filter(b => {
    if (query && !String(b.biker_id).toLowerCase().includes(query)) return false;
    if (grp === 'experiment' && b.group !== 'experiment') return false;
    if (grp === 'control' && b.group !== 'control') return false;
    if (grp === 'zone_active' && b.zone_rides === 0) return false;
    return true;
  });

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;padding:24px;color:#94a3b8">No bikers match the selected criteria.</td></tr>`;
    return;
  }

  const displayBikers = filtered.slice(0, 150);

  tbody.innerHTML = displayBikers.map((b, i) => {
    const isExp = b.group === 'experiment';
    const hasZone = b.has_zone_rides;
    const isAct = b.is_active;

    return `
      <tr>
        <td style="color:#94a3b8;font-weight:600">${i + 1}</td>
        <td style="font-family:monospace;font-weight:700;color:#0f172a">${b.biker_id}</td>
        <td>
          <span class="group-badge ${isExp ? 'experiment' : 'control'}">
            ${isExp ? 'Experiment Group' : 'Control Group'}
          </span>
        </td>
        <td style="font-weight:800;color:${hasZone ? '#2563eb' : '#64748b'}">${b.zone_rides.toLocaleString()}</td>
        <td style="font-weight:600;color:#0f172a">${b.city_total_rides.toLocaleString()}</td>
        <td><span class="inc-delta-pill ${b.zone_share_pct > 0 ? 'blue' : 'gray'}">${b.zone_share_pct}%</span></td>
        <td><b>${formatFareFull(b.total_fare)} Rial</b></td>
        <td style="color:${b.total_incentive > 0 ? '#059669' : '#64748b'};font-weight:700">${b.total_incentive > 0 ? '+' : ''}${formatFareFull(b.total_incentive)} Rial</td>
        <td>
          <span class="badge ${hasZone ? 'badge-critical' : (isAct ? 'badge-healthy' : 'badge-low_sample')}" style="font-size:9.5px;padding:2px 7px;border-radius:10px">
            ${hasZone ? 'ACTIVE IN ZONE' : (isAct ? 'CITY ONLY' : 'INACTIVE')}
          </span>
        </td>
      </tr>
    `;
  }).join('');
}

async function exportIncentiveEvaluationCsv() {
  if (!currentIncentiveData) {
    alert('Please run the evaluation first to export results.');
    return;
  }

  try {
    const res = await fetch('/api/incentive-plan/export-csv', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ evaluation: currentIncentiveData }),
    });

    if (!res.ok) throw new Error(`HTTP error ${res.status}`);

    const blob = await res.blob();
    const city = currentIncentiveData.city || 'fleet';
    const date = currentIncentiveData.date || 'date';
    downloadBlob(blob, `incentive_plan_eval_${city}_${date}.csv`);
  } catch (err) {
    console.warn('API CSV export failed, generating client CSV:', err);
    const lines = [];
    lines.push(`hex_id,resolution,total_rides,experiment_rides,control_rides,experiment_share_pct,activity_tier`);
    (currentIncentiveData.hexagons || []).forEach(h => {
      lines.push(`${h.hex_id},${h.resolution || 8},${h.total_rides},${h.experiment_rides},${h.control_rides},${h.experiment_share_pct},${h.activity_tier}`);
    });
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    downloadBlob(blob, `incentive_plan_eval_${currentIncentiveData.city || 'city'}.csv`);
  }
}

function exportIncentiveBikersCsv() {
  if (!currentIncentiveData || !currentIncentiveData.bikers) {
    showIncentiveErrorAlert(
      'Evaluation Required',
      'Please run the Zone Incentive Plan evaluation first before exporting biker results.',
      'Click the "Evaluate Zone Incentive Plan" button above to process rides.'
    );
    showIncentiveToast('Please run evaluation first', 'error');
    return;
  }

  const searchInput = document.getElementById('incBikerSearchInput');
  const groupFilter = document.getElementById('incBikerGroupFilter');
  const query = (searchInput ? searchInput.value.trim().toLowerCase() : '');
  const grp = (groupFilter ? groupFilter.value : 'all');

  const bikers = currentIncentiveData.bikers;
  let targetBikers = bikers;

  if (query || grp !== 'all') {
    targetBikers = bikers.filter(b => {
      if (query && !String(b.biker_id).toLowerCase().includes(query)) return false;
      if (grp === 'experiment' && b.group !== 'experiment') return false;
      if (grp === 'control' && b.group !== 'control') return false;
      if (grp === 'zone_active' && b.zone_rides === 0) return false;
      return true;
    });
  }

  if (targetBikers.length === 0) {
    showIncentiveToast('No bikers match the selected filter to export.', 'error');
    return;
  }

  const city = (currentIncentiveData.city || 'fleet').toUpperCase();
  const date = currentIncentiveData.date || 'date';

  const lines = [
    `# ZONE INCENTIVE EVALUATION - PER-BIKER PERFORMANCE REPORT`,
    `# City: ${city}, Date: ${date}`,
    `# Zone Definition: Rides with pickup source location in target hexagons`,
    `# Standard Filters: customer_id=2, status=DELIVERED`,
    `# Total Evaluated Bikers in Export: ${targetBikers.length} (Filter: ${grp})`,
    ``,
    `biker_id,group,status,is_active,has_zone_rides,zone_rides_source,city_total_rides,zone_share_pct,zone_fare_rial,zone_incentive_rial,total_fare_rial,total_incentive_rial`
  ];

  targetBikers.forEach(b => {
    const isAct = b.is_active;
    const hasZone = b.has_zone_rides;
    const statusLabel = hasZone ? 'ACTIVE IN ZONE' : (isAct ? 'CITY ONLY' : 'INACTIVE');
    const grpLabel = b.group === 'experiment' ? 'Experiment Group' : 'Control Group';
    const zFare = b.zone_fare !== undefined ? b.zone_fare : b.total_fare;
    const zInc = b.zone_incentive !== undefined ? b.zone_incentive : b.total_incentive;

    lines.push([
      `"${b.biker_id}"`,
      `"${grpLabel}"`,
      `"${statusLabel}"`,
      isAct ? 'True' : 'False',
      hasZone ? 'True' : 'False',
      b.zone_rides || 0,
      b.city_total_rides || 0,
      `"${b.zone_share_pct || 0}%"`,
      zFare || 0,
      zInc || 0,
      b.total_fare || 0,
      b.total_incentive || 0
    ].join(','));
  });

  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const filterTag = grp !== 'all' ? `_${grp}` : '';
  downloadBlob(blob, `bikers_eval_${city.toLowerCase()}_${date}${filterTag}.csv`);
  showIncentiveToast(`Exported ${targetBikers.length} bikers to CSV successfully!`, 'success');
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

