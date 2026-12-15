// Crop, soil and irrigation presets.
// Thresholds are volumetric soil-moisture percentages and are *starting defaults*:
// tune them per soil type and local agronomy advice (Settings tab of each farm).

export const CROPS = {
  wheat:      { label: 'Wheat',            icon: '🌾', low: 22, high: 38, rootDepthMm: 600 },
  rice:       { label: 'Rice (paddy)',     icon: '🍚', low: 40, high: 60, rootDepthMm: 300 },
  maize:      { label: 'Maize',            icon: '🌽', low: 24, high: 40, rootDepthMm: 600 },
  sugarcane:  { label: 'Sugarcane',        icon: '🎋', low: 28, high: 45, rootDepthMm: 800 },
  cotton:     { label: 'Cotton',           icon: '☁️', low: 22, high: 38, rootDepthMm: 700 },
  soybean:    { label: 'Soybean',          icon: '🫘', low: 24, high: 40, rootDepthMm: 500 },
  tomato:     { label: 'Tomato',           icon: '🍅', low: 28, high: 45, rootDepthMm: 400 },
  onion:      { label: 'Onion',            icon: '🧅', low: 26, high: 42, rootDepthMm: 300 },
  grapes:     { label: 'Grapes',           icon: '🍇', low: 20, high: 35, rootDepthMm: 900 },
  banana:     { label: 'Banana',           icon: '🍌', low: 30, high: 48, rootDepthMm: 600 },
  custom:     { label: 'Other / custom',   icon: '🌱', low: 22, high: 40, rootDepthMm: 500 },
};

export const SOILS = {
  loam:   'Loam',
  clay:   'Clay',
  sandy:  'Sandy',
  silt:   'Silt',
  black:  'Black cotton (Vertisol)',
  red:    'Red soil',
};

export const IRRIGATION = {
  drip:      'Drip',
  sprinkler: 'Sprinkler',
  flood:     'Flood / furrow',
  rainfed:   'Rain-fed',
};

export const cropOf = (key) => CROPS[key] || CROPS.custom;
