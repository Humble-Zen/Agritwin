// Frontend settings. Edit the Mapbox token here (public "pk." tokens only).
// Get a free one at https://account.mapbox.com - it powers the satellite map, 3D terrain and field drawing.
export const MAPBOX_TOKEN = "pk.eyJ1IjoiaHVtYmxlLXplbiIsImEiOiJjbXhrdWUyazQweWhrMnpzYTd1dmEwZG1yIn0.qcOj9XXJ449xKjSHfvS0lw";

export const BRAND = {
  name: 'AgriTwin',
};

export const isMapboxConfigured = () => !!MAPBOX_TOKEN && !String(MAPBOX_TOKEN).startsWith('YOUR_');

// Where physical sensors post their readings.
export const INGEST_URL = `${location.origin}/api/ingest`;
