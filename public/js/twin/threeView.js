// Three.js view of the digital twin.
//   * Ground: Mapbox satellite static image (exact ground coverage computed from web-mercator math),
//             falling back to a procedural soil texture if the image cannot be loaded.
//   * Field:  extruded boundary, moisture/temperature/humidity columns (instanced), zone outlines + labels
//   * Crops:  instanced plants whose size/colour react to soil moisture and crop age
//   * Sensors, hover tooltips, irrigation/rain particles, time-of-day lighting, orbit controls.
//
// The scene is flat (no terrain). Use the Mapbox view when real elevation matters.
//
// Coordinates: x = east (m), z = -north (m), y = up, origin = centre of the field bounding box.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { METRICS, colorAt, normalise, localProjector, clamp } from './analytics.js';

const GROUND_PX = 1024; // static image size in CSS px (served @2x)

export class ThreeTwinView {
  constructor(container, twin, opts = {}) {
    this.container = container;
    this.twin = twin;
    this.opts = opts;
    this.preset = 'data';      // 'data' | 'crops'
    this.labelsOn = true;
    this.hour = 14;
    this.disposables = [];
    this.particles = [];
    this.running = true;
    this.autoRotate = false;
    this.clock = new THREE.Clock();

    const [minLng, minLat, maxLng, maxLat] = turf.bbox(twin.boundary);
    this.proj = localProjector((minLng + maxLng) / 2, (minLat + maxLat) / 2);
    this.fieldW = (maxLng - minLng) * this.proj.mLng;
    this.fieldH = (maxLat - minLat) * this.proj.mLat;
    this.size = Math.max(this.fieldW, this.fieldH, 40);
    this.colH = clamp(this.size * 0.1, 6, 30);

    this.initRenderer();
    this.initScene();
    this.loadGround();
    this.buildField();
    this.buildCells();
    this.buildPlants();
    this.buildZoneDecor();
    this.buildSensors();
    this.setTimeOfDay(this.hour);
    this.update('data');

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    this.bindPointer();
    this.animate();
  }

  // ------------------------------------------------------------- setup
  initRenderer() {
    // Phones have 3x screens and small GPUs: render at <=1.5x and use cheaper shadows there.
    this.touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    const r = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.touch ? 1.5 : 2));
    r.shadowMap.enabled = true;
    r.shadowMap.type = this.touch ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.05;
    r.domElement.className = 'three-canvas';
    this.container.appendChild(r.domElement);
    this.renderer = r;

    this.tip = document.createElement('div');
    this.tip.className = 'tw-tip';
    this.tip.hidden = true;
    this.container.appendChild(this.tip);
  }

  initScene() {
    const s = this.size;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#9fd0ff');
    this.scene.fog = new THREE.Fog('#9fd0ff', s * 1.6, s * 5);

    this.camera = new THREE.PerspectiveCamera(45, 1, 1, s * 12);
    this.camera.position.set(s * 0.65, s * 0.62, s * 0.95);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, this.colH * 0.2, 0);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.04;
    this.controls.minDistance = s * 0.2;
    this.controls.maxDistance = s * 3.2;
    this.controls.autoRotateSpeed = 0.7;
    this.controls.update();

    this.hemi = new THREE.HemisphereLight('#cfe6ff', '#5b4a32', 0.8);
    this.scene.add(this.hemi);

    this.sun = new THREE.DirectionalLight('#fff1d6', 1.4);
    this.sun.castShadow = true;
    const sm = this.touch ? 1024 : 2048;
    this.sun.shadow.mapSize.set(sm, sm);
    const half = s * 0.85;
    Object.assign(this.sun.shadow.camera, { left: -half, right: half, top: half, bottom: -half, near: 1, far: s * 6 });
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.4;
    this.scene.add(this.sun, this.sun.target);
  }

  // ------------------------------------------------------------- ground
  async loadGround() {
    const lat = this.proj.lat0;
    const lng = this.proj.lng0;
    const want = this.size * 2.4;
    const cos = Math.cos((lat * Math.PI) / 180);
    let zoom = Math.log2((40075016.686 * cos * GROUND_PX) / (512 * want));
    zoom = clamp(Math.round(zoom * 100) / 100, 1, 21);
    const mpp = (40075016.686 * cos) / (512 * 2 ** zoom); // metres per CSS pixel
    const cover = GROUND_PX * mpp;                         // ground size covered by the image (m)

    const geo = new THREE.PlaneGeometry(cover, cover);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshStandardMaterial({ map: this.proceduralGround(), roughness: 1, metalness: 0 });
    this.ground = new THREE.Mesh(geo, mat);
    this.ground.receiveShadow = true;
    this.ground.position.y = -0.02;
    this.scene.add(this.ground);
    this.disposables.push(geo, mat);

    // Fade the ground into the fog at its edge so the plane does not look like a floating tile.
    this.scene.fog.near = cover * 0.45;
    this.scene.fog.far = cover * 0.95;

    if (!this.opts.token) return;
    const url =
      `https://api.mapbox.com/styles/v1/mapbox/satellite-v9/static/${lng},${lat},${zoom.toFixed(2)},0/` +
      `${GROUND_PX}x${GROUND_PX}@2x?access_token=${encodeURIComponent(this.opts.token)}`;

    new THREE.TextureLoader().setCrossOrigin('anonymous').load(
      url,
      (tex) => {
        if (!this.running) { tex.dispose(); return; }
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
        mat.map?.dispose();
        mat.map = tex;
        mat.needsUpdate = true;
        this.satellite = true;
      },
      undefined,
      () => console.info('[three] satellite texture unavailable, using procedural ground')
    );
  }

  proceduralGround() {
    const c = document.createElement('canvas');
    c.width = c.height = 512;
    const g = c.getContext('2d');
    g.fillStyle = '#6f8a45';
    g.fillRect(0, 0, 512, 512);
    for (let i = 0; i < 9000; i++) {
      const x = Math.random() * 512;
      const y = Math.random() * 512;
      const l = 28 + Math.random() * 22;
      g.fillStyle = `hsla(${70 + Math.random() * 40}, 35%, ${l}%, 0.35)`;
      g.fillRect(x, y, 2 + Math.random() * 6, 2 + Math.random() * 6);
    }
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(this.size * 2.4 / 22, this.size * 2.4 / 22);
    t.anisotropy = 4;
    this.disposables.push(t);
    return t;
  }

  // ------------------------------------------------------------- field
  /** Convert lng/lat to scene (x, z). */
  toScene(lng, lat) {
    const p = this.proj.toXY(lng, lat);
    return { x: p.x, z: -p.y };
  }

  buildField() {
    const ring = this.twin.boundary.geometry.coordinates[0].map(([lng, lat]) => this.proj.toXY(lng, lat));
    const shape = new THREE.Shape(ring.map((p) => new THREE.Vector2(p.x, p.y)));
    const geo = new THREE.ExtrudeGeometry(shape, { depth: 0.35, bevelEnabled: false });
    geo.rotateX(-Math.PI / 2); // shape (x, y) -> scene (x, -y): north maps to -z
    const mat = new THREE.MeshStandardMaterial({ color: '#4a3524', roughness: 1, transparent: true, opacity: 0.45 });
    const slab = new THREE.Mesh(geo, mat);
    slab.receiveShadow = true;
    this.scene.add(slab);
    this.disposables.push(geo, mat);

    // glowing fence line
    const pts = ring.map((p) => new THREE.Vector3(p.x, 0.5, -p.y));
    const lg = new THREE.BufferGeometry().setFromPoints(pts);
    const lm = new THREE.LineBasicMaterial({ color: '#ffffff' });
    this.scene.add(new THREE.Line(lg, lm));
    this.disposables.push(lg, lm);

    // fence posts
    const postGeo = new THREE.CylinderGeometry(0.12, 0.12, 1.4, 6);
    const postMat = new THREE.MeshStandardMaterial({ color: '#e8e2d0', roughness: 0.8 });
    const posts = new THREE.InstancedMesh(postGeo, postMat, ring.length - 1);
    const m4 = new THREE.Matrix4();
    ring.slice(0, -1).forEach((p, i) => {
      m4.makeTranslation(p.x, 0.7, -p.y);
      posts.setMatrixAt(i, m4);
    });
    posts.castShadow = true;
    this.scene.add(posts);
    this.disposables.push(postGeo, postMat);
  }

  // ------------------------------------------------------------- data columns
  buildCells() {
    const cells = this.twin.grid.cells;
    const n = cells.length;
    const geo = new THREE.BoxGeometry(1, 1, 1);
    geo.translate(0, 0.5, 0); // scale from the bottom
    const mat = new THREE.MeshStandardMaterial({ roughness: 0.65, metalness: 0.05, transparent: true, opacity: 0.92 });
    this.cellMesh = new THREE.InstancedMesh(geo, mat, n);
    this.cellMesh.castShadow = true;
    this.cellMesh.receiveShadow = true;
    this.cellMesh.position.y = 0.35;
    this.scene.add(this.cellMesh);
    this.disposables.push(geo, mat);

    this.cell = cells.map((c) => {
      const a = this.toScene(c.bbox[0], c.bbox[1]);
      const b = this.toScene(c.bbox[2], c.bbox[3]);
      return {
        x: (a.x + b.x) / 2,
        z: (a.z + b.z) / 2,
        sx: Math.abs(b.x - a.x),
        sz: Math.abs(b.z - a.z),
      };
    });
    this.hCur = new Float32Array(n).fill(0.3);
    this.hTarget = new Float32Array(n).fill(0.3);
    this.dummy = new THREE.Object3D();
    this.cellColor = new THREE.Color();
    this.cellsDirty = true;
    this.gap = 0.94;
    for (let i = 0; i < n; i++) this.cellMesh.setColorAt(i, this.cellColor.set('#6b7280'));

    // lookup from grid index -> cell index (used by plants and hover)
    this.cellIndex = new Map(cells.map((c, k) => [`${c.i},${c.j}`, k]));
  }

  // ------------------------------------------------------------- crops
  buildPlants() {
    const t = this.twin;
    const area = turf.area(t.boundary);
    const spacing = clamp(Math.sqrt(area / 3600), 1.3, 12);
    const [minLng, minLat, maxLng, maxLat] = turf.bbox(t.boundary);
    const stepLng = spacing / this.proj.mLng;
    const stepLat = spacing / this.proj.mLat;

    const spots = [];
    let row = 0;
    for (let lat = minLat + stepLat / 2; lat < maxLat; lat += stepLat, row++) {
      for (let lng = minLng + stepLng / 2; lng < maxLng; lng += stepLng) {
        if (!turf.booleanPointInPolygon(turf.point([lng, lat]), t.boundary)) continue;
        const gi = Math.min(t.grid.nx - 1, Math.floor((lng - t.grid.bbox[0]) / ((t.grid.bbox[2] - t.grid.bbox[0]) / t.grid.nx)));
        const gj = Math.min(t.grid.ny - 1, Math.floor((lat - t.grid.bbox[1]) / ((t.grid.bbox[3] - t.grid.bbox[1]) / t.grid.ny)));
        const p = this.toScene(lng, lat);
        spots.push({ x: p.x, z: p.z, key: `${gi},${gj}`, jitter: Math.random() });
      }
      if (spots.length > 6000) break;
    }
    this.plantSpots = spots;
    this.plantSpacing = spacing;

    const pu = clamp(spacing / 2.2, 0.6, 5); // plant size unit follows row spacing
    const geo = new THREE.ConeGeometry(0.42 * pu, 1.7 * pu, 6);
    geo.translate(0, 0.85 * pu, 0);
    const mat = new THREE.MeshStandardMaterial({ roughness: 0.85, flatShading: true });
    this.plants = new THREE.InstancedMesh(geo, mat, Math.max(1, spots.length));
    this.plants.count = spots.length;
    this.plants.castShadow = true;
    this.plants.position.y = 0.35;
    this.plants.visible = false;
    this.scene.add(this.plants);
    this.disposables.push(geo, mat);

    // growth stage from sowing date (35 % at sowing -> 100 % after ~90 days)
    const sown = Date.parse(t.farm.sowingDate || '');
    const days = Number.isFinite(sown) ? Math.max(0, (Date.now() - sown) / 86400000) : 60;
    this.growth = clamp(0.35 + (days / 90) * 0.65, 0.35, 1);
  }

  updatePlants() {
    const pred = this.twin.preds.moisture;
    const th = this.twin.thresholds;
    const c = new THREE.Color();
    const dummy = this.dummy;
    const healthy = new THREE.Color('#3fae4a');
    const stressed = new THREE.Color('#c2a63a');
    const wilted = new THREE.Color('#8a6a2a');
    const wet = new THREE.Color('#2a9d8f');

    this.plantSpots.forEach((p, i) => {
      const k = this.cellIndex.get(p.key);
      const v = pred && k !== undefined ? pred.values[k] : NaN;

      let stress = 0;
      let waterlog = 0;
      if (Number.isFinite(v)) {
        stress = clamp((th.moistureLow - v) / (th.moistureLow * 0.5), 0, 1);
        waterlog = clamp((v - th.moistureHigh) / 15, 0, 1);
      }

      if (stress > 0) {
        c.copy(healthy).lerp(stressed, Math.min(1, stress * 1.6)).lerp(wilted, Math.max(0, (stress - 0.5) * 1.6));
      } else if (waterlog > 0) {
        c.copy(healthy).lerp(wet, waterlog);
      } else {
        c.copy(healthy);
      }
      c.offsetHSL(0, 0, (p.jitter - 0.5) * 0.08);

      const s = this.growth * (1 - 0.45 * stress) * (0.9 + p.jitter * 0.2);
      dummy.position.set(p.x, 0, p.z);
      dummy.scale.set(s, s, s);
      dummy.rotation.set(0, p.jitter * 6.28, stress * 0.25);
      dummy.updateMatrix();
      this.plants.setMatrixAt(i, dummy.matrix);
      this.plants.setColorAt(i, c);
    });
    this.plants.instanceMatrix.needsUpdate = true;
    if (this.plants.instanceColor) this.plants.instanceColor.needsUpdate = true;
  }

  // ------------------------------------------------------------- zone outlines + labels
  buildZoneDecor() {
    this.zoneGroup = new THREE.Group();
    this.scene.add(this.zoneGroup);
    this.zoneLabels = [];

    this.twin.zones.forEach((z) => {
      const ring = z.feature.geometry.coordinates[0].map(([lng, lat]) => {
        const p = this.toScene(lng, lat);
        return new THREE.Vector3(p.x, 0.6, p.z);
      });
      const g = new THREE.BufferGeometry().setFromPoints(ring);
      const m = new THREE.LineDashedMaterial({ color: z.color, dashSize: 2.5, gapSize: 1.5 });
      const line = new THREE.Line(g, m);
      line.computeLineDistances();
      this.zoneGroup.add(line);
      this.disposables.push(g, m);

      const sprite = makeLabel(['', '']);
      const c = this.toScene(z.center[0], z.center[1]);
      sprite.position.set(c.x, this.colH + 5, c.z);
      const w = this.size * 0.14;
      sprite.scale.set(w, (w * 160) / 420, 1);
      sprite.userData.zoneId = z.id;
      this.scene.add(sprite);
      this.zoneLabels.push(sprite);
      this.disposables.push(sprite.material, sprite.material.map);
    });
  }

  // ------------------------------------------------------------- sensors
  buildSensors() {
    this.sensorGroup = new THREE.Group();
    this.scene.add(this.sensorGroup);
    this.sensorObjs = new Map();
  }

  syncSensors() {
    const t = this.twin;
    const metric = t.metric;
    const seen = new Set();

    t.sensors.forEach((s) => {
      seen.add(s.id);
      let o = this.sensorObjs.get(s.id);
      const p = this.toScene(s.lng, s.lat);

      if (!o) {
        const group = new THREE.Group();
        const poleGeo = new THREE.CylinderGeometry(0.1, 0.14, 1, 8);
        poleGeo.translate(0, 0.5, 0);
        const pole = new THREE.Mesh(poleGeo, new THREE.MeshStandardMaterial({ color: '#d9dde3', metalness: 0.6, roughness: 0.4 }));
        pole.castShadow = true;
        const head = new THREE.Mesh(
          new THREE.SphereGeometry(0.55, 20, 14),
          new THREE.MeshStandardMaterial({ color: '#ffffff', emissive: '#ffffff', emissiveIntensity: 0.35, roughness: 0.35 })
        );
        head.castShadow = true;
        head.userData.sensorId = s.id;
        const ring = new THREE.Mesh(
          new THREE.RingGeometry(0.9, 1.15, 32).rotateX(-Math.PI / 2),
          new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.8, side: THREE.DoubleSide })
        );
        ring.position.y = 0.45;
        const label = makeLabel([s.name, '']);
        group.add(pole, head, ring, label);
        this.sensorGroup.add(group);
        o = { group, pole, head, ring, label, poleGeo };
        this.sensorObjs.set(s.id, o);
      }

      // everything is authored in 'sensor units' and scaled with the field so it stays visible
      const u = clamp(this.size / 70, 1, 5);
      const k = this.nearestCell(p.x, p.z);
      const colTop = k >= 0 ? this.hTarget[k] : 0;
      const poleH = colTop / u + 2.6; // local units: reaches above the column under it
      o.group.position.set(p.x, 0.35, p.z);
      o.group.scale.setScalar(u);
      o.pole.scale.y = poleH;
      o.head.position.y = poleH + 0.5;
      const labelW = (this.size * 0.085) / u;
      o.label.position.y = poleH + 3.2;
      o.label.scale.set(labelW, (labelW * 160) / 420, 1);

      const v = s.reading ? s.reading[metric] : NaN;
      const col = Number.isFinite(v) ? colorAt(metric, v) : '#888888';
      o.head.material.color.set(col);
      o.head.material.emissive.set(col);
      o.ring.material.color.set(s.status === 'online' ? '#39d98a' : s.status === 'stale' ? '#f2c94c' : '#e05252');
      o.ring.visible = true;
      o.status = s.status;
      updateLabel(o.label, [s.name, Number.isFinite(v) ? `${v.toFixed(1)}${METRICS[metric].unit}` : 'no data'], col);
    });

    for (const [id, o] of this.sensorObjs) {
      if (seen.has(id)) continue;
      this.sensorGroup.remove(o.group);
      o.poleGeo.dispose();
      o.label.material.map.dispose();
      o.label.material.dispose();
      this.sensorObjs.delete(id);
    }
  }

  nearestCell(x, z) {
    let best = -1;
    let bd = Infinity;
    for (let k = 0; k < this.cell.length; k++) {
      const d = (this.cell[k].x - x) ** 2 + (this.cell[k].z - z) ** 2;
      if (d < bd) {
        bd = d;
        best = k;
      }
    }
    return best;
  }

  // ------------------------------------------------------------- twin -> scene
  update() {
    const t = this.twin;
    const metric = t.metric;
    const pred = t.pred;

    // columns
    const tall = this.preset === 'data';
    this.gap = tall ? 0.94 : 1.0;
    this.cellMesh.material.opacity = tall ? 0.92 : 0.5;
    this.twin.grid.cells.forEach((_, k) => {
      const v = pred ? pred.values[k] : NaN;
      if (Number.isFinite(v)) {
        this.hTarget[k] = tall ? 0.8 + normalise(metric, v) * this.colH : 0.25;
        this.cellColor.set(colorAt(metric, v));
      } else {
        this.hTarget[k] = tall ? 0.8 : 0.25;
        this.cellColor.set('#6b7280');
      }
      this.cellMesh.setColorAt(k, this.cellColor);
    });
    if (this.cellMesh.instanceColor) this.cellMesh.instanceColor.needsUpdate = true;
    this.cellsDirty = true;

    // zone labels
    const stats = t.zoneStatsNow;
    this.zoneLabels.forEach((sp, i) => {
      const z = t.zones[i];
      const s = stats[i];
      const title = z.name.replace(/^Zone\s+/, '').replace(' – ', ' · ');
      updateLabel(sp, [title, s && s.count ? `${s.avg.toFixed(1)}${METRICS[metric].unit}` : '–'], z.color);
      sp.position.y = (tall ? this.colH : 1.5) + 5;
      sp.visible = this.labelsOn;
    });

    this.updatePlants();
    this.syncSensors();
  }

  // ------------------------------------------------------------- controls
  setPreset(preset) {
    this.preset = preset;
    this.plants.visible = preset === 'crops';
    this.update();
  }

  setLabels(on) {
    this.labelsOn = on;
    this.zoneLabels.forEach((s) => (s.visible = on));
    this.sensorObjs.forEach((o) => (o.label.visible = on));
  }

  setRotate(on) {
    this.autoRotate = on;
    this.controls.autoRotate = on;
  }

  resetCamera() {
    const s = this.size;
    this.camera.position.set(s * 0.5, s * 0.5, s * 0.78);
    this.controls.target.set(0, this.colH * 0.2, 0);
  }

  focusZone(zoneId) {
    const z = this.twin.zones.find((q) => q.id === zoneId);
    if (!z) return;
    const c = this.toScene(z.center[0], z.center[1]);
    this.controls.target.set(c.x, 0, c.z);
    this.camera.position.set(c.x + this.size * 0.35, this.size * 0.4, c.z + this.size * 0.45);
  }

  focusSensor(id) {
    const o = this.sensorObjs.get(id);
    if (!o) return;
    this.controls.target.copy(o.group.position);
    this.camera.position.set(o.group.position.x + 25, 22, o.group.position.z + 30);
  }

  /** hour 0..24 */
  setTimeOfDay(hour) {
    this.hour = hour;
    const s = this.size;
    const angle = clamp(((hour - 6) / 12) * Math.PI, 0, Math.PI);
    const elev = Math.sin(angle);
    const night = hour < 5.5 || hour > 18.5;

    this.sun.position.set(Math.cos(angle) * -s * 1.6, Math.max(0.12, elev) * s * 1.6, s * 0.55);
    this.sun.target.position.set(0, 0, 0);
    this.sun.intensity = night ? 0.12 : 0.25 + 1.3 * elev;
    this.hemi.intensity = night ? 0.3 : 0.35 + 0.5 * elev;

    const day = new THREE.Color('#9fd0ff');
    const dusk = new THREE.Color('#f4a261');
    const dark = new THREE.Color('#0c1b2c');
    const sky = night ? dark : dusk.clone().lerp(day, clamp(elev * 2.4, 0, 1));
    this.scene.background.copy(sky);
    this.scene.fog.color.copy(sky);
    this.sun.color.set(night ? '#8fa8ff' : elev < 0.3 ? '#ffc58a' : '#fff1d6');
    this.renderer.toneMappingExposure = night ? 0.8 : 1.05;
  }

  // ------------------------------------------------------------- effects
  /** Falling water particles over a zone (or the whole field when zoneId is null). */
  irrigate(zoneId = null, color = '#7fd1ff') {
    const t = this.twin;
    const idx = [];
    t.grid.cells.forEach((c, k) => {
      if (zoneId === null || t.zones[c.z]?.id === zoneId) idx.push(k);
    });
    if (!idx.length) return;

    const N = Math.min(900, idx.length * 5);
    const pos = new Float32Array(N * 3);
    const speed = new Float32Array(N);
    const top = this.colH + 22;

    for (let i = 0; i < N; i++) {
      const cs = this.cell[idx[(Math.random() * idx.length) | 0]];
      pos[i * 3] = cs.x + (Math.random() - 0.5) * cs.sx;
      pos[i * 3 + 1] = Math.random() * top;
      pos[i * 3 + 2] = cs.z + (Math.random() - 0.5) * cs.sz;
      speed[i] = 14 + Math.random() * 10;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const mat = new THREE.PointsMaterial({ color, size: Math.max(0.5, this.size * 0.006), transparent: true, opacity: 0.9, depthWrite: false });
    const pts = new THREE.Points(geo, mat);
    this.scene.add(pts);
    this.particles.push({ pts, geo, mat, speed, top, life: 5.5 });
  }

  rain() {
    this.irrigate(null, '#a9c8ff');
  }

  stepParticles(dt) {
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.life -= dt;
      const pos = p.geo.attributes.position;
      for (let k = 0; k < pos.count; k++) {
        let y = pos.getY(k) - p.speed[k] * dt;
        if (y < 0.4) y = p.top; // keep recycling until the effect ends
        pos.setY(k, y);
      }
      pos.needsUpdate = true;
      p.mat.opacity = clamp(p.life / 1.2, 0, 0.9);
      if (p.life <= 0) {
        this.scene.remove(p.pts);
        p.geo.dispose();
        p.mat.dispose();
        this.particles.splice(i, 1);
      }
    }
  }

  // ------------------------------------------------------------- interaction
  bindPointer() {
    const el = this.renderer.domElement;
    this.ray = new THREE.Raycaster();
    this.mouse = new THREE.Vector2();
    let down = null;

    const setMouse = (e) => {
      const r = el.getBoundingClientRect();
      this.mouse.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      return r;
    };

    this._onMove = (e) => {
      const r = setMouse(e);
      this.ray.setFromCamera(this.mouse, this.camera);

      const heads = [...this.sensorObjs.values()].map((o) => o.head);
      const hs = this.ray.intersectObjects(heads, false)[0];
      if (hs) {
        const s = this.twin.sensors.find((q) => q.id === hs.object.userData.sensorId);
        if (s) return this.showTip(e.clientX - r.left, e.clientY - r.top, sensorTip(s, this.twin.metric));
      }

      const hit = this.ray.intersectObject(this.cellMesh, false)[0];
      if (hit && hit.instanceId !== undefined) {
        const k = hit.instanceId;
        const cell = this.twin.grid.cells[k];
        const z = this.twin.zones[cell.z];
        const v = this.twin.pred ? this.twin.pred.values[k] : NaN;
        const m = METRICS[this.twin.metric];
        const u = this.twin.pred ? this.twin.pred.uncertainty[k] : NaN;
        return this.showTip(
          e.clientX - r.left, e.clientY - r.top,
          `<b>${z ? z.name : 'Field'}</b><br>${m.short}: ${Number.isFinite(v) ? v.toFixed(1) + m.unit : '–'}` +
            (Number.isFinite(u) ? `<br><small>confidence ${(100 * (1 - u)).toFixed(0)}%</small>` : '')
        );
      }
      this.tip.hidden = true;
    };

    this._onDown = (e) => (down = { x: e.clientX, y: e.clientY });
    this._onUp = (e) => {
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;
      setMouse(e);
      this.ray.setFromCamera(this.mouse, this.camera);

      const heads = [...this.sensorObjs.values()].map((o) => o.head);
      const hs = this.ray.intersectObjects(heads, false)[0];
      if (hs && this.opts.onSensorClick) return this.opts.onSensorClick(hs.object.userData.sensorId);

      const hit = this.ray.intersectObject(this.cellMesh, false)[0];
      if (hit && hit.instanceId !== undefined && this.opts.onZoneClick) {
        const z = this.twin.zones[this.twin.grid.cells[hit.instanceId].z];
        if (z) this.opts.onZoneClick(z.id);
      }
    };
    this._onLeave = () => (this.tip.hidden = true);

    el.addEventListener('pointermove', this._onMove);
    el.addEventListener('pointerdown', this._onDown);
    el.addEventListener('pointerup', this._onUp);
    el.addEventListener('pointerleave', this._onLeave);
  }

  showTip(x, y, html) {
    this.tip.hidden = false;
    this.tip.innerHTML = html;
    this.tip.style.transform = `translate(${x + 14}px, ${y + 14}px)`;
  }

  // ------------------------------------------------------------- loop
  animate() {
    if (!this.running) return;
    this._raf = requestAnimationFrame(() => this.animate());
    const dt = Math.min(this.clock.getDelta(), 0.1);

    // ease column heights
    let moved = false;
    const ease = 1 - Math.exp(-dt * 6);
    for (let k = 0; k < this.hCur.length; k++) {
      const d = this.hTarget[k] - this.hCur[k];
      if (Math.abs(d) > 0.002) {
        this.hCur[k] += d * ease;
        moved = true;
      }
    }
    if (moved || this.cellsDirty) {
      const dm = this.dummy;
      for (let k = 0; k < this.hCur.length; k++) {
        const c = this.cell[k];
        dm.position.set(c.x, 0, c.z);
        dm.scale.set(c.sx * this.gap, this.hCur[k], c.sz * this.gap);
        dm.rotation.set(0, 0, 0);
        dm.updateMatrix();
        this.cellMesh.setMatrixAt(k, dm.matrix);
      }
      this.cellMesh.instanceMatrix.needsUpdate = true;
      this.cellsDirty = false;
    }

    // pulse sensor rings
    const tt = this.clock.elapsedTime;
    this.sensorObjs.forEach((o) => {
      const online = o.status === 'online';
      const s = online ? 1 + 0.35 * Math.sin(tt * 3) : 1;
      o.ring.scale.set(s, 1, s);
      o.ring.material.opacity = online ? 0.55 + 0.35 * Math.sin(tt * 3) : 0.7;
    });

    this.stepParticles(dt);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  resize() {
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  /** Current frame as PNG data URL (for "Download snapshot"). */
  snapshot() {
    this.renderer.render(this.scene, this.camera);
    return this.renderer.domElement.toDataURL('image/png');
  }

  destroy() {
    this.running = false;
    cancelAnimationFrame(this._raf);
    this.ro.disconnect();
    const el = this.renderer.domElement;
    el.removeEventListener('pointermove', this._onMove);
    el.removeEventListener('pointerdown', this._onDown);
    el.removeEventListener('pointerup', this._onUp);
    el.removeEventListener('pointerleave', this._onLeave);
    this.controls.dispose();

    this.particles.forEach((p) => { p.geo.dispose(); p.mat.dispose(); });
    this.zoneLabels.forEach((s) => { s.material.map.dispose(); s.material.dispose(); });
    this.sensorObjs.forEach((o) => { o.poleGeo.dispose(); o.label.material.map.dispose(); o.label.material.dispose(); });
    this.cellMesh.dispose();
    this.plants.dispose();
    this.disposables.forEach((d) => d && d.dispose && d.dispose());
    this.ground?.material.map?.dispose();

    this.renderer.dispose();
    el.remove();
    this.tip.remove();
  }
}

// ---------------------------------------------------------------------------
// Label sprites (canvas text)
// ---------------------------------------------------------------------------
function makeLabel(lines, accent = '#39d98a') {
  const canvas = document.createElement('canvas');
  canvas.width = 420;
  canvas.height = 160;
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false });
  const sprite = new THREE.Sprite(mat);
  sprite.renderOrder = 10;
  sprite.userData.canvas = canvas;
  updateLabel(sprite, lines, accent);
  return sprite;
}

function updateLabel(sprite, lines, accent = '#39d98a') {
  const canvas = sprite.userData.canvas;
  const g = canvas.getContext('2d');
  g.clearRect(0, 0, canvas.width, canvas.height);

  const r = 28;
  g.fillStyle = 'rgba(10, 30, 22, 0.82)';
  g.beginPath();
  g.roundRect(6, 6, canvas.width - 12, canvas.height - 12, r);
  g.fill();
  g.lineWidth = 5;
  g.strokeStyle = accent;
  g.stroke();

  g.textAlign = 'center';
  g.fillStyle = '#ffffff';
  g.font = '600 38px system-ui, -apple-system, Segoe UI, sans-serif';
  g.fillText(truncate(g, lines[0] || '', canvas.width - 40), canvas.width / 2, 66);
  g.font = '700 52px system-ui, -apple-system, Segoe UI, sans-serif';
  g.fillStyle = accent;
  g.fillText(lines[1] || '', canvas.width / 2, 125);

  sprite.material.map.needsUpdate = true;
}

function truncate(g, text, maxW) {
  if (g.measureText(text).width <= maxW) return text;
  while (text.length > 1 && g.measureText(text + '…').width > maxW) text = text.slice(0, -1);
  return text + '…';
}

function sensorTip(s, metric) {
  const m = METRICS[metric];
  const v = s.reading ? s.reading[metric] : NaN;
  const bat = s.reading && Number.isFinite(s.reading.battery) ? `<br><small>battery ${s.reading.battery.toFixed(2)} V</small>` : '';
  return `<b>${s.name}</b> <small>(${s.type})</small><br>${m.short}: ${Number.isFinite(v) ? v.toFixed(1) + m.unit : '–'}<br><small>${s.status}</small>${bat}`;
}
